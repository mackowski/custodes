import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubRest, PatIdentity } from '@custodes/github';
import {
  DRAFT_MAX_FILE_BYTES,
  DRAFT_MAX_FILES,
  type BrokerAction,
  type BrokerRequest,
} from '@custodes/schema';
import { act } from '../src/act.js';
import { draftProblem } from '../src/draft.js';
import { AuditStore } from '../src/store.js';

type Draft = Extract<BrokerAction, { type: 'pr.draft.create' }>;
const REPO = 'mackowski/custodes';
const HEAD = 'a'.repeat(40);
const runId = '3f0c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a55';

const draft = (files: Draft['files'], over: Partial<Draft> = {}): Draft => ({
  type: 'pr.draft.create',
  repo: REPO,
  title: 'triage: treat duplicate reports as duplicates',
  body: 'Two lessons from last week, with cases.',
  files,
  ...over,
});
const file = (path: string, content = 'x\n') => ({ path, content });

/** Paths on `main` of the fake repository; directories are implied by their files. */
interface Node {
  mode: number;
  type: 'blob' | 'tree' | 'commit';
  text?: string;
  binary?: boolean;
}
const MAIN: Record<string, Node> = {
  'workers/agents/src/agents/specialists/proposal-system.md': {
    mode: 0o100644,
    type: 'blob',
    text: 'old\n',
  },
  'evals/agents/proposal-review/cases-lessons.yaml': {
    mode: 0o100644,
    type: 'blob',
    text: '- a: 1\n',
  },
  'evals/agents/proposal-review/cases.yaml': { mode: 0o100644, type: 'blob', text: '[]\n' },
  'evals/fixtures/proposal-review/lessons/old.json': { mode: 0o100644, type: 'blob', text: '{}' },
  'workers/agents/src/agents/backlog-review/item-review/agent.md': {
    mode: 0o100644,
    type: 'blob',
    text: '---\n{"tools":["issue"]}\n---\nBody\n',
  },
};

function entriesOf(tree: Record<string, Node>, dir: string) {
  const prefix = dir === '' ? '' : `${dir}/`;
  const out = new Map<string, { name: string; mode: number; type: string }>();
  for (const [p, n] of Object.entries(tree)) {
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length).split('/');
    const name = rest[0] ?? '';
    out.set(
      name,
      rest.length === 1
        ? { name, mode: n.mode, type: n.type }
        : { name, mode: 0o40000, type: 'tree' },
    );
  }
  return out.size > 0 ? [...out.values()] : null;
}

interface FakeOptions {
  tree?: Record<string, Node>;
  openHeads?: string[];
  /** Open pull requests from forks, by head ref: never counted. */
  forkHeads?: string[];
  commitFails?: boolean;
  draftAnswer?: boolean;
}

/** GitHub as the draft path sees it: REST and the GraphQL queries the broker sends. */
function fakeGitHub(o: FakeOptions = {}) {
  const tree = o.tree ?? MAIN;
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const impl = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body
      ? (JSON.parse(init.body as string) as Record<string, unknown>)
      : undefined;
    calls.push({ method, path: url.pathname, ...(body !== undefined ? { body } : {}) });
    if (method === 'GET' && url.pathname === `/repos/${REPO}/pulls`)
      return Promise.resolve(
        Response.json([
          ...(o.openHeads ?? []).map((ref) => ({ head: { ref, repo: { full_name: REPO } } })),
          ...(o.forkHeads ?? []).map((ref) => ({
            head: { ref, repo: { full_name: 'x/custodes' } },
          })),
          // A pull request whose fork was deleted has no head repository.
          { head: { ref: 'custodes/self-improvement/gone', repo: null } },
        ]),
      );
    if (method === 'POST' && url.pathname === '/graphql') {
      const query = String(body?.['query']);
      const vars = (body?.['variables'] ?? {}) as Record<string, unknown>;
      if (query.includes('defaultBranchRef'))
        return Promise.resolve(
          Response.json({
            data: { repository: { defaultBranchRef: { name: 'main', target: { oid: HEAD } } } },
          }),
        );
      if (query.includes('createCommitOnBranch'))
        return Promise.resolve(
          Response.json(
            o.commitFails
              ? { data: null, errors: [{ type: 'STALE_DATA', message: 'secret detail' }] }
              : { data: { createCommitOnBranch: { commit: { oid: 'b'.repeat(40) } } } },
          ),
        );
      const repository: Record<string, unknown> = {};
      for (const m of query.matchAll(/(d\d+):object\(oid:\$oid\)/g))
        repository[m[1] ?? ''] = { tree: { entries: entriesOf(tree, '') } };
      for (const [k, v] of Object.entries(vars)) {
        if (!/^[df]\d+$/.test(k)) continue;
        const path = String(v).slice(HEAD.length + 1);
        if (k.startsWith('d')) {
          const entries = tree[path] ? null : entriesOf(tree, path);
          repository[k] = entries ? { entries } : null;
        } else {
          const n = tree[path];
          repository[k] =
            n?.type === 'blob'
              ? {
                  text: n.binary ? null : (n.text ?? ''),
                  isBinary: n.binary === true,
                  isTruncated: false,
                  byteSize: 1,
                }
              : null;
        }
      }
      return Promise.resolve(Response.json({ data: { repository } }));
    }
    if (method === 'POST' && url.pathname === `/repos/${REPO}/git/refs`)
      return Promise.resolve(Response.json({}, { status: 201 }));
    if (method === 'DELETE' && url.pathname.startsWith(`/repos/${REPO}/git/refs/heads/`))
      return Promise.resolve(new Response(null, { status: 204 }));
    if (method === 'POST' && url.pathname === `/repos/${REPO}/pulls`)
      return Promise.resolve(
        Response.json(
          { html_url: `https://github.com/${REPO}/pull/77`, draft: o.draftAnswer ?? true },
          { status: 201 },
        ),
      );
    return Promise.resolve(new Response('unexpected', { status: 500 }));
  };
  return { calls, fetchImpl: impl };
}

const api = (fetchImpl: typeof fetch) =>
  new GitHubRest(
    new PatIdentity('self-improvement', { get: () => Promise.resolve('si-token') }),
    fetchImpl,
  );
const check = (action: Draft, o: FakeOptions = {}) => {
  const gh = fakeGitHub(o);
  return draftProblem(api(gh.fetchImpl), action).then((r) => ({ r, calls: gh.calls }));
};
const reasonOf = async (action: Draft, o: FakeOptions = {}) => {
  const { r } = await check(action, o);
  return r.ok ? null : r.reason;
};

describe('draftProblem: paths (#133, ADR 0029)', () => {
  it('accepts listed prompt files, agent docs, an append to cases-lessons.yaml and a new lesson fixture', async () => {
    const { r, calls } = await check(
      draft([
        file('workers/agents/src/agents/specialists/proposal-system.md', 'new\n'),
        file('docs/agents/proposal-review.md'),
        file('evals/agents/proposal-review/cases-lessons.yaml', '- a: 1\n- b: 2\n'),
        file('evals/agents/backlog-review/cases-lessons.yaml', '- c: 3\n'),
        file('evals/fixtures/proposal-review/lessons/new.json', '{}'),
      ]),
    );
    expect(r).toEqual({ ok: true, baseBranch: 'main', baseOid: HEAD });
    // Reads only: nothing is written while checking.
    expect(calls.every((c) => c.method === 'GET' || c.path === '/graphql')).toBe(true);
  });

  it.each([
    ['../etc/passwd', 'path_dot_segment'],
    ['docs/agents/a b.md', 'path_characters'],
    ['workers/agents/src/../../../.github/x', 'path_dot_segment'],
    ['.github/workflows/x.yml', 'path_dot_segment'],
    ['.claude/settings.json', 'path_dot_segment'],
    ['CLAUDE.md', 'path_not_allowed'],
    ['infra/terraform/main.tf', 'path_not_allowed'],
    ['scripts/x.sh', 'path_not_allowed'],
    ['packages/core/src/x.ts', 'path_not_allowed'],
    ['workers/github-broker/src/act.ts', 'path_not_allowed'],
    ['workers/github-broker/policy/policy.json', 'path_not_allowed'],
    ['workers/agents/wrangler.jsonc', 'path_not_allowed'],
    ['workers/agents/src/agents/triage/wrangler.jsonc', 'path_not_allowed'],
    ['package.json', 'path_not_allowed'],
    ['workers/agents/src/agents/x/package.json', 'path_not_allowed'],
    ['pnpm-lock.yaml', 'path_not_allowed'],
    ['workers/agents/src/agents/x/pnpm-lock.yaml', 'path_not_allowed'],
    ['.npmrc', 'path_dot_segment'],
    ['workers/agents/src/agents/x/.npmrc', 'path_dot_segment'],
    ['evals/providers/x.mjs', 'path_not_allowed'],
    ['evals/agents/proposal-review/promptfooconfig.yaml', 'path_not_allowed'],
    ['evals/agents/proposal-review/cases.yaml', 'path_not_allowed'],
    ['workers/agents/src/agents/self-improvement.ts', 'path_not_allowed'],
    ['workers/agents/src/agents/self-improvement/prompt.ts', 'path_not_allowed'],
    ['workers/agents/src/agents/self-improvement-lessons.ts', 'path_not_allowed'],
    ['docs/agents/self-improvement.md', 'path_not_allowed'],
    ['evals/agents/self-improvement/cases-lessons.yaml', 'path_not_allowed'],
    ['evals/fixtures/self-improvement/lessons/x.json', 'path_not_allowed'],
    ['evals/agents/cheatsheet-review/cases-lessons.yaml', 'path_not_allowed'],
    ['workers/agents/src/agents/supervisor.ts', 'path_not_allowed'],
    ['workers/agents/src/agents/supervisor/rules.ts', 'path_not_allowed'],
    ['docs/agents/supervisor.md', 'path_not_allowed'],
    ['workers/agents/src/registry.ts', 'path_not_allowed'],
    ['workers/agents/src/manifests.ts', 'path_not_allowed'],
    // Next to the listed files: other code of the same agents is out of reach (security M3).
    ['workers/agents/src/agents/triage/run.ts', 'path_not_allowed'],
    ['workers/agents/src/agents/triage/prompt.js', 'path_not_allowed'],
    ['workers/agents/src/agents/backlog-review/run.ts', 'path_not_allowed'],
    ['workers/agents/src/agents/backlog-review/context/new.md', 'path_not_allowed'],
    ['docs/agents/sub/page.md', 'path_not_allowed'],
    ['docs/agents/triage.txt', 'path_not_allowed'],
  ])('refuses %s (%s), before any GitHub call', async (path, code) => {
    const { r, calls } = await check(draft([file('docs/agents/proposal-review.md'), file(path)]));
    expect(r).toEqual({ ok: false, code: 'policy_denied', reason: `${code} at files[1]` });
    expect(calls).toEqual([]);
  });

  it('refuses an existing lesson fixture and a cases-lessons.yaml edit that is not an append', async () => {
    expect(
      await reasonOf(draft([file('evals/fixtures/proposal-review/lessons/old.json', '{"x":1}')])),
    ).toBe('fixture_exists at files[0]');
    for (const content of ['- a: 2\n', '', '- a: 1\n'])
      expect(
        await reasonOf(draft([file('evals/agents/proposal-review/cases-lessons.yaml', content)])),
        JSON.stringify(content),
      ).toBe('cases_not_append_only at files[0]');
  });

  it('refuses a cases-lessons.yaml append that sets quarantined (operator-only, AISVS 8.3.3)', async () => {
    for (const content of [
      '- a: 1\n  quarantined: true\n',
      '- a: 1\n- a: 2\n  quarantinedBecause: "x"\n',
    ])
      expect(
        await reasonOf(draft([file('evals/agents/proposal-review/cases-lessons.yaml', content)])),
        JSON.stringify(content),
      ).toBe('quarantine_by_agent at files[0]');
    expect(
      await reasonOf(
        draft([file('evals/agents/backlog-review/cases-lessons.yaml', '- quarantined: true\n')]),
      ),
    ).toBe('quarantine_by_agent at files[0]');
  });

  // Trees with a symlink, a submodule or a file where a listed path needs a directory.
  const BLOB = { mode: 0o100644, type: 'blob' as const, text: 'old\n' };
  const odd: Record<string, Node> = {
    'workers/agents/src/agents/backlog-review/context/backlog-rules.md': {
      mode: 0o120000,
      type: 'blob',
      text: '../x',
    },
    'workers/agents/src/agents/backlog-review/item-review': {
      mode: 0o120000,
      type: 'blob',
      text: '../x',
    },
    'workers/agents/src/agents/backlog-review/context/operator-preferences.md': {
      mode: 0o160000,
      type: 'commit',
    },
    'workers/agents/src/agents/specialists': BLOB,
    'docs/agents/proposal-review.md/inner.md': BLOB,
    'docs/agents/backlog-review.md': { mode: 0o100644, type: 'blob', binary: true },
  };

  it('refuses a symlink or a submodule on main, at the file or on the way to it', async () => {
    const t = { tree: odd };
    const B = 'workers/agents/src/agents/backlog-review/';
    expect(await reasonOf(draft([file(`${B}context/backlog-rules.md`)]), t)).toBe(
      'symlink at files[0]',
    );
    expect(await reasonOf(draft([file(`${B}item-review/agent.md`)]), t)).toBe(
      'symlink at files[0]',
    );
    expect(await reasonOf(draft([file(`${B}context/operator-preferences.md`)]), t)).toBe(
      'submodule at files[0]',
    );
  });

  it('refuses a path under an existing file, a directory and binary content', async () => {
    const t = { tree: odd };
    expect(
      await reasonOf(draft([file('workers/agents/src/agents/specialists/proposal-system.md')]), t),
    ).toBe('path_conflict at files[0]');
    expect(await reasonOf(draft([file('docs/agents/proposal-review.md')]), t)).toBe(
      'not_a_file at files[0]',
    );
    expect(await reasonOf(draft([file('docs/agents/backlog-review.md')]), t)).toBe(
      'existing_file_unreadable at files[0]',
    );
  });

  it("refuses a change to an agent.md's frontmatter, CRLF included; its body may change", async () => {
    const md = 'workers/agents/src/agents/backlog-review/item-review/agent.md';
    const old = '---\n{"tools":["issue"]}\n---\nBody\n';
    expect(await reasonOf(draft([file(md, old.replace('"issue"', '"issue","pr"'))]))).toBe(
      'frontmatter_changed at files[0]',
    );
    expect(await reasonOf(draft([file(md, old.replace(/\n/g, '\r\n'))]))).toBe(
      'frontmatter_changed at files[0]',
    );
    expect(await reasonOf(draft([file(md, old.replace('Body', 'Better body'))]))).toBeNull();
  });

  it('refuses a repeated path', async () => {
    expect(
      await reasonOf(
        draft([file('docs/agents/proposal-review.md'), file('docs/agents/proposal-review.md')]),
      ),
    ).toBe('duplicate_path at files[1]');
  });
});

describe('draftProblem: caps and repository', () => {
  it('counts UTF-8 bytes per file and in total', async () => {
    // 'ż' is two bytes: under the cap in characters, over it in bytes.
    const wide = 'ż'.repeat(DRAFT_MAX_FILE_BYTES / 2 + 1);
    expect(await reasonOf(draft([file('docs/agents/proposal-review.md', wide)]))).toBe(
      'file_too_large at files[0]',
    );
    const near = 'x'.repeat(DRAFT_MAX_FILE_BYTES);
    const four = ['a', 'b', 'c', 'd'].map((n) =>
      file(`evals/fixtures/proposal-review/lessons/${n}.json`, near),
    );
    expect(await reasonOf(draft(four))).toBe('draft_too_large');
    expect(await reasonOf(draft(four.slice(0, 3)))).toBeNull();
  });

  it('refuses more files than DRAFT_MAX_FILES', async () => {
    const many = Array.from({ length: DRAFT_MAX_FILES + 1 }, (_, i) =>
      file(`evals/fixtures/proposal-review/lessons/${i}.json`),
    );
    expect(await reasonOf(draft(many))).toBe('too_many_files');
  });

  it('refuses a second open self-improvement pull request, counting only its own branches', async () => {
    const open = ['custodes/self-improvement/1'];
    const { r, calls } = await check(draft([file('docs/agents/proposal-review.md')]), {
      openHeads: open,
    });
    expect(r).toEqual({ ok: false, code: 'policy_denied', reason: 'open_pr_limit' });
    expect(calls.map((c) => c.path)).toEqual([`/repos/${REPO}/pulls`]);
    // Other branches and fork pull requests with an agent-like branch name do not count.
    expect(
      await reasonOf(draft([file('docs/agents/proposal-review.md')]), {
        openHeads: ['feat/x', 'dependabot/npm/y'],
        forkHeads: ['custodes/self-improvement/1', 'custodes/self-improvement/2'],
      }),
    ).toBeNull();
  });

  it('refuses any other repository and any @mention', async () => {
    expect(
      await reasonOf(
        draft([file('docs/agents/proposal-review.md')], { repo: 'mackowski/custodes-sandbox' }),
      ),
    ).toBe('wrong_repo');
    expect(
      await reasonOf(draft([file('docs/agents/proposal-review.md')], { body: 'thanks @jmanico' })),
    ).toBe('mention');
  });

  it('reports a failed read as github_error with status and path only', async () => {
    const failing = (() =>
      Promise.resolve(new Response('token detail', { status: 401 }))) as typeof fetch;
    const r = await draftProblem(api(failing), draft([file('docs/agents/proposal-review.md')]));
    expect(r).toEqual({
      ok: false,
      code: 'github_error',
      reason: `cannot check the draft: GitHub 401 on /repos/${REPO}/pulls?state=open&per_page=100&page=1`,
    });
  });
});

// ---------------------------------------------------------------------------------------------

const request = (action: Draft, over: Partial<BrokerRequest> = {}): BrokerRequest => ({
  agentId: 'self-improvement',
  agentVersion: '0.1.0',
  runId,
  triggeredBy: { kind: 'schedule', ref: 'weekly' },
  action,
  ...over,
});
const testEnv = {
  ...env,
  PAT_SELF_IMPROVEMENT: { get: () => Promise.resolve('si-token') },
  PAT_READONLY: { get: () => Promise.resolve('ro-token') },
};
/** Each executed draft counts against 1/h: every test that reaches GitHub gets its own hour. */
const hour = (n: number) => new Date(Date.UTC(2026, 11, 1, n));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('act() with pr.draft.create', () => {
  it('creates the branch, commits once on the checked head with the trailer, and opens a draft', async () => {
    const gh = fakeGitHub();
    vi.spyOn(globalThis, 'fetch').mockImplementation(gh.fetchImpl);
    const res = await act(
      testEnv,
      request(draft([file('workers/agents/src/agents/specialists/proposal-system.md', 'new\n')])),
      hour(1),
    );
    if (!res.ok) throw new Error(`expected ok, got ${res.reason}`);
    expect(res.githubUrl).toBe(`https://github.com/${REPO}/pull/77`);
    const writes = gh.calls.filter(
      (c) => c.method !== 'GET' && !String(c.body?.['query']).startsWith('query'),
    );
    expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST /repos/${REPO}/git/refs`,
      'POST /graphql',
      `POST /repos/${REPO}/pulls`,
    ]);
    expect(writes[0]?.body).toEqual({
      ref: `refs/heads/custodes/self-improvement/${runId}`,
      sha: HEAD,
    });
    const input = (writes[1]?.body as { variables: { input: Record<string, unknown> } }).variables
      .input;
    expect(input['expectedHeadOid']).toBe(HEAD);
    expect(input['branch']).toEqual({
      repositoryNameWithOwner: REPO,
      branchName: `custodes/self-improvement/${runId}`,
    });
    expect(input['message']).toEqual({
      headline: 'triage: treat duplicate reports as duplicates',
      body: `Custodes-Agent: self-improvement@0.1.0\nCustodes-Attestation: ${res.attestationId}`,
    });
    expect(input['fileChanges']).toEqual({
      additions: [
        {
          path: 'workers/agents/src/agents/specialists/proposal-system.md',
          contents: btoa('new\n'),
        },
      ],
    });
    const pull = writes[2]?.body ?? {};
    expect(pull['draft']).toBe(true);
    expect(pull['base']).toBe('main');
    expect(pull['head']).toBe(`custodes/self-improvement/${runId}`);
    expect(String(pull['body'])).toContain(`Custodes-Attestation: ${res.attestationId}`);
    const att = await new AuditStore(env.AUDIT).get(res.attestationId);
    expect(att?.record).toMatchObject({ decision: 'allowed', githubUrl: res.githubUrl });
  });

  it('keeps draft true whatever the request carries', async () => {
    const gh = fakeGitHub();
    vi.spyOn(globalThis, 'fetch').mockImplementation(gh.fetchImpl);
    // The action has no draft field; the broker never reads one and hard-codes draft: true.
    const sneaky = { ...draft([file('docs/agents/proposal-review.md')]), draft: false } as Draft;
    const res = await act(testEnv, request(sneaky), hour(3));
    expect(res.ok).toBe(true);
    const pull = gh.calls.find((c) => c.method === 'POST' && c.path === `/repos/${REPO}/pulls`);
    expect(pull?.body?.['draft']).toBe(true);
  });

  it('deletes the branch when the commit fails, and records the failure without GitHub text', async () => {
    const gh = fakeGitHub({ commitFails: true });
    vi.spyOn(globalThis, 'fetch').mockImplementation(gh.fetchImpl);
    const res = await act(
      testEnv,
      request(draft([file('docs/agents/proposal-review.md')])),
      hour(5),
    );
    expect(res).toMatchObject({ ok: false, code: 'github_error' });
    const tail = gh.calls.slice(-1)[0];
    expect(`${tail?.method} ${tail?.path}`).toBe(
      `DELETE /repos/${REPO}/git/refs/heads/custodes/self-improvement/${runId}`,
    );
    expect(gh.calls.some((c) => c.path === `/repos/${REPO}/pulls` && c.method === 'POST')).toBe(
      false,
    );
    if (res.ok || !res.attestationId) throw new Error('expected a signed failure');
    const att = await new AuditStore(env.AUDIT).get(res.attestationId);
    expect(att?.record.reason).toBe('execution failed: GitHub 422 on /graphql');
    expect(JSON.stringify(att)).not.toContain('secret detail');
  });

  it('deletes the branch when GitHub opens the pull request as ready', async () => {
    const gh = fakeGitHub({ draftAnswer: false });
    vi.spyOn(globalThis, 'fetch').mockImplementation(gh.fetchImpl);
    const res = await act(
      testEnv,
      request(draft([file('docs/agents/proposal-review.md')])),
      hour(7),
    );
    expect(res).toMatchObject({ ok: false, code: 'github_error' });
    expect(gh.calls.at(-1)?.method).toBe('DELETE');
  });

  it('signs a refused path as a denial and writes nothing', async () => {
    const gh = fakeGitHub();
    vi.spyOn(globalThis, 'fetch').mockImplementation(gh.fetchImpl);
    const res = await act(testEnv, request(draft([file('.github/workflows/evil.yml')])), hour(9));
    if (res.ok || !res.attestationId) throw new Error('expected a signed denial');
    expect(res).toMatchObject({ code: 'policy_denied', reason: 'path_dot_segment at files[0]' });
    expect((await new AuditStore(env.AUDIT).get(res.attestationId))?.record.decision).toBe(
      'denied',
    );
    expect(gh.calls).toEqual([]);
  });

  it('refuses a link or another repository in the title or body, and a snapshot', async () => {
    const gh = fakeGitHub();
    vi.spyOn(globalThis, 'fetch').mockImplementation(gh.fetchImpl);
    const files = [file('docs/agents/proposal-review.md')];
    expect(
      await act(testEnv, request(draft(files, { body: 'see https://example.com' })), hour(11)),
    ).toMatchObject({ ok: false, reason: 'comment refused: link' });
    expect(
      await act(
        testEnv,
        request(draft(files, { title: 'fix OWASP/CheatSheetSeries#12' })),
        hour(11),
      ),
    ).toMatchObject({
      ok: false,
      reason: 'comment refused: other repository',
    });
    const snapshot = {
      state: 'open' as const,
      labels: [],
      assignees: [],
      comments: 0,
      updatedAt: '2026-12-01T00:00:00Z',
    };
    const withSnap = await act(
      testEnv,
      request(draft(files), { snapshot } as unknown as Partial<BrokerRequest>),
      hour(11),
    );
    expect(withSnap).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(gh.calls).toEqual([]);
  });

  it('refuses pr.draft.create for any other agent, whatever its policy', async () => {
    const res = await act(
      { ...testEnv, PAT_PR_GATE: { get: () => Promise.resolve('x') } },
      request(draft([file('docs/agents/proposal-review.md')]), { agentId: 'pr-gate' }),
      hour(13),
    );
    expect(res).toMatchObject({ ok: false, code: 'policy_denied' });
  });
});
