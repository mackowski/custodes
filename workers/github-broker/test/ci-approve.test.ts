import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { ciApproveProblem } from '../src/thread.js';

const runId = '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44';
const REPO = 'OWASP/CheatSheetSeries';
const HEAD = 'a'.repeat(40);
const testEnv = { ...env, PAT_READONLY: { get: () => Promise.resolve('ro-token') } };

/** A GitHub double: the pull request (its head can move after the first read) and its files. */
function github(files: unknown[], heads: string[] = [HEAD, HEAD], state = 'open'): typeof fetch {
  let pullReads = 0;
  const impl = (url: string) => {
    if (url.includes('/files')) {
      // 100 files a page, as GitHub serves them.
      const page = Number(new URL(url).searchParams.get('page'));
      return Promise.resolve(Response.json(files.slice((page - 1) * 100, page * 100)));
    }
    const sha = heads[Math.min(pullReads++, heads.length - 1)];
    return Promise.resolve(
      Response.json({
        state,
        head: { sha },
        base: { ref: 'master', repo: { default_branch: 'master' } },
      }),
    );
  };
  return impl as unknown as typeof fetch;
}
const check = (fetchImpl: typeof fetch, head = HEAD) =>
  ciApproveProblem(testEnv, 'backlog-review', runId, REPO, 12, head, fetchImpl);

describe('ciApproveProblem (#132 v2: CI approval for Markdown-only fork PRs)', () => {
  it('passes a pull request that changes only cheat sheets and drafts in Markdown', async () => {
    const files = [
      { filename: 'cheatsheets/CORS_Security_Cheat_Sheet.md' },
      { filename: 'cheatsheets_draft/New_Cheat_Sheet.md' },
      { filename: 'cheatsheets/B.md', previous_filename: 'cheatsheets/A.md' },
    ];
    expect(await check(github(files))).toBeNull();
  });

  it('passes Markdown at any path outside dot folders (ADR 0033)', async () => {
    const files = [
      { filename: 'foo/Index.md' },
      { filename: 'index.md' },
      { filename: 'cheatsheets/a/b.md' },
      { filename: 'docs/new.md', previous_filename: 'docs/old.md' },
    ];
    expect(await check(github(files))).toBeNull();
  });

  it('refuses Markdown that tools read as instructions (#225 review, L1)', async () => {
    for (const filename of [
      '.github/skills/review.md',
      '.claude/agents/x.md',
      'CLAUDE.md',
      'AGENTS.md',
    ])
      expect(await check(github([{ filename }])), filename).toBe('not a Markdown-only change');
  });

  it('refuses a workflow, a script or any file that is not Markdown', async () => {
    for (const filename of [
      '.github/workflows/ci.yml',
      'scripts/Update_CheatSheets_Index.py',
      'Index.md.sh',
      'cheatsheets/Index.md/x',
      'cheatsheets/assets/x.png',
      'README.MD',
      'x.mdx',
    ])
      expect(await check(github([{ filename: 'cheatsheets/ok.md' }, { filename }])), filename).toBe(
        'not a Markdown-only change',
      );
  });

  it('passes the root Index.md alone and with a cheat sheet (operator decision 2026-12-02, #132)', async () => {
    expect(await check(github([{ filename: 'Index.md' }]))).toBeNull();
    const files = [{ filename: 'Index.md' }, { filename: 'cheatsheets/A_Cheat_Sheet.md' }];
    expect(await check(github(files))).toBeNull();
  });

  it('refuses a rename from a script to Index.md', async () => {
    const files = [{ filename: 'Index.md', previous_filename: 'scripts/x.py' }];
    expect(await check(github(files))).toBe('not a Markdown-only change');
  });

  it('refuses a rename from outside the sheets', async () => {
    const files = [{ filename: 'cheatsheets/x.md', previous_filename: '.github/workflows/ci.yml' }];
    expect(await check(github(files))).toBe('not a Markdown-only change');
  });

  it('refuses another head, a head that moves while the files are read, and a closed PR', async () => {
    const md = [{ filename: 'cheatsheets/x.md' }];
    expect(await check(github(md), 'b'.repeat(40))).toBe(
      'pull request is not open at that head on the default branch',
    );
    expect(await check(github(md, [HEAD, 'c'.repeat(40)]))).toBe(
      'pull request changed while it was checked',
    );
    expect(await check(github(md, [HEAD], 'closed'))).toBe(
      'pull request is not open at that head on the default branch',
    );
  });

  it('refuses a pull request against another branch than the default (review of #180, L2)', async () => {
    const other = ((url: string) =>
      Promise.resolve(
        Response.json(
          url.includes('/files')
            ? [{ filename: 'cheatsheets/x.md' }]
            : {
                state: 'open',
                head: { sha: HEAD },
                base: { ref: 'legacy', repo: { default_branch: 'master' } },
              },
        ),
      )) as unknown as typeof fetch;
    expect(await check(other)).toBe('pull request is not open at that head on the default branch');
  });

  it('refuses an empty file list', async () => {
    expect(await check(github([]))).toBe('not a Markdown-only change');
  });

  it('refuses more than 100 files', async () => {
    const files = Array.from({ length: 101 }, (_, i) => ({ filename: `cheatsheets/S${i}.md` }));
    expect(await check(github(files))).toBe('not a Markdown-only change');
  });
});
