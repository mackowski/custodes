import { createHash } from 'node:crypto';
import { env } from 'cloudflare:workers';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '@custodes/core';
import {
  AgentPolicy,
  ReadPolicy,
  TRIGGER_LABEL_GRANTS,
  type ApprovalBundle,
  type BrokerAction,
  type BundleApprovalAsk,
  type BrokerRequest,
  type PullSnapshot,
} from '@custodes/schema';
import { act } from '../src/act.js';
import { checkPeopleAndText, createBundleApproval, decideApproval } from '../src/approvals.js';
import { ApprovalStore } from '../src/store.js';
import { policy } from '../src/policy.js';
import { readIssueThread, readPullThread } from '../src/thread.js';
import type { BrokerEnv } from '../src/env.js';

// ADR 0024 in the broker: the mention rule for hotl comments, the trigger-label daily cap,
// issue.close, the pull request thread reader and pull bundles. backlog-review has no policy entry
// yet (#132 v2), so this file adds temporary ones to the parsed module policy and removes them.

const REPO = 'mackowski/custodes-sandbox';
const OTHER_REPO = 'mackowski/other-repo';
const TRIGGER = 'custodes_cheatsheet_review';
const runId = '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44';
const SHA_A = '0123456789abcdef0123456789abcdef01234567';
const SHA_B = '89abcdef0123456789abcdef0123456789abcdef';
const UPDATED = '2026-11-20T10:00:00Z';

/** Every test gets its own day, later than the last: audit rows of one test never count in another. */
let day = 0;
const nextNow = () => new Date(Date.UTC(2027, 0, 1 + 3 * ++day, 10, 0, 0));

let testEnv: BrokerEnv;
let saved: {
  agents: typeof policy.agents;
  reads: typeof policy.reads;
  maintainers: typeof policy.maintainers;
};
/** A copy of the test backlog-review entry, without its HOTL class limits (ADR 0030). */
const CAP_AGENT = 'backlog-trigger-test';

beforeAll(() => {
  testEnv = {
    ...env,
    PAT_BACKLOG_REVIEW: { get: () => Promise.resolve('backlog-token') },
    PAT_TRIAGE_APPLY: { get: () => Promise.resolve('apply-token') },
    PAT_PR_GATE: { get: () => Promise.resolve('gate-token') },
    PAT_READONLY: { get: () => Promise.resolve('read-token') },
  };
  saved = {
    agents: { ...policy.agents },
    reads: { ...policy.reads },
    maintainers: { ...policy.maintainers },
  };
  const repos = [REPO, OTHER_REPO];
  const labels = [TRIGGER.toUpperCase(), 'Custodes_CheatSheet_Review', TRIGGER, 'docker'];
  policy.agents['backlog-review'] = AgentPolicy.parse({
    tokenBinding: 'PAT_BACKLOG_REVIEW',
    mode: 'hotl',
    tier: 'T1',
    repos,
    actions: [
      'issue.comment',
      'issue.label.add',
      'issue.label.remove',
      'issue.close',
      'pr.ci.approve',
    ],
    labels,
  });
  // The trigger-label cap tests add the label directly on an issue: backlog-review's own HOTL
  // limits (ADR 0030, tested in hotl.test.ts) would refuse that, so they run as a copy of its entry
  // under another id, granted the trigger label for this file only.
  policy.agents[CAP_AGENT] = policy.agents['backlog-review'];
  (TRIGGER_LABEL_GRANTS as Record<string, readonly string[]>)[CAP_AGENT] = [TRIGGER];
  policy.reads[CAP_AGENT] = ReadPolicy.parse({
    tokenBinding: 'PAT_READONLY',
    repos,
    resources: ['issue', 'comments', 'pull', 'pull_reviews', 'pull_files'],
  });
  // The same actions behind an approval, for bundles.
  policy.agents['backlog-bundle'] = AgentPolicy.parse({
    tokenBinding: 'PAT_BACKLOG_REVIEW',
    mode: 'hitl',
    tier: 'T1',
    repos,
    actions: ['issue.comment', 'issue.label.add', 'issue.close', 'pr.close'],
    labels,
  });
  // No label grant: assignment and unassignment.
  policy.agents['backlog-plain'] = AgentPolicy.parse({
    tokenBinding: 'PAT_BACKLOG_REVIEW',
    mode: 'hotl',
    tier: 'T1',
    repos,
    actions: ['issue.comment', 'issue.close', 'issue.assign', 'issue.unassign'],
  });
  for (const id of ['backlog-review', 'backlog-bundle', 'backlog-plain'])
    policy.reads[id] = ReadPolicy.parse({
      tokenBinding: 'PAT_READONLY',
      repos,
      resources: ['issue', 'comments', 'pull', 'pull_reviews', 'pull_files'],
    });
});
afterAll(() => {
  Reflect.deleteProperty(TRIGGER_LABEL_GRANTS, CAP_AGENT);
  policy.agents = saved.agents;
  policy.reads = saved.reads;
  policy.maintainers = saved.maintainers;
});
afterEach(() => {
  vi.restoreAllMocks();
  policy.maintainers = { ...saved.maintainers };
});

interface Fake {
  /** `pull` serves the number as a pull request (the issue read carries `pull_request`). */
  pull?: boolean;
  author?: string;
  commenters?: string[];
  reviewers?: { login: string; type?: string }[];
  head?: string;
  /** The pull request's changed files (`pr.ci.approve`, #132 v2). */
  files?: string[];
  /** Answer GETs whose path ends with one of these with a 500. */
  failReads?: string[];
  /** Answer these writes (`METHOD /path`, repository stripped) with a 500. */
  failWrites?: string[];
}
interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** A fake GitHub for one issue or pull request number on any repository; `t` can change mid-test. */
function fakeGithub(t: Fake = {}, n = 7) {
  const gets: string[] = [];
  const writes: Call[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as Request).url);
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '');
    const body: unknown = init?.body ? JSON.parse(init.body as string) : undefined;
    if (method === 'GET') {
      gets.push(path);
      if ((t.failReads ?? []).some((s) => path.endsWith(s)))
        return Promise.resolve(new Response('boom', { status: 500 }));
      const common = {
        state: 'open',
        user: { login: t.author ?? 'author' },
        labels: [],
        assignees: [],
        comments: (t.commenters ?? []).length,
        updated_at: UPDATED,
      };
      if (path === `/issues/${n}`)
        return Promise.resolve(
          Response.json({ ...common, ...(t.pull ? { pull_request: {} } : {}) }),
        );
      if (path === `/pulls/${n}`)
        return Promise.resolve(
          Response.json({
            ...common,
            head: { sha: t.head ?? SHA_A, ref: 'fix', repo: { full_name: 'alice/fork' } },
            base: { ref: 'main', repo: { default_branch: 'main' } },
          }),
        );
      if (path === `/pulls/${n}/files`)
        return Promise.resolve(
          Response.json(
            url.searchParams.get('page') === '1'
              ? (t.files ?? []).map((filename) => ({ filename }))
              : [],
          ),
        );
      if (path === '/actions/runs')
        return Promise.resolve(
          Response.json({
            workflow_runs: [
              {
                id: 41,
                head_sha: t.head ?? SHA_A,
                head_branch: 'fix',
                head_repository: { full_name: 'alice/fork' },
                event: 'pull_request',
                status: 'completed',
                conclusion: 'action_required',
              },
            ],
          }),
        );
      if (path === `/issues/${n}/comments`)
        return Promise.resolve(
          Response.json(
            (t.commenters ?? []).map((login, i) => ({
              id: i + 1,
              updated_at: UPDATED,
              user: { login },
            })),
          ),
        );
      if (path === `/pulls/${n}/reviews`)
        return Promise.resolve(
          Response.json(
            (t.reviewers ?? []).map((r, i) => ({
              id: 500 + i,
              state: 'COMMENTED',
              submitted_at: UPDATED,
              user: { login: r.login, ...(r.type ? { type: r.type } : {}) },
            })),
          ),
        );
      return Promise.resolve(new Response('not found', { status: 404 }));
    }
    writes.push({ method, path, body });
    if ((t.failWrites ?? []).includes(`${method} ${path}`))
      return Promise.resolve(new Response('boom', { status: 500 }));
    if (path === `/issues/${n}/assignees`)
      return Promise.resolve(
        Response.json(
          {
            assignees:
              method === 'DELETE'
                ? []
                : [{ login: (body as { assignees: string[] }).assignees[0] }],
          },
          { status: 201 },
        ),
      );
    if (path === `/issues/${n}/comments`)
      return Promise.resolve(
        Response.json({ html_url: `https://github.com/x/y/issues/${n}#c1` }, { status: 201 }),
      );
    return Promise.resolve(Response.json({ state: 'closed' }));
  });
  return { gets, writes };
}

const request = (action: BrokerAction, agentId = 'backlog-review'): BrokerRequest => ({
  agentId,
  agentVersion: '0.1.0',
  runId,
  triggeredBy: { kind: 'cli', ref: 'adr0024' },
  action,
});
const comment = (body: string, issue = 7, repo = REPO): BrokerAction => ({
  type: 'issue.comment',
  repo,
  issue,
  body,
});
const addLabels = (labels: string[], repo = REPO, issue = 7): BrokerAction => ({
  type: 'issue.label.add',
  repo,
  issue,
  labels,
});

describe('mentions in a hotl comment (ADR 0024)', () => {
  // backlog-plain: backlog-review's own direct comments also meet its HOTL class limits (hotl.ts).
  it('refuses a comment that names a stranger, and writes nothing', async () => {
    const gh = fakeGithub({ commenters: ['carol'] });
    const r = await act(testEnv, request(comment('cc @stranger'), 'backlog-plain'), nextNow());
    expect(r).toMatchObject({
      ok: false,
      code: 'policy_denied',
      reason: '@stranger is neither in the thread nor a listed maintainer',
    });
    expect(gh.writes).toEqual([]);
  });

  it('refuses a stranger named next to an allowed person, and a close that names one', async () => {
    const gh = fakeGithub({ commenters: ['carol'] });
    const now = nextNow();
    expect(
      await act(testEnv, request(comment('@carol and @stranger'), 'backlog-plain'), now),
    ).toMatchObject({
      ok: false,
      code: 'policy_denied',
    });
    const close: BrokerAction = {
      type: 'issue.close',
      repo: REPO,
      issue: 7,
      body: 'bye @stranger',
      stateReason: 'not_planned',
    };
    expect(await act(testEnv, request(close, 'backlog-plain'), now)).toMatchObject({
      ok: false,
      code: 'policy_denied',
    });
    expect(gh.writes).toEqual([]);
  });

  it('allows naming the issue author or a commenter, in any letter case', async () => {
    const gh = fakeGithub({ author: 'Author', commenters: ['carol'] });
    const now = nextNow();
    expect(
      await act(testEnv, request(comment('thanks @author'), 'backlog-plain'), now),
    ).toMatchObject({ ok: true });
    expect(await act(testEnv, request(comment('see @Carol'), 'backlog-plain'), now)).toMatchObject({
      ok: true,
    });
    expect(gh.writes.map((w) => w.method + ' ' + w.path)).toEqual([
      'POST /issues/7/comments',
      'POST /issues/7/comments',
    ]);
  });

  it('allows naming a listed maintainer who is not in the thread, after reading it', async () => {
    policy.maintainers[REPO] = ['Maint'];
    const gh = fakeGithub();
    const r = await act(testEnv, request(comment('ping @maint'), 'backlog-plain'), nextNow());
    expect(r).toMatchObject({ ok: true });
    // Every mention reads the target, so a ping never posts on a thread nobody read (lean review).
    expect(gh.gets).toContain('/issues/7');
    expect(gh.writes).toHaveLength(1);
  });

  it('keeps maintainers per repository: a maintainer of another repository is a stranger', async () => {
    policy.maintainers[OTHER_REPO] = ['maint'];
    const gh = fakeGithub();
    const r = await act(testEnv, request(comment('ping @maint'), 'backlog-plain'), nextNow());
    expect(r).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(gh.writes).toEqual([]);
  });

  it('reads the thread when a maintainer and a stranger are both named, and refuses', async () => {
    policy.maintainers[REPO] = ['maint'];
    const gh = fakeGithub();
    const r = await act(testEnv, request(comment('@maint @stranger'), 'backlog-plain'), nextNow());
    expect(r).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(gh.gets).toContain('/issues/7');
    expect(gh.writes).toEqual([]);
  });

  it('does not read the thread for a comment that names nobody', async () => {
    const gh = fakeGithub();
    expect(
      await act(testEnv, request(comment('plain text'), 'backlog-plain'), nextNow()),
    ).toMatchObject({
      ok: true,
    });
    expect(gh.gets).toEqual([]);
  });

  it('falls back to the pull request thread for a comment on a pull request, reviewers included', async () => {
    const gh = fakeGithub({
      pull: true,
      commenters: ['carol'],
      reviewers: [{ login: 'rita' }, { login: 'copilot-bot', type: 'Bot' }],
    });
    const now = nextNow();
    expect(
      await act(testEnv, request(comment('thanks @rita'), 'backlog-plain'), now),
    ).toMatchObject({ ok: true });
    expect(gh.gets).toEqual(
      expect.arrayContaining(['/issues/7', '/pulls/7', '/issues/7/comments', '/pulls/7/reviews']),
    );
    // A bot reviewer is not a person to name, and a stranger is refused here too.
    expect(
      await act(testEnv, request(comment('@copilot-bot'), 'backlog-plain'), now),
    ).toMatchObject({
      ok: false,
      code: 'policy_denied',
    });
    expect(await act(testEnv, request(comment('@stranger'), 'backlog-plain'), now)).toMatchObject({
      ok: false,
      code: 'policy_denied',
    });
    expect(gh.writes).toHaveLength(1);
  });

  it('refuses when the thread cannot be read, and says so', async () => {
    for (const failReads of [['/issues/7'], ['/issues/7/comments']]) {
      const gh = fakeGithub({ failReads });
      const r = await act(testEnv, request(comment('hi @author'), 'backlog-plain'), nextNow());
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe('policy_denied');
        expect(r.reason.startsWith('cannot check the thread')).toBe(true);
      }
      expect(gh.writes).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it('refuses when a pull request thread cannot be read', async () => {
    fakeGithub({ pull: true, failReads: ['/pulls/7/reviews'] });
    const r = await act(testEnv, request(comment('hi @author'), 'backlog-plain'), nextNow());
    expect(r).toMatchObject({ ok: false, code: 'policy_denied' });
    if (!r.ok) expect(r.reason).toMatch(/^cannot check the thread/);
  });
});

describe('trigger-label daily cap (ADR 0024)', () => {
  const add = (now: Date, labels = [TRIGGER], repo = REPO) =>
    act(testEnv, request(addLabels(labels, repo), CAP_AGENT), now);
  const hours = (d: Date, h: number) => new Date(d.getTime() + h * 3_600_000);

  it('allows three adds on a repository in 24 hours and denies the fourth', async () => {
    const gh = fakeGithub();
    const now = nextNow();
    for (const h of [-5, -3, -1])
      expect(await add(hours(now, h)), `h${h}`).toMatchObject({ ok: true });
    const r = await add(now);
    expect(r).toMatchObject({ ok: false, code: 'policy_denied' });
    if (!r.ok) expect(r.reason).toContain('daily cap');
    expect(gh.writes).toHaveLength(3);
  });

  it('does not count an add that is 25 hours old', async () => {
    fakeGithub();
    const now = nextNow();
    for (const m of [0, 1, 2])
      expect(await add(new Date(hours(now, -25).getTime() + m * 60_000))).toMatchObject({
        ok: true,
      });
    // Three more now: the old ones are outside the window of every one of these checks.
    for (let i = 0; i < 3; i++) expect(await add(now), `now ${i}`).toMatchObject({ ok: true });
    expect(await add(now)).toMatchObject({ ok: false });
  });

  it('counts only the trigger label, not other labels', async () => {
    const gh = fakeGithub();
    const now = nextNow();
    for (const h of [-6, -5, -4, -3])
      expect(await add(hours(now, h), ['docker'])).toMatchObject({ ok: true });
    for (const h of [-3, -2, -1]) expect(await add(hours(now, h))).toMatchObject({ ok: true });
    expect(await add(now, ['docker'])).toMatchObject({ ok: true });
    expect(await add(now)).toMatchObject({ ok: false });
    expect(gh.writes).toHaveLength(8);
  });

  it('matches the label case-insensitively', async () => {
    fakeGithub();
    const now = nextNow();
    expect(await add(hours(now, -3), [TRIGGER])).toMatchObject({ ok: true });
    expect(await add(hours(now, -2), ['Custodes_CheatSheet_Review'])).toMatchObject({ ok: true });
    expect(await add(hours(now, -1), [TRIGGER.toUpperCase()])).toMatchObject({ ok: true });
    for (const label of [TRIGGER, 'Custodes_CheatSheet_Review', TRIGGER.toUpperCase()])
      expect(await add(now, [label]), label).toMatchObject({ ok: false });
  });

  it('caps per repository', async () => {
    fakeGithub();
    const now = nextNow();
    for (const h of [-3, -2, -1]) await add(hours(now, h));
    expect(await add(now)).toMatchObject({ ok: false });
    expect(await add(now, [TRIGGER], OTHER_REPO)).toMatchObject({ ok: true });
  });

  it('refuses the trigger label for an agent without a grant before any cap applies', async () => {
    const gh = fakeGithub();
    const r = await act(testEnv, { ...request(addLabels([TRIGGER]), 'triage-apply') }, nextNow());
    expect(r).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(gh.writes).toEqual([]);
  });
});

describe('issue.close through act (ADR 0024)', () => {
  it('posts the comment with its attestation trailer, then closes with the reason', async () => {
    const gh = fakeGithub();
    const r = await act(
      testEnv,
      request(
        {
          type: 'issue.close',
          repo: REPO,
          issue: 7,
          body: 'Done in #8.',
          stateReason: 'completed',
          // backlog-review's own HOTL limits refuse a direct close (ADR 0032): the copy has none.
        },
        CAP_AGENT,
      ),
      nextNow(),
    );
    expect(r).toMatchObject({ ok: true });
    expect(gh.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      'POST /issues/7/comments',
      'PATCH /issues/7',
    ]);
    const posted = (gh.writes[0]?.body as { body: string }).body;
    expect(posted.startsWith('Done in #8.')).toBe(true);
    if (r.ok) expect(posted).toContain(r.attestationId);
    expect(gh.writes[1]?.body).toEqual({ state: 'closed', state_reason: 'completed' });
  });

  it('is refused for an agent that was not granted it', async () => {
    const gh = fakeGithub();
    const r = await act(
      testEnv,
      request(
        { type: 'issue.close', repo: REPO, issue: 7, body: 'x', stateReason: 'completed' },
        'triage-apply',
      ),
      nextNow(),
    );
    expect(r).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(gh.writes).toEqual([]);
  });
});

describe('readPullThread (ADR 0024)', () => {
  const read = (t: Fake) => {
    fakeGithub(t);
    return readPullThread(testEnv, 'backlog-review', runId, REPO, 7);
  };

  it('returns the head sha, digests and people, and the reviews digest changes with a new review', async () => {
    const one = await read({ commenters: ['carol'], reviewers: [{ login: 'rita' }] });
    expect(one.ok).toBe(true);
    if (!one.ok) return;
    expect(one.snapshot).toMatchObject({
      state: 'open',
      headSha: SHA_A,
      comments: 1,
      updatedAt: UPDATED,
      commentsDigest: createHash('sha256')
        .update(canonicalJson([[1, UPDATED]]))
        .digest('hex'),
      reviewsDigest: createHash('sha256')
        .update(canonicalJson([[500, 'COMMENTED', UPDATED]]))
        .digest('hex'),
    });
    expect(one.people).toEqual(['author', 'carol', 'rita']);
    vi.restoreAllMocks();
    const two = await read({
      commenters: ['carol'],
      reviewers: [{ login: 'rita' }, { login: 'sam' }],
    });
    expect(two.ok && two.snapshot.reviewsDigest).not.toBe(one.snapshot.reviewsDigest);
    expect(two.ok && two.snapshot.commentsDigest).toBe(one.snapshot.commentsDigest);
    expect(two.ok && two.people).toContain('sam');
  });

  it('changes the snapshot when a commit is pushed', async () => {
    const a = await read({ head: SHA_A });
    vi.restoreAllMocks();
    const b = await read({ head: SHA_B });
    expect(a.ok && b.ok && a.snapshot.headSha !== b.snapshot.headSha).toBe(true);
  });

  it('leaves bot reviewers out of the people', async () => {
    const t = await read({
      reviewers: [
        { login: 'copilot-pull-request-reviewer', type: 'Bot' },
        { login: 'rita' },
        { login: 'RITA' },
      ],
    });
    expect(t.ok && t.people).toEqual(['author', 'rita']);
  });

  it.each(['abc123', SHA_A.toUpperCase(), SHA_A + '0', ''])(
    'fails closed on a head sha that is not 40 lowercase hex: %j',
    async (head) => {
      expect(await read({ head })).toEqual({ ok: false, reason: 'unexpected pull request shape' });
    },
  );

  it('fails closed when the reviews cannot be read', async () => {
    const t = await read({ failReads: ['/pulls/7/reviews'] });
    expect(t.ok).toBe(false);
  });
});

describe('pull request bundles (ADR 0024)', () => {
  const askFor = (
    agentId: string,
    actions: BrokerAction[],
    snapshot: ApprovalBundle['snapshot'],
  ): BundleApprovalAsk => ({
    request: {
      agentId,
      agentVersion: '0.1.0',
      runId,
      triggeredBy: { kind: 'cli', ref: 'pull:7' },
      bundle: { actions, snapshot },
    },
    rationale: 'proposal',
  });
  const snapshotNow = async (): Promise<PullSnapshot> => {
    const thread = await readPullThread(testEnv, 'backlog-bundle', runId, REPO, 7);
    if (!thread.ok) throw new Error(thread.reason);
    return thread.snapshot;
  };
  // BUNDLE_ORDER: labels, comment, then the closing action last.
  const bundleActions = (): BrokerAction[] => [
    addLabels(['docker']),
    comment('Heads up, closing.'),
    { type: 'pr.close', repo: REPO, pull: 7, body: 'Closing, superseded.' },
  ];

  it('keeps a bundle pending when its trigger label is past the daily cap (lean review)', async () => {
    const agent = policy.agents[CAP_AGENT];
    if (!agent) throw new Error('fixture');
    const gh = fakeGithub({ commenters: ['carol'] });
    const now = nextNow();
    for (const h of [3, 2, 1])
      expect(
        await act(
          testEnv,
          request(addLabels([TRIGGER]), CAP_AGENT),
          new Date(now.getTime() - h * 3_600_000),
        ),
      ).toMatchObject({ ok: true });
    const saved = agent.mode;
    agent.mode = 'hitl';
    try {
      const snap = await snapshotNow();
      const created = await createBundleApproval(
        testEnv,
        askFor(CAP_AGENT, [addLabels([TRIGGER]), comment('Full review requested.')], snap),
        now,
      );
      if (!created.ok) throw new Error(created.error);
      const before = gh.writes.length;
      expect(
        await decideApproval(testEnv, created.approval.id, 'approved', 'op@example.org', now),
      ).toEqual({ result: 'rate_limited' });
      // Nothing ran and the approval is still pending, so it can be approved tomorrow.
      expect(gh.writes).toHaveLength(before);
    } finally {
      agent.mode = saved;
    }
  });

  it('refuses a pull bundle of issue actions for triage-apply: its read policy has no pull', async () => {
    const gh = fakeGithub({ commenters: ['carol'] });
    const snap = await snapshotNow();
    const out = await createBundleApproval(
      testEnv,
      askFor('triage-apply', [{ ...addLabels(['docker']) }], snap),
      nextNow(),
    );
    expect(out).toMatchObject({ ok: false, status: 403 });
    if (!out.ok) expect(out.error).toContain('pull read failed: policy_denied');
    expect(gh.writes).toEqual([]);
  });

  it('refuses a pull bundle for triage-apply: its policy has no pr.close', async () => {
    const t: Fake = { commenters: ['carol'] };
    const gh = fakeGithub(t);
    const snap = await snapshotNow();
    const out = await createBundleApproval(
      testEnv,
      askFor('triage-apply', [{ type: 'pr.close', repo: REPO, pull: 7, body: 'x' }], snap),
      nextNow(),
    );
    expect(out).toEqual({ ok: false, status: 403, error: 'action pr.close not allowed' });
    expect(gh.writes).toEqual([]);
  });

  it('runs labels, comment and pr.close in order when the pull request is unchanged', async () => {
    const t: Fake = { commenters: ['carol'], reviewers: [{ login: 'rita' }] };
    const gh = fakeGithub(t);
    const snap = await snapshotNow();
    const now = nextNow();
    const created = await createBundleApproval(
      testEnv,
      askFor('backlog-bundle', bundleActions(), snap),
      now,
    );
    if (!created.ok) throw new Error(created.error);
    expect(gh.writes).toEqual([]);
    const out = await decideApproval(
      testEnv,
      created.approval.id,
      'approved',
      'op@example.org',
      now,
    );
    expect(out).toMatchObject({ result: 'ok', decision: 'approved' });
    expect('steps' in out && out.steps?.map((s) => `${s.type}:${s.outcome}`)).toEqual([
      'issue.label.add:done',
      'issue.comment:done',
      'pr.close:done',
    ]);
    expect(gh.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      'POST /issues/7/labels',
      'POST /issues/7/comments',
      'POST /issues/7/comments',
      'PATCH /pulls/7',
    ]);
    expect(gh.writes[3]?.body).toEqual({ state: 'closed' });
  });

  it('runs nothing when the head sha moved between the proposal and the click', async () => {
    const t: Fake = { commenters: ['carol'], head: SHA_A };
    const gh = fakeGithub(t);
    const snap = await snapshotNow();
    const now = nextNow();
    const created = await createBundleApproval(
      testEnv,
      askFor('backlog-bundle', bundleActions(), snap),
      now,
    );
    if (!created.ok) throw new Error(created.error);
    t.head = SHA_B; // a push after the proposal
    const out = await decideApproval(
      testEnv,
      created.approval.id,
      'approved',
      'op@example.org',
      now,
    );
    expect(out).toMatchObject({
      result: 'ok',
      decision: 'approved',
      executed: {
        ok: false,
        code: 'approval_invalid',
        reason: 'stale: the target changed since the proposal',
      },
    });
    expect('steps' in out && out.steps?.every((s) => s.outcome === 'not_run')).toBe(true);
    expect(gh.writes).toEqual([]);
  });

  it('refuses at the request when the head sha already differs from the snapshot', async () => {
    const t: Fake = { head: SHA_B };
    const gh = fakeGithub(t);
    const snap = { ...(await snapshotNow()), headSha: SHA_A };
    expect(
      await createBundleApproval(
        testEnv,
        askFor('backlog-bundle', bundleActions(), snap),
        nextNow(),
      ),
    ).toEqual({ ok: false, status: 403, error: 'stale: the target changed since the proposal' });
    expect(gh.writes).toEqual([]);
  });

  it('runs nothing when a review was added after the proposal', async () => {
    const t: Fake = { reviewers: [] };
    const gh = fakeGithub(t);
    const snap = await snapshotNow();
    const now = nextNow();
    const created = await createBundleApproval(
      testEnv,
      askFor('backlog-bundle', bundleActions(), snap),
      now,
    );
    if (!created.ok) throw new Error(created.error);
    t.reviewers = [{ login: 'rita' }];
    const out = await decideApproval(
      testEnv,
      created.approval.id,
      'approved',
      'op@example.org',
      now,
    );
    expect(out).toMatchObject({ executed: { ok: false, code: 'approval_invalid' } });
    expect(gh.writes).toEqual([]);
  });

  it('refuses a pull bundle whose comment names a stranger', async () => {
    const t: Fake = {};
    fakeGithub(t);
    const snap = await snapshotNow();
    const actions: BrokerAction[] = [
      comment('hello @stranger'),
      { type: 'pr.close', repo: REPO, pull: 7, body: 'bye' },
    ];
    expect(
      await createBundleApproval(testEnv, askFor('backlog-bundle', actions, snap), nextNow()),
    ).toEqual({
      ok: false,
      status: 403,
      error: '@stranger is neither in the thread nor a listed maintainer',
    });
  });
});

describe('security-review fixes (ADR 0024)', () => {
  const close = (body: string, issue = 7): BrokerAction => ({
    type: 'issue.close',
    repo: REPO,
    issue,
    body,
    stateReason: 'completed',
  });

  describe('hidden text in a comment, on every path', () => {
    const hidden: [string, string][] = [
      ['&#64;stranger', 'comment refused: character reference'],
      ['&#x40;stranger', 'comment refused: character reference'],
      ['&commat;stranger', 'comment refused: character reference'],
      ['@&#115;tranger', 'comment refused: character reference'],
      ['<!-- hidden', 'comment refused: comment marker'],
      ['text -->', 'comment refused: comment marker'],
    ];
    it.each(hidden)(
      'refuses %j on a hotl comment and a close, with no write and no read',
      async (body, reason) => {
        const gh = fakeGithub({ commenters: ['carol'] });
        const now = nextNow();
        for (const action of [comment(body), close(body)])
          expect(await act(testEnv, request(action), now), action.type).toMatchObject({
            ok: false,
            code: 'policy_denied',
            reason,
          });
        expect(gh.writes).toEqual([]);
        expect(gh.gets).toEqual([]);
      },
    );

    it.each([
      ['a link in a comment', () => comment('see https://example.com/x'), 'comment refused: link'],
      [
        'another repository in a close',
        () => close('Done in evil/repo#12.'),
        'comment refused: other repository',
      ],
    ])('refuses %s on the hotl path too (operator decision)', async (_n, action, reason) => {
      const gh = fakeGithub();
      const r = await act(testEnv, request(action(), 'backlog-plain'), nextNow());
      expect(r).toMatchObject({ ok: false, code: 'policy_denied', reason });
      expect(gh.writes).toEqual([]);
    });

    const prClose = (body: string, agentId: string) =>
      request({ type: 'pr.close', repo: REPO, pull: 7, body }, agentId);
    const CONTRIBUTING =
      'See https://github.com/OWASP/CheatSheetSeries/blob/master/CONTRIBUTING.md';

    it.each([
      [
        'a link plus a character reference',
        'https://example.com &#64;stranger',
        'character reference',
      ],
      [
        'a link plus a comment marker',
        'https://example.com <!-- fake trailer -->',
        'comment marker',
      ],
    ])(
      "still refuses %s in pr-gate's pr.close: the exemption covers links only",
      async (_n, body, problem) => {
        const gh = fakeGithub();
        const r = await act(testEnv, prClose(body, 'pr-gate'), nextNow());
        expect(r).toMatchObject({
          ok: false,
          code: 'policy_denied',
          reason: `comment refused: ${problem}`,
        });
        expect(gh.writes).toEqual([]);
      },
    );

    it("keeps links for pr-gate's pr.close: its close comment links CONTRIBUTING.md", async () => {
      const gh = fakeGithub();
      const r = await act(testEnv, prClose(CONTRIBUTING, 'pr-gate'), nextNow());
      expect(r).toMatchObject({ ok: true });
      expect(gh.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
        'POST /issues/7/comments',
        'PATCH /pulls/7',
      ]);
    });

    it("refuses links in any other agent's pr.close (CI review of #165)", async () => {
      const agent = policy.agents['backlog-plain'];
      if (!agent) throw new Error('fixture');
      const saved = agent.actions;
      agent.actions = [...saved, 'pr.close'];
      try {
        const gh = fakeGithub();
        const r = await act(testEnv, prClose(CONTRIBUTING, 'backlog-plain'), nextNow());
        expect(r).toMatchObject({
          ok: false,
          code: 'policy_denied',
          reason: 'comment refused: link',
        });
        expect(gh.writes).toEqual([]);
      } finally {
        agent.actions = saved;
      }
    });
  });

  describe('issue.close never reaches a pull request', () => {
    it('refuses a direct comment sent with an issue snapshot on a pull request number (#207, N1)', async () => {
      const gh = fakeGithub({ pull: true });
      const r = await act(
        testEnv,
        {
          ...request(comment('Any update on this?')),
          snapshot: {
            state: 'open',
            labels: [],
            assignees: [],
            comments: 0,
            updatedAt: '2020-01-01T00:00:00Z',
            commentsDigest: '0'.repeat(64),
          },
        },
        nextNow(),
      );
      expect(r).toMatchObject({
        ok: false,
        code: 'policy_denied',
        reason: 'cannot check the thread: not an issue',
      });
      expect(gh.writes).toEqual([]);
    });
    it('refuses a HELP_WANTED removal sent with an issue snapshot on a pull request number (#207, CI review nit)', async () => {
      // Grant the label here, so the request gets past the label check to the thread check.
      const agent = policy.agents['backlog-review'];
      if (!agent) throw new Error('fixture');
      const saved = agent.labels;
      agent.labels = [...(saved ?? []), 'HELP_WANTED'];
      try {
        const gh = fakeGithub({ pull: true });
        const r = await act(
          testEnv,
          {
            ...request({
              type: 'issue.label.remove',
              repo: REPO,
              issue: 7,
              labels: ['HELP_WANTED'],
            }),
            snapshot: {
              state: 'open',
              labels: ['HELP_WANTED'],
              assignees: [],
              comments: 0,
              updatedAt: '2020-01-01T00:00:00Z',
              commentsDigest: '0'.repeat(64),
            },
          },
          nextNow(),
        );
        expect(r).toMatchObject({
          ok: false,
          code: 'policy_denied',
          reason: 'cannot check the thread: not an issue',
        });
        expect(gh.writes).toEqual([]);
      } finally {
        agent.labels = saved;
      }
    });
    it('is refused on a pull request number even with no mentions, and writes nothing', async () => {
      const gh = fakeGithub({ pull: true });
      const r = await act(testEnv, request(close('Closing, thanks.')), nextNow());
      expect(r).toMatchObject({
        ok: false,
        code: 'policy_denied',
        reason: 'cannot check the thread: not an issue',
      });
      expect(gh.writes).toEqual([]);
      expect(gh.gets.some((p) => p.startsWith('/pulls/'))).toBe(false);
    });
    it('reads the issue once on an issue with no mentions, then closes it', async () => {
      const gh = fakeGithub();
      expect(await act(testEnv, request(close('Done.'), CAP_AGENT), nextNow())).toMatchObject({
        ok: true,
      });
      expect(gh.gets.filter((p) => p === '/issues/7')).toHaveLength(1);
      expect(gh.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
        'POST /issues/7/comments',
        'PATCH /issues/7',
      ]);
    });
    it('is refused when the issue cannot be read', async () => {
      const gh = fakeGithub({ failReads: ['/issues/7'] });
      const r = await act(testEnv, request(close('Done.')), nextNow());
      expect(r).toMatchObject({ ok: false, code: 'policy_denied' });
      if (!r.ok) expect(r.reason).toMatch(/^cannot check the thread:/);
      expect(gh.writes).toEqual([]);
    });
  });

  describe('maintainers never widen assignment', () => {
    const assign = (login: string): BrokerAction => ({
      type: 'issue.assign',
      repo: REPO,
      issue: 7,
      assignees: [login],
    });
    it('refuses a maintainer outside the thread as assignee via hotl act, but lets a comment ping them', async () => {
      policy.maintainers[REPO] = ['maint'];
      const gh = fakeGithub({ commenters: ['carol'] });
      const now = nextNow();
      expect(await act(testEnv, request(assign('maint'), 'backlog-plain'), now)).toMatchObject({
        ok: false,
        code: 'policy_denied',
        reason: '@maint is not in the thread',
      });
      expect(gh.writes).toEqual([]);
      expect(
        await act(testEnv, request(comment('ping @maint'), 'backlog-plain'), now),
      ).toMatchObject({
        ok: true,
      });
      // A thread person is still assignable.
      expect(await act(testEnv, request(assign('carol'), 'backlog-plain'), now)).toMatchObject({
        ok: true,
      });
      expect(gh.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
        'POST /issues/7/comments',
        'POST /issues/7/assignees',
      ]);
    });
    it('refuses a maintainer as assignee in a bundle but allows the mention', () => {
      policy.maintainers[REPO] = ['maint'];
      const people = ['author', 'carol'];
      expect(checkPeopleAndText([assign('maint')], REPO, people)).toEqual({
        ok: false,
        reason: '@maint is not in the thread',
      });
      expect(checkPeopleAndText([comment('ping @Maint')], REPO, people)).toEqual({ ok: true });
      expect(checkPeopleAndText([assign('carol'), comment('ping @maint')], REPO, people)).toEqual({
        ok: true,
      });
    });
  });

  describe('issue.unassign', () => {
    const unassign: BrokerAction = {
      type: 'issue.unassign',
      repo: REPO,
      issue: 7,
      assignees: ['alice'],
    };
    it('is denied for an agent without it in its policy, and writes nothing', async () => {
      const gh = fakeGithub();
      expect(await act(testEnv, request(unassign, 'backlog-review'), nextNow())).toMatchObject({
        ok: false,
        code: 'policy_denied',
        reason: 'action issue.unassign not allowed',
      });
      expect(gh.writes).toEqual([]);
    });
    it('sends DELETE /assignees for an agent that has it, naming nobody to check', async () => {
      const gh = fakeGithub();
      expect(await act(testEnv, request(unassign, 'backlog-plain'), nextNow())).toMatchObject({
        ok: true,
      });
      expect(gh.writes).toEqual([
        { method: 'DELETE', path: '/issues/7/assignees', body: { assignees: ['alice'] } },
      ]);
      expect(gh.gets).toEqual([]);
    });
  });

  describe('a started label add that failed still counts toward the daily cap', () => {
    it('denies the fourth add after three failed executions', async () => {
      const gh = fakeGithub({ failWrites: ['POST /issues/7/labels'] });
      const now = nextNow();
      for (const h of [-3, -2, -1]) {
        const r = await act(
          testEnv,
          request(addLabels([TRIGGER]), CAP_AGENT),
          new Date(now.getTime() + h * 3_600_000),
        );
        expect(r).toMatchObject({ ok: false, code: 'github_error' });
      }
      const r = await act(testEnv, request(addLabels([TRIGGER]), CAP_AGENT), now);
      expect(r).toMatchObject({ ok: false, code: 'policy_denied' });
      if (!r.ok) expect(r.reason).toContain('daily cap');
      expect(gh.writes).toHaveLength(3);
    });
  });

  describe('bundles that close', () => {
    const ask = (
      actions: BrokerAction[],
      snapshot: ApprovalBundle['snapshot'],
    ): BundleApprovalAsk => ({
      request: {
        agentId: 'backlog-bundle',
        agentVersion: '0.1.0',
        runId,
        triggeredBy: { kind: 'cli', ref: 'close' },
        bundle: { actions, snapshot },
      },
      rationale: 'proposal',
    });
    const created = async (actions: BrokerAction[], kind: 'issue' | 'pull', t: Fake, now: Date) => {
      const thread =
        kind === 'issue'
          ? await readIssueThread(testEnv, 'backlog-bundle', runId, REPO, 7)
          : await readPullThread(testEnv, 'backlog-bundle', runId, REPO, 7);
      if (!thread.ok) throw new Error(thread.reason);
      const out = await createBundleApproval(testEnv, ask(actions, thread.snapshot), now);
      if (!out.ok) throw new Error(out.error);
      return out.approval.id;
    };
    const decide = (id: string, now: Date) =>
      decideApproval(testEnv, id, 'approved', 'op@example.org', now);

    it('runs a hitl issue.close bundle: comment, then the close with its reason', async () => {
      const t: Fake = { commenters: ['carol'] };
      const gh = fakeGithub(t);
      const now = nextNow();
      const id = await created([comment('Heads up.'), close('Done in #8.')], 'issue', t, now);
      expect(gh.writes).toEqual([]);
      const out = await decide(id, now);
      expect('steps' in out && out.steps?.map((s) => `${s.type}:${s.outcome}`)).toEqual([
        'issue.comment:done',
        'issue.close:done',
      ]);
      expect(gh.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
        'POST /issues/7/comments',
        'POST /issues/7/comments',
        'PATCH /issues/7',
      ]);
      expect(gh.writes[2]?.body).toEqual({ state: 'closed', state_reason: 'completed' });
    });

    it('stops at a failed pr.close after its comment, shows done/failed and spends the approval', async () => {
      const t: Fake = { failWrites: ['PATCH /pulls/7'] };
      const gh = fakeGithub(t);
      const now = nextNow();
      const id = await created(
        [comment('Heads up.'), { type: 'pr.close', repo: REPO, pull: 7, body: 'Closing.' }],
        'pull',
        t,
        now,
      );
      const out = await decide(id, now);
      expect('steps' in out && out.steps?.map((s) => `${s.type}:${s.outcome}`)).toEqual([
        'issue.comment:done',
        'pr.close:failed',
      ]);
      expect('steps' in out && out.steps?.[1]?.code).toBe('github_error');
      // pr.close posted its comment before the close failed.
      expect(gh.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
        'POST /issues/7/comments',
        'POST /issues/7/comments',
        'PATCH /pulls/7',
      ]);
      const stored = await new ApprovalStore(testEnv.AUDIT).get(id);
      expect(stored?.consumedAt).not.toBeNull();
      // The same link cannot run it again.
      expect((await decide(id, now)).result).not.toBe('ok');
      expect(gh.writes).toHaveLength(3);
    });
  });
});

describe('runtime writes carry the snapshot the agent read (ADR 0023)', () => {
  it('runs a hotl comment whose snapshot still matches, and refuses one that went stale', async () => {
    const t: Fake = { commenters: ['carol'] };
    const gh = fakeGithub(t);
    const read = await readIssueThread(testEnv, 'backlog-review', runId, REPO, 7);
    if (!read.ok) throw new Error(read.reason);
    const fresh = await act(
      testEnv,
      { ...request(comment('Thanks, looking at it.')), snapshot: read.snapshot },
      nextNow(),
    );
    expect(fresh).toMatchObject({ ok: true });
    expect(gh.writes).toHaveLength(1);
    t.commenters = ['carol', 'dave']; // someone wrote after the read
    const stale = await act(
      testEnv,
      { ...request(comment('Thanks, looking at it.')), snapshot: read.snapshot },
      nextNow(),
    );
    expect(stale).toMatchObject({
      ok: false,
      code: 'policy_denied',
      reason: 'stale: the target changed since it was read',
    });
    expect(gh.writes).toHaveLength(1);
  });

  it('reads a pull request for a pull snapshot, and refuses after a push', async () => {
    const t: Fake = { pull: true, commenters: ['carol'], head: 'a'.repeat(40) };
    const gh = fakeGithub(t);
    const read = await readPullThread(testEnv, 'backlog-review', runId, REPO, 7);
    if (!read.ok) throw new Error(read.reason);
    t.head = 'b'.repeat(40);
    const r = await act(
      testEnv,
      { ...request(comment('Thanks.')), snapshot: read.snapshot },
      nextNow(),
    );
    expect(r).toMatchObject({ ok: false, reason: 'stale: the target changed since it was read' });
    expect(gh.writes).toEqual([]);
  });

  it('refuses issue.close with a pull snapshot: closing a pull request is pr.close (slice 3 M1)', async () => {
    const t: Fake = { pull: true, commenters: ['carol'], head: 'a'.repeat(40) };
    const gh = fakeGithub(t);
    const read = await readPullThread(testEnv, 'backlog-review', runId, REPO, 7);
    if (!read.ok) throw new Error(read.reason);
    const r = await act(
      testEnv,
      {
        ...request({
          type: 'issue.close',
          repo: REPO,
          issue: 7,
          body: 'Done, thanks.',
          stateReason: 'completed',
        }),
        snapshot: read.snapshot,
      },
      nextNow(),
    );
    expect(r).toMatchObject({ ok: false, reason: 'snapshot does not match the action' });
    expect(gh.writes).toEqual([]);
  });

  it('refuses pr.close with an issue snapshot on an issue number (slice 3 M1)', async () => {
    const agent = policy.agents['backlog-plain'];
    if (!agent) throw new Error('fixture');
    const saved = agent.actions;
    agent.actions = [...saved, 'pr.close'];
    try {
      const gh = fakeGithub({ commenters: ['carol'] });
      const read = await readIssueThread(testEnv, 'backlog-plain', runId, REPO, 7);
      if (!read.ok) throw new Error(read.reason);
      const r = await act(
        testEnv,
        {
          ...request({ type: 'pr.close', repo: REPO, pull: 7, body: 'Closing.' }, 'backlog-plain'),
          snapshot: read.snapshot,
        },
        nextNow(),
      );
      expect(r).toMatchObject({ ok: false, reason: 'snapshot does not match the action' });
      expect(gh.writes).toEqual([]);
    } finally {
      agent.actions = saved;
    }
  });
});

describe('pr.ci.approve through act() (#132 v2)', () => {
  // Under the copy of the entry: no HOTL limits; backlog-review's own (open, head read, 10 a day,
  // ADR 0032) are tested below and in hotl.test.ts.
  const ci: BrokerAction = { type: 'pr.ci.approve', repo: REPO, pull: 7, headSha: SHA_A };

  it('approves CI directly for backlog-review on any Markdown, with the snapshot it read (ADR 0032)', async () => {
    const gh = fakeGithub({ pull: true, files: ['.github/skills/review.md', 'docs/a.md'] });
    const read = await readPullThread(testEnv, 'backlog-review', runId, REPO, 7);
    if (!read.ok) throw new Error(read.reason);
    const direct = { ...request(ci), snapshot: read.snapshot };
    expect(await act(testEnv, direct, nextNow())).toMatchObject({ ok: true });
    expect(gh.writes.map((w) => w.method + ' ' + w.path)).toEqual([
      'POST /actions/runs/41/approve',
    ]);
    // Without the snapshot: refused by the HOTL limits before any file is read.
    expect(await act(testEnv, request(ci), nextNow())).toMatchObject({
      ok: false,
      reason: 'hotl: a direct write needs the snapshot the agent read',
    });
  });

  it('refuses backlog-review a direct CI approval when a workflow changed', async () => {
    const gh = fakeGithub({ pull: true, files: ['README.md', '.github/workflows/ci.yml'] });
    const read = await readPullThread(testEnv, 'backlog-review', runId, REPO, 7);
    if (!read.ok) throw new Error(read.reason);
    expect(
      await act(testEnv, { ...request(ci), snapshot: read.snapshot }, nextNow()),
    ).toMatchObject({ ok: false, code: 'policy_denied', reason: 'not a Markdown-only change' });
    expect(gh.writes).toEqual([]);
  });

  it('approves the held runs of a Markdown-only pull request at that head', async () => {
    const gh = fakeGithub({ pull: true, files: ['cheatsheets/A.md', 'cheatsheets_draft/B.md'] });
    expect(await act(testEnv, request(ci, CAP_AGENT), nextNow())).toMatchObject({ ok: true });
    expect(gh.writes.map((w) => w.method + ' ' + w.path)).toEqual([
      'POST /actions/runs/41/approve',
    ]);
  });

  it('refuses a pull request that changes a workflow, and approves nothing', async () => {
    const gh = fakeGithub({ pull: true, files: ['cheatsheets/A.md', '.github/workflows/ci.yml'] });
    expect(await act(testEnv, request(ci, CAP_AGENT), nextNow())).toMatchObject({
      ok: false,
      code: 'policy_denied',
      reason: 'not a Markdown-only change',
    });
    expect(gh.writes).toEqual([]);
  });

  it('refuses removing the granted trigger label: it would cancel a review', async () => {
    const gh = fakeGithub({ pull: true });
    const remove: BrokerAction = {
      type: 'issue.label.remove',
      repo: REPO,
      issue: 7,
      labels: [TRIGGER],
    };
    expect(await act(testEnv, request(remove), nextNow())).toMatchObject({
      ok: false,
      code: 'policy_denied',
    });
    expect(gh.writes).toEqual([]);
  });
});
