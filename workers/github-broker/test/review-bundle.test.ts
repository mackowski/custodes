import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BrokerAction, BundleApprovalAsk, PullSnapshot } from '@custodes/schema';
import { checkBundle, createBundleApproval, decideApproval } from '../src/approvals.js';
import { readPullThread } from '../src/thread.js';
import type { BrokerEnv } from '../src/env.js';

// #161 item 3 (decisions on #161, operator decision 2026-12-02): cheatsheet-review's
// REQUEST_CHANGES review and WAITING_UPDATE in one approval on OWASP, review first. The bundle is
// held to the head commit and the open state only, as the review alone is.

const REPO = 'OWASP/CheatSheetSeries';
const runId = '4b1f0c8e-6a2d-4c3b-9e1f-2a7d5c9b8e10';
const SHA_A = '0123456789abcdef0123456789abcdef01234567';
const SHA_B = '89abcdef0123456789abcdef0123456789abcdef';

let day = 0;
const nextNow = () => new Date(Date.UTC(2027, 5, 1 + 3 * ++day, 10, 0, 0));

let testEnv: BrokerEnv;
beforeAll(() => {
  testEnv = {
    ...env,
    PAT_CHEATSHEET_REVIEW: { get: () => Promise.resolve('review-token') },
    PAT_READONLY: { get: () => Promise.resolve('read-token') },
  };
});
afterEach(() => vi.restoreAllMocks());

interface Pr {
  head: string;
  state: 'open' | 'closed';
  labels: string[];
  commenters: string[];
  failReview?: boolean;
}

function fakeGithub(t: Pr) {
  const writes: { method: string; path: string; body: unknown }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as Request).url);
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '');
    const body: unknown = init?.body ? JSON.parse(init.body as string) : undefined;
    if (method === 'GET') {
      const common = {
        state: t.state,
        user: { login: 'author' },
        labels: t.labels.map((name) => ({ name })),
        assignees: [],
        comments: t.commenters.length,
        updated_at: `2026-12-02T10:00:0${t.commenters.length}Z`,
      };
      if (path === '/pulls/7')
        return Promise.resolve(Response.json({ ...common, head: { sha: t.head } }));
      if (path === '/issues/7/comments')
        return Promise.resolve(
          Response.json(
            t.commenters.map((login, i) => ({
              id: i + 1,
              updated_at: common.updated_at,
              user: { login },
            })),
          ),
        );
      if (path === '/pulls/7/reviews') return Promise.resolve(Response.json([]));
      return Promise.resolve(new Response('not found', { status: 404 }));
    }
    writes.push({ method, path, body });
    if (path === '/pulls/7/reviews')
      return Promise.resolve(
        t.failReview
          ? new Response('boom', { status: 500 })
          : Response.json({ html_url: 'https://github.com/x/y/pull/7#review-1' }, { status: 200 }),
      );
    return Promise.resolve(Response.json([{ name: 'WAITING_UPDATE' }]));
  });
  return { writes };
}

const review: BrokerAction = {
  type: 'pr.review.inline',
  repo: REPO,
  pull: 7,
  commitId: SHA_A,
  event: 'REQUEST_CHANGES',
  body: 'Please fix the two must-fix items.',
  comments: [],
};
const waiting = (labels = ['WAITING_UPDATE']): BrokerAction => ({
  type: 'issue.label.add',
  repo: REPO,
  issue: 7,
  labels,
});
const ask = (actions: BrokerAction[], snapshot: PullSnapshot): BundleApprovalAsk => ({
  request: {
    agentId: 'cheatsheet-review',
    agentVersion: '0.3.0',
    runId,
    triggeredBy: { kind: 'webhook', ref: 'label:1' },
    bundle: { actions, snapshot },
  },
  rationale: 'REQUEST_CHANGES, REQUEST_CHANGES, 0 inline suggestion(s)',
});
const snapshotNow = async (): Promise<PullSnapshot> => {
  const thread = await readPullThread(testEnv, 'cheatsheet-review', runId, REPO, 7);
  if (!thread.ok) throw new Error(thread.reason);
  return thread.snapshot;
};
const steps = (out: Awaited<ReturnType<typeof decideApproval>>) =>
  'steps' in out ? out.steps?.map((s) => `${s.type}:${s.outcome}`) : undefined;

describe('cheatsheet-review: review then WAITING_UPDATE in one approval (#161 item 3)', () => {
  const fresh = (): Pr => ({
    head: SHA_A,
    state: 'open',
    labels: ['custodes_cheatsheet_review'],
    commenters: ['carol'],
  });

  it('posts the review, then adds the label, even after the trigger label was removed and a comment came in', async () => {
    const t = fresh();
    const gh = fakeGithub(t);
    const now = nextNow();
    const created = await createBundleApproval(
      testEnv,
      ask([review, waiting()], await snapshotNow()),
      now,
    );
    if (!created.ok) throw new Error(created.error);
    // What happens on OWASP between the request and the click: the agent removes its trigger
    // label, and people keep commenting.
    t.labels = [];
    t.commenters = ['carol', 'dave'];
    const out = await decideApproval(
      testEnv,
      created.approval.id,
      'approved',
      'op@example.org',
      now,
    );
    expect(steps(out)).toEqual(['pr.review.inline:done', 'issue.label.add:done']);
    expect(gh.writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      'POST /pulls/7/reviews',
      'POST /issues/7/labels',
    ]);
    expect(gh.writes[1]?.body).toEqual({ labels: ['WAITING_UPDATE'] });
  });

  it.each([
    ['a commit was pushed', (t: Pr) => (t.head = SHA_B)],
    ['the pull request was closed', (t: Pr) => (t.state = 'closed')],
  ])('runs nothing when %s', async (_why, change) => {
    const t = fresh();
    const gh = fakeGithub(t);
    const now = nextNow();
    const created = await createBundleApproval(
      testEnv,
      ask([review, waiting()], await snapshotNow()),
      now,
    );
    if (!created.ok) throw new Error(created.error);
    change(t);
    const out = await decideApproval(
      testEnv,
      created.approval.id,
      'approved',
      'op@example.org',
      now,
    );
    expect(out).toMatchObject({
      executed: {
        ok: false,
        code: 'approval_invalid',
        reason: 'stale: the target changed since the proposal',
      },
    });
    expect(gh.writes).toEqual([]);
  });

  it('adds no label when the review fails', async () => {
    const t = { ...fresh(), failReview: true };
    const gh = fakeGithub(t);
    const now = nextNow();
    const created = await createBundleApproval(
      testEnv,
      ask([review, waiting()], await snapshotNow()),
      now,
    );
    if (!created.ok) throw new Error(created.error);
    const out = await decideApproval(
      testEnv,
      created.approval.id,
      'approved',
      'op@example.org',
      now,
    );
    expect(steps(out)).toEqual(['pr.review.inline:failed', 'issue.label.add:not_run']);
    expect(gh.writes.map((w) => w.path)).toEqual(['/pulls/7/reviews']);
  });

  it('refuses its own trigger label or any other label in the bundle', async () => {
    fakeGithub(fresh());
    const snap = await snapshotNow();
    for (const labels of [['custodes_cheatsheet_review'], ['ACK_OBTAINED']]) {
      const res = await createBundleApproval(
        testEnv,
        ask([review, waiting(labels)], snap),
        nextNow(),
      );
      expect(res).toMatchObject({ ok: false, status: 403 });
      // The policy's refusal, not "needs no approval" (eleventh security review of #184).
      expect((res as { error?: string }).error).toMatch(/may not be added|not allowed/);
    }
  });

  it('a review followed by anything but label adds still needs the whole snapshot', async () => {
    const t = fresh();
    fakeGithub(t);
    const snap = await snapshotNow();
    t.labels = [];
    const comment: BrokerAction = { type: 'issue.comment', repo: REPO, issue: 7, body: 'Thanks.' };
    expect(
      await checkBundle(testEnv, 'cheatsheet-review', runId, {
        actions: [review, comment],
        snapshot: snap,
      }),
    ).toEqual({ ok: false, reason: 'stale: the target changed since the proposal' });
    expect(
      await checkBundle(testEnv, 'cheatsheet-review', runId, {
        actions: [review, waiting()],
        snapshot: snap,
      }),
    ).toEqual({ ok: true });
    // Another agent with the same shape gets the whole-snapshot check.
    expect(
      await checkBundle(testEnv, 'backlog-review', runId, {
        actions: [review, waiting()],
        snapshot: snap,
      }),
    ).toEqual({ ok: false, reason: 'stale: the target changed since the proposal' });
  });

  it('a bundle that does not start with the review still needs the whole snapshot', async () => {
    const t = fresh();
    fakeGithub(t);
    const snap = await snapshotNow();
    t.labels = [];
    expect(await createBundleApproval(testEnv, ask([waiting()], snap), nextNow())).toEqual({
      ok: false,
      status: 403,
      error: 'stale: the target changed since the proposal',
    });
  });
});
