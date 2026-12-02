/** Job-log reading for `pull_failed_logs` (#161): which runs count, which hosts, which lines. */
import { describe, expect, it, vi } from 'vitest';
import {
  GitHubReadClient,
  isLogHost,
  latestFailedRuns,
  LOG_READ_BYTES,
  logExcerpt,
  PatIdentity,
} from '../src/index.js';

// Shape of the Index Drift Check log on OWASP PR 3038 (job 139094650537), shortened.
const LOG_3038 = [
  '2026-11-25T09:05:59.7084601Z ##[group]Runner Image Provisioner',
  '2026-11-25T09:06:00.2565257Z ##[group]Run actions/checkout@3d3c42e5',
  '2026-11-25T09:06:01.8581799Z ##[group]Run cd scripts && python Update_CheatSheets_Index.py',
  '2026-11-25T09:06:01.9000000Z \u001b[36;1mcd scripts && python Update_CheatSheets_Index.py\u001b[0m',
  '2026-11-25T09:06:01.9406722Z ##[group]Run if ! diff -u Index.md.committed Index.md; then',
  '2026-11-25T09:06:01.9500000Z -Total number of cheat sheets: **139**',
  '2026-11-25T09:06:01.9500001Z +Total number of cheat sheets: **140**',
  "2026-11-25T09:06:01.9540247Z ##[error]Index.md is out of date. Run 'cd scripts && python Update_CheatSheets_Index.py' and commit the result.",
  '2026-11-25T09:06:01.9552353Z ##[error]Process completed with exit code 1.',
  '2026-11-25T09:06:02.0000000Z Post job cleanup.',
  '2026-11-25T09:06:02.1000000Z ##[group]Removing auth',
  '2026-11-25T09:06:02.2000000Z Removing SSH command configuration',
].join('\n');

describe('logExcerpt', () => {
  it('keeps the failing step to its last error, without timestamps, colours or the cleanup (3038)', () => {
    const out = logExcerpt(LOG_3038);
    expect(out.split('\n')[0]).toBe('##[group]Run if ! diff -u Index.md.committed Index.md; then');
    expect(out).toContain('+Total number of cheat sheets: **140**');
    expect(out.endsWith('##[error]Process completed with exit code 1.')).toBe(true);
    expect(out).not.toContain('Removing auth');
    expect(out).not.toMatch(/2026-11-25T/);
    expect(out).not.toContain('\u001b');
  });

  it('keeps the end of a long window and the end of a log with no error marker', () => {
    const long = `##[group]Run x\n${'noise line\n'.repeat(2000)}##[error]boom`;
    const out = logExcerpt(long, 500);
    expect(out.length).toBeLessThanOrEqual(500);
    expect(out.endsWith('##[error]boom')).toBe(true);
    expect(logExcerpt('a\nb\nlast line', 9)).toBe('last line');
  });
});

describe('latestFailedRuns', () => {
  it('counts only the latest run of each workflow, by workflow id, failed or timed out', () => {
    const runs = [
      {
        id: 1,
        workflow_id: 10,
        name: 'Index Drift Check',
        conclusion: 'failure',
        created_at: '2026-11-25T09:00:00Z',
      },
      {
        id: 2,
        workflow_id: 10,
        name: 'Index Drift Check',
        conclusion: 'success',
        created_at: '2026-11-25T10:00:00Z',
      },
      {
        id: 3,
        workflow_id: 11,
        name: 'Lint',
        conclusion: 'failure',
        created_at: '2026-11-25T09:00:00Z',
      },
      {
        id: 4,
        workflow_id: 12,
        name: 'Build',
        conclusion: 'cancelled',
        created_at: '2026-11-25T09:00:00Z',
      },
      {
        id: 5,
        workflow_id: 13,
        name: 'Scope',
        conclusion: 'timed_out',
        created_at: '2026-11-25T09:00:00Z',
      },
      {
        id: 6,
        workflow_id: 14,
        name: 'Lint',
        conclusion: null,
        created_at: '2026-11-25T09:00:00Z',
      },
    ];
    expect(latestFailedRuns(runs).map((r) => r.id)).toEqual([3, 5]);
  });
});

describe('isLogHost', () => {
  it.each([
    ['https://productionresultssa3.blob.core.windows.net/actions-results/x?sig=y', true],
    ['https://pipelines.actions.githubusercontent.com/abc/_apis/logs', true],
    ['http://productionresultssa3.blob.core.windows.net/x', false],
    ['https://evil.blob.core.windows.net/x', false],
    ['https://actions.githubusercontent.com.evil.example/x', false],
    ['https://productionresultssa3.blob.core.windows.net:8443/x', false],
    ['not a url', false],
  ])('%s → %s', (url, ok) => {
    expect(isLogHost(url)).toBe(ok);
  });
});

describe('GitHubReadClient.getLog', () => {
  const identity = new PatIdentity('cheatsheet-review', { get: () => Promise.resolve('ro-token') });
  const storage = 'https://productionresultssa3.blob.core.windows.net/logs/1?sig=x';

  it('follows the redirect to log storage without the token', async () => {
    const fetchImpl = vi.fn((u: string, _i?: RequestInit) =>
      Promise.resolve(
        u === storage
          ? new Response('the log')
          : new Response(null, { status: 302, headers: { location: storage } }),
      ),
    );
    const got = await new GitHubReadClient(identity, fetchImpl as unknown as typeof fetch).getLog(
      '/repos/o/r/actions/jobs/1/logs',
    );
    expect(got).toEqual({ ok: true, text: 'the log' });
    const second = fetchImpl.mock.calls[1]?.[1];
    expect(second?.headers).toBeUndefined();
    expect(second?.redirect).toBe('manual');
  });

  it('refuses a redirect anywhere else', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: 'https://evil.example/log' } }),
      ),
    );
    const got = await new GitHubReadClient(identity, fetchImpl).getLog('/x');
    expect(got).toEqual({ ok: false, status: 302 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps the end of a huge log and stops reading at the cap', async () => {
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= LOG_READ_BYTES * 2) {
          c.close();
          return;
        }
        sent += chunk.byteLength;
        c.enqueue(chunk);
      },
    });
    const got = await new GitHubReadClient(identity, () =>
      Promise.resolve(new Response(body)),
    ).getLog('/x');
    expect(got.ok && got.text.length).toBe(512 * 1024);
    expect(sent).toBeLessThan(LOG_READ_BYTES * 2);
  });
});
