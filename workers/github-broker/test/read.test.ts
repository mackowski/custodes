import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { KillSwitch } from '@custodes/core';
import { BrokerReadRequest } from '@custodes/schema';
import { read } from '../src/read.js';

const runId = '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44';
const req = (over: Partial<BrokerReadRequest> = {}): BrokerReadRequest => ({
  agentId: 'triage',
  runId,
  repo: 'OWASP/CheatSheetSeries',
  resource: 'labels',
  query: {},
  ...over,
});
// Test double for the Secrets Store binding.
const testEnv = {
  ...env,
  PAT_READONLY: { get: () => Promise.resolve('ro-token') },
};

/** The pull request's head branch, and a run made from it (seventh security review of #184). */
const OWN = { ref: 'fix-x', repo: { full_name: 'alice/CheatSheetSeries' } };
const RUN_OWN = { head_branch: 'fix-x', head_repository: { full_name: 'alice/CheatSheetSeries' } };

describe('broker read()', () => {
  it('GETs the allow-listed path with the read-only token and returns the data', async () => {
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(Response.json([{ name: 'bug' }])),
    );
    const res = await read(testEnv, req(), fetchImpl);
    expect(res).toEqual({ ok: true, data: [{ name: 'bug' }] });
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://api.github.com/repos/OWASP/CheatSheetSeries/labels?per_page=100');
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)['authorization']).toBe('Bearer ro-token');
  });

  it('compares from the given commit to the head the broker read, never a caller head (#132 v2)', async () => {
    const head = 'b'.repeat(40);
    const base = 'a'.repeat(40);
    const fetchImpl = vi.fn((u: string) =>
      Promise.resolve(
        Response.json(
          u.includes('/compare/') ? { files: [{ filename: 'x.md' }] } : { head: { sha: head } },
        ),
      ),
    );
    const res = await read(
      testEnv,
      req({ agentId: 'backlog-review', resource: 'pull_compare', number: 12, ref: base }),
      fetchImpl as unknown as typeof fetch,
    );
    expect(res).toEqual({ ok: true, data: { files: [{ filename: 'x.md' }] } });
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
      'https://api.github.com/repos/OWASP/CheatSheetSeries/pulls/12',
      `https://api.github.com/repos/OWASP/CheatSheetSeries/compare/${base}...${head}`,
    ]);
  });

  it('lists every run at the head the broker read, and refuses a pull request without one (#132 v2)', async () => {
    const head = 'c'.repeat(40);
    const runs = vi.fn((u: string) =>
      Promise.resolve(
        Response.json(
          u.includes('/actions/runs') ? { workflow_runs: [] } : { head: { sha: head } },
        ),
      ),
    );
    await read(
      testEnv,
      req({ agentId: 'backlog-review', resource: 'pull_runs', number: 12 }),
      runs as unknown as typeof fetch,
    );
    expect(runs.mock.calls[1]?.[0]).toBe(
      `https://api.github.com/repos/OWASP/CheatSheetSeries/actions/runs?head_sha=${head}&per_page=100`,
    );
    const noHead = vi.fn(() => Promise.resolve(Response.json({ head: { sha: 'not-a-sha' } })));
    expect(
      await read(
        testEnv,
        req({ agentId: 'backlog-review', resource: 'pull_runs', number: 12 }),
        noHead,
      ),
    ).toMatchObject({ ok: false, code: 'github_error' });
    expect(noHead).toHaveBeenCalledTimes(1);
  });

  it('pull_runs and pull_failed_logs keep only runs of the pull request head branch, not another fork at the same SHA (seventh security review of #184)', async () => {
    const head = 'e'.repeat(40);
    const run = (id: number, over: object) => ({
      id,
      workflow_id: 10 + id,
      name: `W${id}`,
      conclusion: 'failure',
      created_at: `2026-11-25T09:0${id}:00Z`,
      ...RUN_OWN,
      ...over,
    });
    const runs = {
      total_count: 4,
      workflow_runs: [
        run(1, {}),
        run(2, { head_repository: { full_name: 'mallory/CheatSheetSeries' } }),
        run(3, { head_branch: 'other' }),
        run(4, { head_repository: null }),
      ],
    };
    const jobCalls: string[] = [];
    const fetchImpl = vi.fn((u: string, _i?: RequestInit) => {
      const m = /runs\/(\d+)\/jobs/.exec(u);
      if (m) {
        jobCalls.push(m[1] ?? '');
        return Promise.resolve(Response.json({ jobs: [] }));
      }
      if (u.includes('/actions/runs')) return Promise.resolve(Response.json(runs));
      return Promise.resolve(Response.json({ head: { sha: head, ...OWN } }));
    });
    const listed = await read(
      testEnv,
      req({ agentId: 'backlog-review', resource: 'pull_runs', number: 12 }),
      fetchImpl as unknown as typeof fetch,
    );
    expect(listed).toMatchObject({ ok: true, data: { workflow_runs: [{ id: 1 }] } });
    expect((listed as { data: { workflow_runs: unknown[] } }).data.workflow_runs).toHaveLength(1);
    await read(
      testEnv,
      req({ agentId: 'cheatsheet-review', resource: 'pull_failed_logs', number: 12 }),
      fetchImpl as unknown as typeof fetch,
    );
    expect(jobCalls).toEqual(['1']);
    // A pull request whose head repository is gone: CI cannot be told apart, so the read fails.
    const noRepo = vi.fn((u: string) =>
      Promise.resolve(
        Response.json(
          u.includes('/actions/runs') ? runs : { head: { sha: head, ref: 'fix-x', repo: null } },
        ),
      ),
    );
    expect(
      await read(
        testEnv,
        req({ agentId: 'backlog-review', resource: 'pull_runs', number: 12 }),
        noRepo as unknown as typeof fetch,
      ),
    ).toMatchObject({ ok: false, code: 'github_error', status: 502 });
  });

  it('pull_failed_logs visits at most 5 failed runs when their jobs were all cancelled (lean review of #184)', async () => {
    const runs = {
      workflow_runs: Array.from({ length: 8 }, (_, i) => ({
        id: i + 1,
        workflow_id: 100 + i,
        ...RUN_OWN,
        name: `W${i}`,
        conclusion: 'failure',
        created_at: '2026-11-25T09:00:00Z',
      })),
    };
    const jobCalls: string[] = [];
    const fetchImpl = vi.fn((u: string, _i?: RequestInit) => {
      if (/runs\/\d+\/jobs/.test(u)) {
        jobCalls.push(u);
        return Promise.resolve(
          Response.json({ jobs: [{ id: 1, name: 'j', conclusion: 'cancelled', html_url: 'u' }] }),
        );
      }
      if (u.includes('/actions/runs')) return Promise.resolve(Response.json(runs));
      return Promise.resolve(Response.json({ head: { sha: 'd'.repeat(40), ...OWN } }));
    });
    const res = await read(
      testEnv,
      req({ agentId: 'cheatsheet-review', resource: 'pull_failed_logs', number: 7 }),
      fetchImpl as unknown as typeof fetch,
    );
    expect(res).toEqual({ ok: true, data: { jobs: [] } });
    expect(jobCalls).toHaveLength(5);
  });

  it('pull_failed_logs: head, runs, then at most two failed jobs of the latest runs, with log excerpts (#161)', async () => {
    const head = 'd'.repeat(40);
    const storage = 'https://productionresultssa3.blob.core.windows.net/logs/x?sig=y';
    const runs = {
      workflow_runs: [
        {
          id: 1,
          workflow_id: 10,
          ...RUN_OWN,
          name: 'Index Drift Check',
          conclusion: 'failure',
          created_at: '2026-11-25T09:00:00Z',
        },
        {
          id: 2,
          workflow_id: 11,
          ...RUN_OWN,
          name: 'Lint',
          conclusion: 'success',
          created_at: '2026-11-25T09:00:00Z',
        },
        {
          id: 3,
          workflow_id: 12,
          ...RUN_OWN,
          name: 'Build',
          conclusion: 'failure',
          created_at: '2026-11-25T09:00:00Z',
        },
        {
          id: 4,
          workflow_id: 13,
          ...RUN_OWN,
          name: 'Scope',
          conclusion: 'failure',
          created_at: '2026-11-25T09:00:00Z',
        },
      ],
    };
    const jobs = (run: string) => ({
      jobs: [
        {
          id: Number(run) * 100,
          name: 'check',
          conclusion: 'failure',
          html_url: `https://github.com/j/${run}`,
          steps: [{ name: 'Check for drift', conclusion: 'failure' }],
        },
        { id: Number(run) * 100 + 1, name: 'other', conclusion: 'success', html_url: 'u' },
      ],
    });
    const fetchImpl = vi.fn((u: string, _i?: RequestInit) => {
      if (u === storage)
        return Promise.resolve(new Response('##[group]Run x\n##[error]boom\nPost job cleanup.'));
      if (u.endsWith('/logs'))
        return Promise.resolve(
          u.includes('/jobs/300/')
            ? new Response('gone', { status: 410 })
            : new Response(null, { status: 302, headers: { location: storage } }),
        );
      const m = /runs\/(\d+)\/jobs/.exec(u);
      if (m) return Promise.resolve(Response.json(jobs(m[1] ?? '0')));
      if (u.includes('/actions/runs')) return Promise.resolve(Response.json(runs));
      return Promise.resolve(Response.json({ head: { sha: head, ...OWN } }));
    });
    const res = await read(
      testEnv,
      req({ agentId: 'cheatsheet-review', resource: 'pull_failed_logs', number: 3038 }),
      fetchImpl as unknown as typeof fetch,
    );
    expect(res).toEqual({
      ok: true,
      data: {
        jobs: [
          {
            runId: 1,
            workflowId: 10,
            workflow: 'Index Drift Check',
            job: 'check',
            step: 'Check for drift',
            url: 'https://github.com/j/1',
            excerpt: '##[group]Run x\n##[error]boom',
          },
          {
            runId: 3,
            workflowId: 12,
            workflow: 'Build',
            job: 'check',
            step: 'Check for drift',
            url: 'https://github.com/j/3',
            excerpt: null,
          },
        ],
      },
    });
    const urls = fetchImpl.mock.calls.map((c) => c[0]);
    expect(urls).toContain(
      `https://api.github.com/repos/OWASP/CheatSheetSeries/actions/runs?head_sha=${head}&per_page=100`,
    );
    expect(urls.some((u) => u.includes('/runs/4/'))).toBe(false);
    const toStorage = fetchImpl.mock.calls.find((c) => c[0] === storage)?.[1];
    expect(toStorage?.headers).toBeUndefined();
  });

  it('repo_index reads one root index file; other agents are refused it (#161)', async () => {
    const fetchImpl = vi.fn((_u: string) => Promise.resolve(Response.json({ content: '' })));
    await read(
      testEnv,
      req({ agentId: 'cheatsheet-review', resource: 'repo_index', index: 'IndexASVS.md' }),
      fetchImpl as unknown as typeof fetch,
    );
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://api.github.com/repos/OWASP/CheatSheetSeries/contents/IndexASVS.md',
    );
    expect(
      await read(
        testEnv,
        req({ resource: 'repo_index', index: 'IndexASVS.md' }),
        fetchImpl as unknown as typeof fetch,
      ),
    ).toMatchObject({ ok: false, code: 'policy_denied' });
  });

  it('denies agents without a read policy and repos outside it, before any network call', async () => {
    const fetchImpl = vi.fn();
    expect(await read(testEnv, req({ agentId: 'ghost' }), fetchImpl)).toMatchObject({
      ok: false,
      code: 'unknown_agent',
    });
    expect(await read(testEnv, req({ repo: 'evil/repo' }), fetchImpl)).toMatchObject({
      ok: false,
      code: 'policy_denied',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('honours the kill switch', async () => {
    const ks = new KillSwitch(env.KILL_SWITCH);
    await ks.halt('triage', 'test', 'tester');
    expect(await read(testEnv, req(), vi.fn())).toMatchObject({ ok: false, code: 'halted' });
    await ks.resume('triage');
  });

  it('reports GitHub errors with status and rate-limit flag', async () => {
    const fetchImpl = () =>
      Promise.resolve(
        new Response('limited', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
      );
    expect(await read(testEnv, req(), fetchImpl)).toEqual({
      ok: false,
      code: 'github_error',
      reason: 'GitHub 403 on labels',
      status: 403,
      rateLimited: true,
    });
  });

  it('rejects free-form paths and unknown query keys at the schema', () => {
    expect(BrokerReadRequest.safeParse({ ...req(), resource: 'contents/../../user' }).success).toBe(
      false,
    );
    expect(BrokerReadRequest.safeParse({ ...req(), query: { path: '/user' } }).success).toBe(false);
    expect(BrokerReadRequest.safeParse({ ...req(), path: '/user' }).success).toBe(false);
  });

  it('denies resources outside the agent read policy, before any network call', async () => {
    const fetchImpl = vi.fn();
    // triage may not read file contents; proposal-review may not read PR file lists.
    expect(
      await read(testEnv, req({ resource: 'cheatsheet', file: 'A_Cheat_Sheet.md' }), fetchImpl),
    ).toMatchObject({
      ok: false,
      code: 'policy_denied',
      reason: 'resource cheatsheet not allowed',
    });
    expect(
      await read(
        testEnv,
        req({ agentId: 'proposal-review', resource: 'pull_files', number: 1 }),
        fetchImpl,
      ),
    ).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('lets a specialist read a cheat sheet by validated file name', async () => {
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(Response.json({ type: 'file', encoding: 'base64', content: 'IyBB' })),
    );
    const res = await read(
      testEnv,
      req({ agentId: 'proposal-review', resource: 'cheatsheet', file: 'A_Cheat_Sheet.md' }),
      fetchImpl,
    );
    expect(res.ok).toBe(true);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://api.github.com/repos/OWASP/CheatSheetSeries/contents/cheatsheets/A_Cheat_Sheet.md',
    );
  });

  it('denies every read to the retired implementation-check (#132)', async () => {
    const fetchImpl = vi.fn();
    expect(
      await read(
        testEnv,
        req({ agentId: 'implementation-check', resource: 'cheatsheet', file: 'A_Cheat_Sheet.md' }),
        fetchImpl,
      ),
    ).toMatchObject({ ok: false, code: 'unknown_agent' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('requires a number or file exactly where the resource needs one, and safe file names', () => {
    const ok = (over: Partial<BrokerReadRequest>) => BrokerReadRequest.safeParse(req(over)).success;
    expect(ok({ resource: 'issue', number: 1 })).toBe(true);
    expect(ok({ resource: 'issue' })).toBe(false);
    expect(ok({ resource: 'labels', number: 1 })).toBe(false);
    expect(ok({ resource: 'cheatsheet', file: 'A.md' })).toBe(true);
    expect(ok({ resource: 'cheatsheet', file: '../../README.md' })).toBe(false);
    expect(ok({ resource: 'cheatsheet', file: 'a/b.md' })).toBe(false);
    expect(ok({ resource: 'cheatsheet', file: '.hidden.md' })).toBe(false);
    expect(ok({ resource: 'cheatsheet' })).toBe(false);
    expect(ok({ resource: 'issues', query: { labels: 'a,b' } })).toBe(false);
  });
});

describe('broker read() for cheatsheet-review comments and reviews (#91)', () => {
  it('may read comments and pull reviews, and still not issues', async () => {
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(Response.json([])),
    );
    const cr = (over: Partial<BrokerReadRequest>) => req({ agentId: 'cheatsheet-review', ...over });
    expect((await read(testEnv, cr({ resource: 'comments', number: 3 }), fetchImpl)).ok).toBe(true);
    expect((await read(testEnv, cr({ resource: 'pull_reviews', number: 3 }), fetchImpl)).ok).toBe(
      true,
    );
    expect(fetchImpl.mock.calls[1]?.[0]).toBe(
      'https://api.github.com/repos/OWASP/CheatSheetSeries/pulls/3/reviews?per_page=100&page=1',
    );
    const denied = vi.fn();
    expect(await read(testEnv, cr({ resource: 'issues' }), denied)).toMatchObject({
      ok: false,
      code: 'policy_denied',
    });
    expect(denied).not.toHaveBeenCalled();
  });

  it('keeps pull reviews away from agents that were not granted them', async () => {
    const fetchImpl = vi.fn();
    expect(
      await read(
        testEnv,
        req({ agentId: 'triage', resource: 'pull_reviews', number: 3 }),
        fetchImpl,
      ),
    ).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('broker read() for inline review comments (#132 v2, 2026-12-01)', () => {
  it("backlog-review reads one page of a pull request's inline review comments", async () => {
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(Response.json([{ id: 1, path: 'cheatsheets/A.md' }])),
    );
    const res = await read(
      testEnv,
      req({
        agentId: 'backlog-review',
        resource: 'pull_review_comments',
        number: 12,
        query: { per_page: 100, page: 2, since: '2026-09-01T00:00:00Z' },
      }),
      fetchImpl,
    );
    expect(res).toEqual({ ok: true, data: [{ id: 1, path: 'cheatsheets/A.md' }] });
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    // Paging only: other query fields are dropped. GET with the read-only token, no redirects.
    expect(url).toBe(
      'https://api.github.com/repos/OWASP/CheatSheetSeries/pulls/12/comments?per_page=100&page=2',
    );
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('manual');
    expect((init?.headers as Record<string, string>)['authorization']).toBe('Bearer ro-token');
  });

  it('fails closed on a redirect (a transferred repository)', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 301, headers: { location: 'https://x' } })),
    );
    expect(
      await read(
        testEnv,
        req({ agentId: 'backlog-review', resource: 'pull_review_comments', number: 12 }),
        fetchImpl,
      ),
    ).toMatchObject({ ok: false, code: 'github_error', status: 301 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps inline review comments away from agents that were not granted them', async () => {
    // cheatsheet-review was granted them for earlier requests and reviewer states (#161).
    for (const agentId of ['triage', 'pr-gate', 'triage-apply'] as const) {
      const fetchImpl = vi.fn();
      expect(
        await read(
          testEnv,
          req({ agentId, resource: 'pull_review_comments', number: 3 }),
          fetchImpl,
        ),
      ).toMatchObject({ ok: false, code: 'policy_denied' });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('keeps failed CI job logs away from agents that were not granted them (third security review of #184)', async () => {
    for (const agentId of ['triage', 'pr-gate', 'triage-apply', 'backlog-review'] as const) {
      const fetchImpl = vi.fn();
      expect(
        await read(testEnv, req({ agentId, resource: 'pull_failed_logs', number: 3 }), fetchImpl),
      ).toMatchObject({ ok: false, code: 'policy_denied' });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('needs a pull request number', () => {
    expect(
      BrokerReadRequest.safeParse(
        req({ agentId: 'backlog-review', resource: 'pull_review_comments' }),
      ).success,
    ).toBe(false);
  });
});

describe('broker read() for pr-gate', () => {
  it('may read pulls, pull files, single issues and comments with the read-only token', async () => {
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(Response.json([])),
    );
    const gate = (over: Partial<BrokerReadRequest>) => req({ agentId: 'pr-gate', ...over });
    expect((await read(testEnv, gate({ resource: 'pulls' }), fetchImpl)).ok).toBe(true);
    expect((await read(testEnv, gate({ resource: 'pull_files', number: 3 }), fetchImpl)).ok).toBe(
      true,
    );
    expect((await read(testEnv, gate({ resource: 'issue', number: 3 }), fetchImpl)).ok).toBe(true);
    // ADR 0013: maintainer comments are read before a close.
    expect((await read(testEnv, gate({ resource: 'comments', number: 3 }), fetchImpl)).ok).toBe(
      true,
    );
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
      'https://api.github.com/repos/OWASP/CheatSheetSeries/pulls?state=open&per_page=100&page=1',
      'https://api.github.com/repos/OWASP/CheatSheetSeries/pulls/3/files?per_page=100&page=1',
      'https://api.github.com/repos/OWASP/CheatSheetSeries/issues/3',
      'https://api.github.com/repos/OWASP/CheatSheetSeries/issues/3/comments?per_page=100&page=1',
    ]);
  });

  it('denies triage timelines since triage 0.3 (new issues only, #132)', async () => {
    const fetchImpl = vi.fn();
    expect(
      await read(testEnv, req({ agentId: 'triage', resource: 'timeline', number: 1 }), fetchImpl),
    ).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('denies pr-gate timelines and file contents before any network call', async () => {
    const fetchImpl = vi.fn();
    const gate = (over: Partial<BrokerReadRequest>) => req({ agentId: 'pr-gate', ...over });
    for (const r of [
      gate({ resource: 'timeline', number: 1 }),
      gate({ resource: 'cheatsheet', file: 'A_Cheat_Sheet.md' }),
    ]) {
      expect(await read(testEnv, r, fetchImpl)).toMatchObject({
        ok: false,
        code: 'policy_denied',
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('denies pr-gate reads outside CheatSheetSeries', async () => {
    const fetchImpl = vi.fn();
    expect(
      await read(
        testEnv,
        req({ agentId: 'pr-gate', repo: 'evil/repo', resource: 'pulls' }),
        fetchImpl,
      ),
    ).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('broker read() for cheatsheet-review', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const rev = (over: Partial<BrokerReadRequest>) =>
    req({ agentId: 'cheatsheet-review', repo: 'mackowski/custodes-sandbox', ...over });

  it('reads the pull request and a changed cheat sheet at its head commit', async () => {
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(Response.json({})),
    );
    expect((await read(testEnv, rev({ resource: 'pull', number: 4 }), fetchImpl)).ok).toBe(true);
    expect(
      (
        await read(
          testEnv,
          rev({ resource: 'pull_file_at_ref', path: 'cheatsheets/A_Cheat_Sheet.md', ref: sha }),
          fetchImpl,
        )
      ).ok,
    ).toBe(true);
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
      'https://api.github.com/repos/mackowski/custodes-sandbox/pulls/4',
      `https://api.github.com/repos/mackowski/custodes-sandbox/contents/cheatsheets/A_Cheat_Sheet.md?ref=${sha}`,
    ]);
  });

  it('denies other repositories and resources outside its list before any network call', async () => {
    const fetchImpl = vi.fn();
    for (const r of [
      rev({ repo: 'OWASP/wstg', resource: 'pull', number: 4 }),
      rev({ resource: 'issues' }),
      rev({ resource: 'pulls' }),
    ]) {
      expect(await read(testEnv, r, fetchImpl)).toMatchObject({
        ok: false,
        code: 'policy_denied',
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('no other agent may read files at a ref', async () => {
    const fetchImpl = vi.fn();
    for (const agentId of ['pr-gate', 'proposal-review', 'triage']) {
      expect(
        await read(
          testEnv,
          req({
            agentId,
            resource: 'pull_file_at_ref',
            path: 'cheatsheets/A_Cheat_Sheet.md',
            ref: sha,
          }),
          fetchImpl,
        ),
      ).toMatchObject({ ok: false, code: 'policy_denied' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('broker read() limits cheatsheet_search (ADR 0023, #132)', () => {
  const search = req({
    agentId: 'backlog-review',
    resource: 'cheatsheet_search',
    search: 'refresh token',
  });
  const withLimit = (success: boolean | null) => {
    const limiter = success === null ? undefined : { limit: () => Promise.resolve({ success }) };
    return { ...testEnv, SEARCH_LIMIT: limiter } as unknown as typeof testEnv;
  };

  it('searches while the agent is under the limit', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(Response.json({ items: [] })));
    expect(await read(withLimit(true), search, fetchImpl)).toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('refuses over the limit, and without the binding, before any GitHub call', async () => {
    for (const env_ of [withLimit(false), withLimit(null)]) {
      const fetchImpl = vi.fn();
      expect(await read(env_, search, fetchImpl)).toEqual({
        ok: false,
        code: 'policy_denied',
        reason: 'search rate limit',
        rateLimited: true,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
});
