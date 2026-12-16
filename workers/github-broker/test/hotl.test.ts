import { env } from 'cloudflare:workers';
import type { BrokerAction, BrokerRequest } from '@custodes/schema';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { KillSwitch } from '@custodes/core';
import { act } from '../src/act.js';
import { createBundleApproval, decideApproval } from '../src/approvals.js';
import { LLM_DISCLOSURE_SUMMARY } from '@custodes/github';
import type { BrokerEnv } from '../src/env.js';
import {
  CI_APPROVALS_PER_DAY,
  FULL_REVIEW_LABEL,
  HOTL_WRITES_PER_DAY,
  hotlProblem,
  PING_MAX_CHARS,
} from '../src/hotl.js';
import { policy } from '../src/policy.js';
import { BrokerAdmin } from '../src/index.js';
import { ApprovalStore, AuditStore } from '../src/store.js';
import { asOperator } from './access.js';
import { readIssueThread, readPullThread } from '../src/thread.js';

// backlog-review's HOTL class limits in the broker (ADR 0021; operator decision on #188,
// 2026-12-09, option B), on the real policy entry: direct writes on the sandbox.

const REPO = 'mackowski/custodes-sandbox';
const runId = '3f1c2b9e-7a4d-4c1e-9b2a-5d6e7f8a9b0c';
/** The model the runtime names for the `llm` disclosure (ADR 0033). */
const MODEL = 'openai/gpt-6.2-sol';
const DAY = 86_400_000;

/** Each test gets its own 30-day window, later than the last: no audit row counts in another. */
let window = 0;
const nextNow = () => new Date(Date.UTC(2028, 0, 1) + 30 * DAY * ++window);

interface Item {
  labels?: string[];
  assignees?: string[];
  updatedAt: string;
  state?: 'open' | 'closed';
  /** Served as a pull request (`/pulls/N` with a head, no reviews). */
  pull?: boolean;
  /** The pull request's head commit; `a` × 40 when unset. */
  head?: string;
  /** The issue's timeline events (the HELP_WANTED add rules, ADR 0033). */
  timeline?: unknown[];
}

let testEnv: BrokerEnv;
let savedMaintainers: typeof policy.maintainers;
beforeAll(() => {
  testEnv = {
    ...env,
    PAT_BACKLOG_REVIEW: { get: () => Promise.resolve('backlog-token') },
    PAT_READONLY: { get: () => Promise.resolve('read-token') },
  };
  savedMaintainers = { ...policy.maintainers };
});
afterAll(() => {
  policy.maintainers = savedMaintainers;
});
afterEach(() => {
  vi.restoreAllMocks();
  policy.maintainers = { ...savedMaintainers };
});

/** A fake GitHub serving these issues (no comments); records writes. */
function fakeGithub(items: Record<number, Item>) {
  const writes: string[] = [];
  /** The text of every write that posts one (comments, reviews). */
  const bodies: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as Request).url);
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '');
    const m = /^\/(issues|pulls)\/(\d+)(\/comments|\/reviews|\/labels|\/timeline)?$/.exec(path);
    const item = m ? items[Number(m[2])] : undefined;
    if (method === 'GET') {
      if (!m || !item || (m[1] === 'pulls' && !item.pull))
        return Promise.resolve(new Response('not found', { status: 404 }));
      if (m[3] === '/timeline') return Promise.resolve(Response.json(item.timeline ?? []));
      if (m[3]) return Promise.resolve(Response.json([]));
      return Promise.resolve(
        Response.json({
          state: item.state ?? 'open',
          user: { login: 'author' },
          labels: (item.labels ?? []).map((name) => ({ name })),
          assignees: (item.assignees ?? []).map((login) => ({ login })),
          comments: 0,
          updated_at: item.updatedAt,
          ...(item.pull && m[1] === 'issues' ? { pull_request: {} } : {}),
          ...(item.pull && m[1] === 'pulls'
            ? {
                head: {
                  sha: item.head ?? 'a'.repeat(40),
                  ref: 'fix',
                  repo: { full_name: 'alice/fork' },
                },
                base: { ref: 'main', repo: { default_branch: 'main' } },
              }
            : {}),
        }),
      );
    }
    writes.push(`${method} ${path}`);
    const sent =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as { body?: unknown }) : {};
    if (typeof sent.body === 'string') bodies.push(sent.body);
    if (m?.[3] === '/comments')
      return Promise.resolve(
        Response.json({ html_url: 'https://github.com/x/y/issues/1#c1' }, { status: 201 }),
      );
    return Promise.resolve(Response.json([]));
  });
  return { writes, bodies };
}

const quiet = (now: Date, days = 6) => new Date(now.getTime() - days * DAY).toISOString();

async function request(action: BrokerAction, issue: number, pull = false): Promise<BrokerRequest> {
  const thread = await (pull ? readPullThread : readIssueThread)(
    testEnv,
    'backlog-review',
    runId,
    REPO,
    issue,
  );
  if (!thread.ok) throw new Error(thread.reason);
  return {
    agentId: 'backlog-review',
    agentVersion: '0.1.0',
    runId,
    triggeredBy: { kind: 'cli', ref: 'hotl' },
    action,
    model: MODEL,
    snapshot: thread.snapshot,
  };
}
const ping = (issue: number, body = 'Any update on this?'): BrokerAction => ({
  type: 'issue.comment',
  repo: REPO,
  issue,
  body,
});
const removeLabels = (issue: number, labels: string[]): BrokerAction => ({
  type: 'issue.label.remove',
  repo: REPO,
  issue,
  labels,
});
const refused = (reason: string) => ({ ok: false, code: 'policy_denied', reason });

describe('status ping limits in the broker', () => {
  it('posts a short ping on an item quiet for 5 days', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 1: { updatedAt: quiet(now) } });
    expect(await act(testEnv, await request(ping(1), 1), now)).toMatchObject({ ok: true });
    expect(writes).toEqual(['POST /issues/1/comments']);
  });

  it('refuses a ping over the length limit, writing nothing', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 1: { updatedAt: quiet(now) } });
    const r = await act(testEnv, await request(ping(1, 'x'.repeat(PING_MAX_CHARS + 1)), 1), now);
    expect(r).toMatchObject(refused(`hotl: status ping over ${PING_MAX_CHARS} characters`));
    expect(writes).toEqual([]);
  });

  it('refuses a ping that mentions a listed maintainer, in any letter case', async () => {
    const now = nextNow();
    policy.maintainers = { ...policy.maintainers, [REPO]: ['maint'] };
    fakeGithub({ 1: { updatedAt: quiet(now) } });
    expect(await act(testEnv, await request(ping(1, 'cc @Maint'), 1), now)).toMatchObject(
      refused('hotl: status ping mentions a maintainer'),
    );
  });

  it('refuses a ping that references an issue or PR', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 1: { updatedAt: quiet(now) } });
    for (const body of ['Any news? See #2', `Any news? Same as ${REPO}#2`])
      expect(await act(testEnv, await request(ping(1, body), 1), now)).toMatchObject(
        refused('hotl: status ping references another item'),
      );
    expect(writes).toEqual([]);
  });

  it('refuses a ping with link syntax', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 1: { updatedAt: quiet(now) } });
    expect(
      await act(testEnv, await request(ping(1, 'Any news? [update](//evil.example/x)'), 1), now),
    ).toMatchObject(refused('hotl: status ping contains link syntax'));
    expect(writes).toEqual([]);
  });

  it('refuses a direct write on a pull request (issues only, security review of #207)', async () => {
    const now = nextNow();
    const req: BrokerRequest = {
      agentId: 'backlog-review',
      agentVersion: '0.1.0',
      runId,
      triggeredBy: { kind: 'cli', ref: 'hotl' },
      action: ping(1),
      snapshot: {
        state: 'open',
        labels: [],
        assignees: [],
        comments: 0,
        updatedAt: quiet(now),
        commentsDigest: '0'.repeat(64),
        headSha: 'a'.repeat(40),
        reviewsDigest: '0'.repeat(64),
      },
    };
    expect(await hotlProblem(testEnv, req, now)).toBe('hotl: direct writes go on issues only');
    // HELP_WANTED removal too (security review of #207, pass 4).
    const removal = { ...req, action: removeLabels(1, ['HELP_WANTED']) };
    expect(await hotlProblem(testEnv, removal, now)).toBe('hotl: direct writes go on issues only');
  });

  it('refuses a ping on a closed item', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 1: { updatedAt: quiet(now), state: 'closed' } });
    expect(await act(testEnv, await request(ping(1), 1), now)).toMatchObject(
      refused('hotl: target not open'),
    );
    expect(writes).toEqual([]);
  });

  it('refuses a ping on an item active in the last 5 days', async () => {
    const now = nextNow();
    fakeGithub({ 1: { updatedAt: quiet(now, 4) } });
    expect(await act(testEnv, await request(ping(1), 1), now)).toMatchObject(
      refused('hotl: target not quiet for 5 days'),
    );
  });

  it('refuses a second ping on the same item within 5 days, not on another item', async () => {
    const now = nextNow();
    const later = new Date(now.getTime() + 2 * 3_600_000);
    fakeGithub({ 1: { updatedAt: quiet(now) }, 2: { updatedAt: quiet(now) } });
    expect(await act(testEnv, await request(ping(1), 1), now)).toMatchObject({ ok: true });
    expect(await act(testEnv, await request(ping(1), 1), later)).toMatchObject(
      refused('hotl: status ping cooldown (5 days per item)'),
    );
    expect(await act(testEnv, await request(ping(2), 2), later)).toMatchObject({ ok: true });
  });
});

describe('HELP_WANTED removal limits in the broker', () => {
  const assigned = (now: Date): Item => ({
    labels: ['HELP_WANTED', 'docker'],
    assignees: ['volunteer'],
    updatedAt: quiet(now, 0),
  });

  it('removes HELP_WANTED from an assigned item that carries it', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 3: assigned(now) });
    expect(
      await act(testEnv, await request(removeLabels(3, ['HELP_WANTED']), 3), now),
    ).toMatchObject({ ok: true });
    expect(writes).toHaveLength(1);
  });

  it('refuses any other label, or HELP_WANTED with another', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 3: assigned(now) });
    for (const labels of [['docker'], ['HELP_WANTED', 'docker']])
      expect(await act(testEnv, await request(removeLabels(3, labels), 3), now)).toMatchObject(
        refused('hotl: only HELP_WANTED, alone, may be removed'),
      );
    expect(writes).toEqual([]);
  });

  it('refuses on an unassigned item, and on one without the label', async () => {
    const now = nextNow();
    fakeGithub({
      3: { labels: ['HELP_WANTED'], updatedAt: quiet(now, 0) },
      4: { assignees: ['volunteer'], updatedAt: quiet(now, 0) },
    });
    expect(
      await act(testEnv, await request(removeLabels(3, ['HELP_WANTED']), 3), now),
    ).toMatchObject(refused('hotl: target not assigned'));
    expect(
      await act(testEnv, await request(removeLabels(4, ['HELP_WANTED']), 4), now),
    ).toMatchObject(refused('hotl: target does not carry HELP_WANTED'));
  });

  it('refuses a second removal on the same item within 90 days', async () => {
    const now = nextNow();
    // Its own number: the 90-day cooldown outlives the per-test window.
    fakeGithub({ 5: assigned(now) });
    const later = new Date(now.getTime() + 20 * DAY);
    expect(
      await act(testEnv, await request(removeLabels(5, ['HELP_WANTED']), 5), now),
    ).toMatchObject({ ok: true });
    expect(
      await act(testEnv, await request(removeLabels(5, ['HELP_WANTED']), 5), later),
    ).toMatchObject(refused('hotl: HELP_WANTED removal cooldown (90 days per item)'));
  });
});

const addLabels = (issue: number, labels: string[]): BrokerAction => ({
  type: 'issue.label.add',
  repo: REPO,
  issue,
  labels,
});

describe('full-review label limits in the broker (ADR 0030)', () => {
  it('adds the full-review label to an open pull request without it', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 40: { updatedAt: quiet(now, 0), pull: true } });
    expect(
      await act(testEnv, await request(addLabels(40, [FULL_REVIEW_LABEL]), 40, true), now),
    ).toMatchObject({ ok: true });
    expect(writes).toEqual(['POST /issues/40/labels']);
  });

  it('refuses any other label, the label with another, and the label on an issue', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({
      41: { updatedAt: quiet(now), pull: true },
      42: { updatedAt: quiet(now) },
    });
    const only = refused(`hotl: only ${FULL_REVIEW_LABEL} or HELP_WANTED, alone, may be added`);
    expect(
      await act(testEnv, await request(addLabels(41, ['WAITING_UPDATE']), 41, true), now),
    ).toMatchObject(only);
    expect(
      await act(
        testEnv,
        await request(addLabels(41, [FULL_REVIEW_LABEL, 'WAITING_UPDATE']), 41, true),
        now,
      ),
    ).toMatchObject(only);
    expect(
      await act(testEnv, await request(addLabels(42, ['WAITING_UPDATE']), 42), now),
    ).toMatchObject(only);
    expect(
      await act(testEnv, await request(addLabels(42, [FULL_REVIEW_LABEL]), 42), now),
    ).toMatchObject(refused('hotl: the full-review label goes on pull requests only'));
    expect(writes).toEqual([]);
  });

  it('refuses on a closed pull request and on one that carries the label', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({
      43: { updatedAt: quiet(now), pull: true, state: 'closed' },
      44: { updatedAt: quiet(now), pull: true, labels: [FULL_REVIEW_LABEL] },
    });
    expect(
      await act(testEnv, await request(addLabels(43, [FULL_REVIEW_LABEL]), 43, true), now),
    ).toMatchObject(refused('hotl: target not open'));
    expect(
      await act(testEnv, await request(addLabels(44, [FULL_REVIEW_LABEL]), 44, true), now),
    ).toMatchObject(refused(`hotl: target already carries ${FULL_REVIEW_LABEL}`));
    expect(writes).toEqual([]);
  });

  it('refuses a second add on the same pull request within 7 days, not on another', async () => {
    const now = nextNow();
    fakeGithub({
      45: { updatedAt: quiet(now), pull: true },
      46: { updatedAt: quiet(now), pull: true },
    });
    const at = (h: number) => new Date(now.getTime() + h * 3_600_000);
    expect(
      await act(testEnv, await request(addLabels(45, [FULL_REVIEW_LABEL]), 45, true), at(0)),
    ).toMatchObject({ ok: true });
    // The label is gone again (cheatsheet-review finished), and a new head came: still refused.
    expect(
      await act(testEnv, await request(addLabels(45, [FULL_REVIEW_LABEL]), 45, true), at(2)),
    ).toMatchObject(refused('hotl: full-review label cooldown (7 days per pull request)'));
    expect(
      await act(testEnv, await request(addLabels(46, [FULL_REVIEW_LABEL]), 46, true), at(3)),
    ).toMatchObject({ ok: true });
    expect(
      await act(
        testEnv,
        await request(addLabels(45, [FULL_REVIEW_LABEL]), 45, true),
        at(7 * 24 + 1),
      ),
    ).toMatchObject({ ok: true });
  });
});

describe('daily cap in the broker', () => {
  it(`allows ${HOTL_WRITES_PER_DAY} direct writes a rolling day per repository, then refuses`, async () => {
    const now = nextNow();
    const items: Record<number, Item> = {};
    for (let i = 10; i < 10 + HOTL_WRITES_PER_DAY + 2; i++) items[i] = { updatedAt: quiet(now) };
    fakeGithub(items);
    // One an hour, under the policy's hourly limit.
    const at = (h: number) => new Date(now.getTime() + h * 3_600_000);
    for (let i = 0; i < HOTL_WRITES_PER_DAY; i++)
      expect(await act(testEnv, await request(ping(10 + i), 10 + i), at(i))).toMatchObject({
        ok: true,
      });
    const next = 10 + HOTL_WRITES_PER_DAY;
    expect(
      await act(testEnv, await request(ping(next), next), at(HOTL_WRITES_PER_DAY)),
    ).toMatchObject(refused(`hotl: daily cap of ${HOTL_WRITES_PER_DAY} on ${REPO} reached`));
    // 25 hours after the first write, the oldest left the window.
    expect(await act(testEnv, await request(ping(next), next), at(25))).toMatchObject({ ok: true });
  });

  it('caps full-review label adds at 3 a day and counts them in the shared 5 (ADR 0030)', async () => {
    const now = nextNow();
    const items: Record<number, Item> = {};
    for (let i = 60; i < 63; i++) items[i] = { updatedAt: quiet(now), pull: true };
    items[66] = { updatedAt: quiet(now), pull: true };
    for (let i = 63; i < 66; i++) items[i] = { updatedAt: quiet(now) };
    fakeGithub(items);
    const at = (h: number) => new Date(now.getTime() + h * 3_600_000);
    const add = (n: number): BrokerAction => ({
      type: 'issue.label.add',
      repo: REPO,
      issue: n,
      labels: [FULL_REVIEW_LABEL],
    });
    for (let i = 0; i < 3; i++)
      expect(await act(testEnv, await request(add(60 + i), 60 + i, true), at(i))).toMatchObject({
        ok: true,
      });
    // A fourth add on a fourth PR: the trigger cap of 3 a day (ADR 0024) holds the real agent too.
    expect(await act(testEnv, await request(add(66), 66, true), at(3))).toMatchObject(
      refused(`daily cap of 3 for label ${FULL_REVIEW_LABEL} on ${REPO} reached`),
    );
    for (let i = 0; i < 2; i++)
      expect(await act(testEnv, await request(ping(63 + i), 63 + i), at(3 + i))).toMatchObject({
        ok: true,
      });
    expect(await act(testEnv, await request(ping(65), 65), at(5))).toMatchObject(
      refused(`hotl: daily cap of ${HOTL_WRITES_PER_DAY} on ${REPO} reached`),
    );
  });

  it('refuses a direct write without the snapshot the agent read', async () => {
    const now = nextNow();
    fakeGithub({ 1: { updatedAt: quiet(now) } });
    const req = await request(ping(1), 1);
    const { snapshot: _, ...bare } = req;
    expect(await act(testEnv, bare, now)).toMatchObject(
      refused('hotl: a direct write needs the snapshot the agent read'),
    );
  });
});

describe('approvals for backlog-review (ADR 0033)', () => {
  /** Asks for one bundle approval of these actions on item `n`, at the snapshot the broker reads. */
  async function approved(actions: BrokerAction[], n: number, now: Date, pull = false) {
    const req = await request(actions[0]!, n, pull);
    const { action: _a, snapshot, approvalId: _i, ...base } = req;
    const asked = await createBundleApproval(
      testEnv,
      { request: { ...base, bundle: { actions, snapshot: snapshot! } }, rationale: 'r' },
      now,
    );
    if (!asked.ok) throw new Error(asked.error);
    return asked.approval.id;
  }

  it('bundles an action the agent narrowed out of HOTL, and runs it past the class limits once approved', async () => {
    const now = nextNow();
    // Active yesterday and over the ping length: the class limits would refuse it as a direct write.
    const { writes } = fakeGithub({ 20: { updatedAt: quiet(now, 1) } });
    const long = ping(20, 'x'.repeat(PING_MAX_CHARS + 50));
    expect(await act(testEnv, await request(long, 20), now)).toMatchObject(
      refused(`hotl: status ping over ${PING_MAX_CHARS} characters`),
    );
    const id = await approved([long], 20, now);
    const out = await decideApproval(testEnv, id, 'approved', 'op@example.org', now);
    expect(out).toMatchObject({ result: 'ok', decision: 'approved', executed: { ok: true } });
    expect(writes).toEqual(['POST /issues/20/comments']);
  });

  it('still applies the comment rules and the people rule to an approved action', async () => {
    const now = nextNow();
    fakeGithub({ 21: { updatedAt: quiet(now) } });
    const req = await request(ping(21, 'See [this](https://evil.example)'), 21);
    const { action, snapshot, approvalId: _i, ...base } = req;
    expect(
      await createBundleApproval(
        testEnv,
        {
          request: { ...base, bundle: { actions: [action], snapshot: snapshot! } },
          rationale: 'r',
        },
        now,
      ),
    ).toMatchObject({ ok: false, status: 403 });
    const stranger = await request(ping(21, 'cc @stranger'), 21);
    const { action: a2, snapshot: s2, approvalId: _j, ...b2 } = stranger;
    expect(
      await createBundleApproval(
        testEnv,
        { request: { ...b2, bundle: { actions: [a2], snapshot: s2! } }, rationale: 'r' },
        now,
      ),
    ).toMatchObject({ ok: false, status: 403 });
  });

  it('does not skip the class limits for a request that only names an approval', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 22: { updatedAt: quiet(now, 1) } });
    const id = await approved([ping(22)], 22, now);
    // Pending, not approved: the approval is checked in full before anything else.
    const req = { ...(await request(ping(22), 22)), approvalId: id };
    expect(await act(testEnv, req, now)).toMatchObject({
      ok: false,
      code: 'approval_invalid',
      reason: 'approval status is pending',
    });
    // An unknown id does not either.
    expect(
      await act(testEnv, { ...req, approvalId: '00000000-0000-4000-8000-000000000000' }, now),
    ).toMatchObject({ ok: false, code: 'approval_invalid', reason: 'approval not found' });
    expect(writes).toEqual([]);
  });

  it('counts only direct writes in the HOTL daily cap', async () => {
    const now = nextNow();
    const items: Record<number, Item> = {};
    for (let i = 30; i < 30 + HOTL_WRITES_PER_DAY + 2; i++) items[i] = { updatedAt: quiet(now) };
    fakeGithub(items);
    const at = (h: number) => new Date(now.getTime() + h * 3_600_000);
    // Two approved comments first.
    for (const n of [30, 31]) {
      const id = await approved([ping(n, 'Thanks, approved by hand.')], n, at(0));
      expect(await decideApproval(testEnv, id, 'approved', 'op', at(0))).toMatchObject({
        executed: { ok: true },
      });
    }
    // The 5 direct writes a day are all still there.
    for (let i = 0; i < HOTL_WRITES_PER_DAY; i++)
      expect(await act(testEnv, await request(ping(32 + i), 32 + i), at(1 + i))).toMatchObject({
        ok: true,
      });
  });

  it('decides nothing while backlog-review is halted', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 23: { updatedAt: quiet(now) } });
    const id = await approved([ping(23)], 23, now);
    const ks = new KillSwitch(env.KILL_SWITCH);
    await ks.halt('backlog-review', 'test', 'test');
    try {
      expect(await decideApproval(testEnv, id, 'approved', 'op', now)).toEqual({
        result: 'halted',
      });
    } finally {
      await ks.resume('backlog-review');
    }
    expect(writes).toEqual([]);
    expect(await decideApproval(testEnv, id, 'approved', 'op', now)).toMatchObject({
      executed: { ok: true },
    });
  });

  describe('a wrong verdict through the link (ADR 0033)', () => {
    /** A pending bundle approval of a ping on item `n` and its link token. */
    async function linked(n: number, now: Date) {
      fakeGithub({ [n]: { updatedAt: quiet(now) } });
      const req = await request(ping(n), n);
      const { action, snapshot, approvalId: _i, ...base } = req;
      const asked = await createBundleApproval(
        testEnv,
        {
          request: { ...base, bundle: { actions: [action], snapshot: snapshot! } },
          rationale: 'r',
        },
        now,
      );
      if (!asked.ok) throw new Error(asked.error);
      return asked;
    }
    const decide = async (token: string, body: unknown, headers?: Record<string, string>) =>
      new BrokerAdmin({} as ExecutionContext, testEnv).fetch(
        new Request(`https://broker.internal/v1/approvals/token/${token}/decide`, {
          method: 'POST',
          headers: headers ?? (await asOperator()),
          body: JSON.stringify(body),
        }),
      );
    const feedback = { operatorState: 'waiting_author', note: 'The author answered on Friday.' };

    it('rejects and stores the operator state and note on the approval record', async () => {
      const now = nextNow();
      const asked = await linked(25, now);
      const res = await decide(asked.token, { decision: 'rejected', feedback });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ result: 'ok', decision: 'rejected' });
      const stored = await new ApprovalStore(env.AUDIT).get(asked.approval.id);
      expect(stored).toMatchObject({ status: 'rejected', feedback });
      expect(stored?.feedback?.at).toMatch(/^\d{4}-/);
    });

    it('refuses a wrong verdict that approves, a bad state, a long note and a service token', async () => {
      const now = nextNow();
      const asked = await linked(26, now);
      expect((await decide(asked.token, { decision: 'approved', feedback })).status).toBe(400);
      expect(
        (
          await decide(asked.token, {
            decision: 'rejected',
            feedback: { ...feedback, operatorState: 'merged' },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await decide(asked.token, {
            decision: 'rejected',
            feedback: { ...feedback, note: 'x'.repeat(301) },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await decide(
            asked.token,
            { decision: 'rejected', feedback },
            await asOperator({ service: 'ci.access' }),
          )
        ).status,
      ).toBe(403);
      expect(await new ApprovalStore(env.AUDIT).get(asked.approval.id)).toMatchObject({
        status: 'pending',
      });
    });

    it('ignores feedback sent to the reject-by-id route', async () => {
      const now = nextNow();
      const asked = await linked(27, now);
      const res = await new BrokerAdmin({} as ExecutionContext, testEnv).fetch(
        new Request(`https://broker.internal/v1/approvals/${asked.approval.id}/decide`, {
          method: 'POST',
          headers: await asOperator(),
          body: JSON.stringify({ decision: 'rejected', feedback }),
        }),
      );
      expect(res.status).toBe(200);
      const stored = await new ApprovalStore(env.AUDIT).get(asked.approval.id);
      expect(stored?.status).toBe('rejected');
      expect(stored?.feedback).toBeUndefined();
    });
  });

  it('refuses a direct write of an action type the class limits do not handle', async () => {
    const now = nextNow();
    fakeGithub({ 24: { updatedAt: quiet(now) } });
    const req = await request(ping(24), 24);
    const close: BrokerAction = {
      type: 'issue.close',
      repo: REPO,
      issue: 24,
      body: 'Done.',
      stateReason: 'completed',
    };
    expect(await hotlProblem(testEnv, { ...req, action: close }, now)).toBe(
      'hotl: issue.close needs an approval',
    );
  });

  it('lets a CI approval through only on an open pull request at the head read, 10 a day (ADR 0033)', async () => {
    const now = nextNow();
    fakeGithub({
      51: { updatedAt: quiet(now), pull: true },
      52: { updatedAt: quiet(now), pull: true, state: 'closed' },
      53: { updatedAt: quiet(now) },
    });
    const ci = (pull: number, headSha = 'a'.repeat(40)): BrokerAction => ({
      type: 'pr.ci.approve',
      repo: REPO,
      pull,
      headSha,
    });
    const open = await request(ci(51), 51, true);
    expect(await hotlProblem(testEnv, open, now)).toBeNull();
    expect(await hotlProblem(testEnv, { ...open, action: ci(51, 'b'.repeat(40)) }, now)).toBe(
      'hotl: CI approval is not for the head read',
    );
    expect(await hotlProblem(testEnv, await request(ci(52), 52, true), now)).toBe(
      'hotl: target not open',
    );
    expect(await hotlProblem(testEnv, await request(ci(53), 53), now)).toBe(
      'hotl: CI approval goes on pull requests only',
    );
    const { snapshot: _s, ...bare } = open;
    expect(await hotlProblem(testEnv, bare, now)).toBe(
      'hotl: a direct write needs the snapshot the agent read',
    );
    // The cap counts direct CI approvals only, apart from the 5 HOTL writes.
    const count = vi
      .spyOn(AuditStore.prototype, 'countActionsSince')
      .mockResolvedValue(CI_APPROVALS_PER_DAY);
    expect(await hotlProblem(testEnv, open, now)).toBe(
      `hotl: daily CI approval cap of ${CI_APPROVALS_PER_DAY} on ${REPO} reached`,
    );
    expect(count).toHaveBeenCalledWith(
      'backlog-review',
      REPO,
      ['pr.ci.approve'],
      expect.any(String),
      undefined,
      { directOnly: true },
    );
  });

  it('adds HELP_WANTED directly to an open, unassigned, unlinked issue only (ADR 0033)', async () => {
    const now = nextNow();
    policy.maintainers = { ...policy.maintainers, [REPO]: ['mackowski'] };
    const unlabeled = (login: string) => ({
      event: 'unlabeled',
      label: { name: 'HELP_WANTED' },
      actor: { login },
    });
    const { writes } = fakeGithub({
      61: { updatedAt: quiet(now, 1) },
      62: { updatedAt: quiet(now), assignees: ['volunteer'] },
      63: { updatedAt: quiet(now), labels: ['HELP_WANTED'] },
      64: { updatedAt: quiet(now), timeline: [unlabeled('mackowski')] },
      65: {
        updatedAt: quiet(now),
        timeline: [
          {
            event: 'cross-referenced',
            source: { issue: { number: 9, state: 'open', pull_request: {} } },
          },
        ],
      },
      66: { updatedAt: quiet(now), timeline: [unlabeled('drive-by')] },
      67: { updatedAt: quiet(now), pull: true },
    });
    const add = (issue: number) => addLabels(issue, ['HELP_WANTED']);
    expect(await act(testEnv, await request(add(61), 61), now)).toMatchObject({ ok: true });
    expect(writes).toEqual(['POST /issues/61/labels']);
    writes.length = 0;
    expect(await act(testEnv, await request(add(62), 62), now)).toMatchObject(
      refused('hotl: target is assigned'),
    );
    expect(await act(testEnv, await request(add(63), 63), now)).toMatchObject(
      refused('hotl: target already carries HELP_WANTED'),
    );
    expect(await act(testEnv, await request(add(64), 64), now)).toMatchObject(
      refused('hotl: a maintainer removed HELP_WANTED'),
    );
    expect(await act(testEnv, await request(add(65), 65), now)).toMatchObject(
      refused('hotl: an open pull request links the issue'),
    );
    expect(await act(testEnv, await request(add(67), 67, true), now)).toMatchObject(
      refused('hotl: HELP_WANTED goes on issues only'),
    );
    // A removal by someone who is not a maintainer does not block the add.
    expect(await act(testEnv, await request(add(66), 66), now)).toMatchObject({ ok: true });
    // One add per item per 90 days.
    expect(await act(testEnv, await request(add(61), 61), now)).toMatchObject(
      refused('hotl: HELP_WANTED add cooldown (90 days per item)'),
    );
    expect(writes).toEqual(['POST /issues/66/labels']);
  });
});

describe('label cooldowns count the class label only', () => {
  /** Runs `action` on item `n` behind an approval the operator approves. */
  async function approved(action: BrokerAction, n: number, now: Date) {
    const req = await request(action, n);
    const { action: _a, snapshot, approvalId: _i, ...base } = req;
    const asked = await createBundleApproval(
      testEnv,
      { request: { ...base, bundle: { actions: [action], snapshot: snapshot! } }, rationale: 'r' },
      now,
    );
    if (!asked.ok) throw new Error(asked.error);
    const out = await decideApproval(testEnv, asked.approval.id, 'approved', 'op', now);
    if (out.result !== 'ok' || out.decision !== 'approved' || !out.executed.ok)
      throw new Error('not executed');
  }

  it('lets HELP_WANTED be added after an approved add of another label, not after one of HELP_WANTED', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({
      68: { updatedAt: quiet(now) },
      69: { updatedAt: quiet(now) },
    });
    await approved(addLabels(68, ['UPDATE_CS']), 68, now);
    await approved(addLabels(69, ['HELP_WANTED']), 69, now);
    writes.length = 0;
    const add = (issue: number) => addLabels(issue, ['HELP_WANTED']);
    expect(await act(testEnv, await request(add(68), 68), now)).toMatchObject({ ok: true });
    expect(await act(testEnv, await request(add(69), 69), now)).toMatchObject(
      refused('hotl: HELP_WANTED add cooldown (90 days per item)'),
    );
    expect(writes).toEqual(['POST /issues/68/labels']);
  });
});

describe('pr.review.approve (ADR 0033)', () => {
  const HEAD = 'a'.repeat(40);
  const approve = (pull: number, body = 'Looks good, thanks.', commitId = HEAD): BrokerAction => ({
    type: 'pr.review.approve',
    repo: REPO,
    pull,
    commitId,
    body,
  });
  /** Asks for a bundle approval of `actions` on pull request `n` at the broker's snapshot. */
  async function ask(actions: BrokerAction[], n: number, now: Date) {
    const req = await request(actions[0]!, n, true);
    const { action: _a, snapshot, approvalId: _i, ...base } = req;
    return createBundleApproval(
      testEnv,
      { request: { ...base, bundle: { actions, snapshot: snapshot! } }, rationale: 'r' },
      now,
    );
  }

  it('posts an APPROVE review at the head once the operator approves the bundle', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 50: { updatedAt: quiet(now), pull: true } });
    const asked = await ask([approve(50)], 50, now);
    if (!asked.ok) throw new Error(asked.error);
    expect(await decideApproval(testEnv, asked.approval.id, 'approved', 'op', now)).toMatchObject({
      executed: { ok: true },
    });
    expect(writes).toEqual(['POST /pulls/50/reviews']);
  });

  it('is never a direct write: it needs an approval', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 51: { updatedAt: quiet(now), pull: true } });
    expect(await act(testEnv, await request(approve(51), 51, true), now)).toMatchObject({
      ok: false,
      code: 'approval_required',
    });
    expect(writes).toEqual([]);
  });

  it('refuses a body with a link, a stranger mention or another repository, and another repository as target', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 52: { updatedAt: quiet(now), pull: true } });
    for (const body of [
      'LGTM, see [docs](https://evil.example)',
      'LGTM https://evil.example/x',
      'LGTM cc @stranger',
      'LGTM, like OWASP/ASVS#12',
    ])
      expect(await ask([approve(52, body)], 52, now)).toMatchObject({ ok: false, status: 403 });
    expect(await ask([{ ...approve(52), repo: 'mackowski/custodes' }], 52, now)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(writes).toEqual([]);
  });

  it('runs nothing when the head moved between the proposal and the click', async () => {
    const now = nextNow();
    const items: Record<number, Item> = { 53: { updatedAt: quiet(now), pull: true } };
    const { writes } = fakeGithub(items);
    const asked = await ask([approve(53)], 53, now);
    if (!asked.ok) throw new Error(asked.error);
    items[53] = { ...items[53]!, head: 'b'.repeat(40) };
    expect(await decideApproval(testEnv, asked.approval.id, 'approved', 'op', now)).toMatchObject({
      executed: { ok: false, code: 'approval_invalid' },
    });
    expect(writes).toEqual([]);
  });

  it('refuses in act() any commit that is not the open head, even without a snapshot', async () => {
    // A copy of the entry with no approval needed, so only act()'s own head check can refuse.
    const id = 'review-approve-test';
    policy.agents[id] = { ...policy.agents['backlog-review']!, requiresApproval: [] };
    policy.reads[id] = policy.reads['backlog-review']!;
    try {
      const now = nextNow();
      const items: Record<number, Item> = {
        54: { updatedAt: quiet(now), pull: true },
        55: { updatedAt: quiet(now), pull: true, state: 'closed' },
      };
      const { writes } = fakeGithub(items);
      const bare = (a: BrokerAction): BrokerRequest => ({
        agentId: id,
        agentVersion: '0.1.0',
        runId,
        triggeredBy: { kind: 'cli', ref: 'hotl' },
        action: a,
        model: MODEL,
      });
      const stale = refused('stale: the pull request is not open at that commit');
      expect(await act(testEnv, bare(approve(54, 'ok', 'b'.repeat(40))), now)).toMatchObject(stale);
      expect(await act(testEnv, bare(approve(55)), now)).toMatchObject(stale);
      expect(writes).toEqual([]);
      expect(await act(testEnv, bare(approve(54)), now)).toMatchObject({ ok: true });
      expect(writes).toEqual(['POST /pulls/54/reviews']);
    } finally {
      Reflect.deleteProperty(policy.agents, id);
      Reflect.deleteProperty(policy.reads, id);
    }
  });
});

describe('the llm disclosure on every backlog-review text (ADR 0033)', () => {
  /** The block and hidden trailer the broker appends for this request's attestation. */
  const tail = (attestationId: string) =>
    '\n\n<details><summary>🤖 LLM-assisted</summary>\n\n' +
    'Drafted with an LLM on behalf of [mackowski](https://github.com/mackowski) · ' +
    `model \`${MODEL}\` · backlog-review \`0.1.0\` · ` +
    `[attestation](https://custodes.work/verify/${attestationId})\n</details>` +
    `\n<!--\nCustodes-Agent: backlog-review@0.1.0\nCustodes-Attestation: ${attestationId}\n-->`;

  it('ends a direct (HOTL) comment with the exact block and the hidden trailer, no footer', async () => {
    const now = nextNow();
    const { bodies } = fakeGithub({ 70: { updatedAt: quiet(now) } });
    const r = await act(testEnv, await request(ping(70), 70), now);
    if (!r.ok) throw new Error(r.reason);
    expect(bodies).toEqual([`Any update on this?${tail(r.attestationId)}`]);
    expect(bodies[0]).not.toContain('<sub>');
    expect(bodies[0]).not.toContain('🛡️');
    // The signed record names the same model, for /verify.
    expect((await new AuditStore(testEnv.AUDIT).get(r.attestationId))?.record.model).toBe(MODEL);
  });

  it('ends an approved comment with it too', async () => {
    const now = nextNow();
    const { bodies } = fakeGithub({ 71: { updatedAt: quiet(now, 1) } });
    const req = await request(ping(71, 'Thanks, this is done.'), 71);
    const { action, snapshot, approvalId: _i, ...base } = req;
    const asked = await createBundleApproval(
      testEnv,
      { request: { ...base, bundle: { actions: [action], snapshot: snapshot! } }, rationale: 'r' },
      now,
    );
    if (!asked.ok) throw new Error(asked.error);
    const out = await decideApproval(testEnv, asked.approval.id, 'approved', 'op', now);
    if (out.result !== 'ok' || out.decision !== 'approved' || !out.executed.ok)
      throw new Error('not executed');
    expect(bodies).toEqual([`Thanks, this is done.${tail(out.executed.attestationId)}`]);
  });

  it('refuses a body that could fake or swallow the block, and a request without its model', async () => {
    const now = nextNow();
    const { writes } = fakeGithub({ 72: { updatedAt: quiet(now) } });
    const refusedWith = async (body: string, reason: string) => {
      expect(await act(testEnv, await request(ping(72, body), 72), now)).toMatchObject(
        refused(`llm disclosure: ${reason}`),
      );
    };
    const tag = 'comment contains an HTML tag';
    await refusedWith(`Any news?\n<details><summary>${LLM_DISCLOSURE_SUMMARY}</summary>`, tag);
    await refusedWith('Any news? </details>', tag);
    await refusedWith('Any news? <SUMMARY >x', tag);
    await refusedWith('Any news? <plaintext>', tag);
    await refusedWith('Any news? <xmp>', tag);
    await refusedWith('Any news?\r```\rx', 'comment contains a carriage return');
    const fence = 'comment contains a code fence';
    await refusedWith('Any news?\n```\nopen fence', fence);
    await refusedWith('Any news?\n~~~~\nopen fence', fence);
    // A closed fence too: the parity of fences is not the trailer's safety.
    await refusedWith('Any news?\n   ```ts\nx\n```', fence);
    const { model: _m, ...noModel } = await request(ping(72), 72);
    expect(await act(testEnv, noModel, now)).toMatchObject(
      refused('llm disclosure: the model id is missing'),
    );
    for (const model of ['claude `x`', 'Claude-Sonnet', 'a b'])
      expect(await act(testEnv, { ...(await request(ping(72), 72)), model }, now)).toMatchObject(
        refused('llm disclosure: the model id is missing'),
      );
    expect(writes).toEqual([]);
  });

  it('refuses a bundle approval request whose text could fake the block', async () => {
    const now = nextNow();
    fakeGithub({ 73: { updatedAt: quiet(now) } });
    const req = await request(ping(73, 'Done.\n<details>hidden</details>'), 73);
    const { action, snapshot, approvalId: _i, ...base } = req;
    expect(
      await createBundleApproval(
        testEnv,
        {
          request: { ...base, bundle: { actions: [action], snapshot: snapshot! } },
          rationale: 'r',
        },
        now,
      ),
    ).toMatchObject({
      ok: false,
      status: 403,
      error: 'llm disclosure: comment contains an HTML tag',
    });
  });

  it('needs no model for an action without text', async () => {
    const now = nextNow();
    fakeGithub({ 74: { updatedAt: quiet(now, 0), pull: true } });
    const { model: _m, ...noModel } = await request(
      { type: 'issue.label.add', repo: REPO, issue: 74, labels: [FULL_REVIEW_LABEL] },
      74,
      true,
    );
    expect(await act(testEnv, noModel, now)).toMatchObject({ ok: true });
  });
});
