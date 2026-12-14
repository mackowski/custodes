import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { KillSwitch } from '@custodes/core';
import type { BrokerRequest } from '@custodes/schema';
import {
  approvalByToken,
  createApproval,
  decideApproval,
  MAX_PENDING_PER_AGENT,
} from '../src/approvals.js';
import type { BrokerEnv } from '../src/env.js';
import broker, { BrokerAdmin } from '../src/index.js';
import { ApprovalStore, AuditStore } from '../src/store.js';
import { accessToken, APPROVER, asOperator } from './access.js';

const base: Omit<BrokerRequest, 'action'> = {
  agentId: 'cheatsheet-review',
  agentVersion: '0.1.0',
  runId: '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44',
  triggeredBy: { kind: 'webhook', ref: 'label:1' },
};
const review = (body = 'LLM review'): BrokerRequest => ({
  ...base,
  action: {
    type: 'pr.review.inline',
    // Only OWASP needs the operator's approval for a review (requiresApprovalOn).
    repo: 'OWASP/CheatSheetSeries',
    pull: 3,
    commitId: '0123456789abcdef0123456789abcdef01234567',
    event: 'COMMENT',
    body,
    comments: [],
  },
});

let testEnv: BrokerEnv;
beforeAll(() => {
  testEnv = {
    ...env,
    PAT_PR_GATE: { get: () => Promise.resolve('unused') },
    PAT_CHEATSHEET_REVIEW: { get: () => Promise.resolve('review-token') },
  };
});
afterEach(() => {
  vi.restoreAllMocks();
});

const githubOk = () =>
  vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(() =>
      Promise.resolve(
        Response.json({ html_url: 'https://github.com/OWASP/CheatSheetSeries/pull/3#r1' }),
      ),
    );

async function created(req = review()) {
  const c = await createApproval(testEnv, req, 'COMMENT, 0 suggestions');
  if (!c.ok) throw new Error(c.error);
  return c;
}

describe('approval requests', () => {
  it('are refused for an action the policy denies or that needs no approval', async () => {
    expect(
      await createApproval(
        testEnv,
        { ...review(), action: { ...review().action, repo: 'evil/r' } },
        'r',
      ),
    ).toMatchObject({ ok: false, status: 403 });
    // Removing the trigger label needs no approval: nothing to park in the operator's queue.
    expect(
      await createApproval(
        testEnv,
        {
          ...base,
          action: {
            type: 'issue.label.remove',
            repo: 'OWASP/CheatSheetSeries',
            issue: 3,
            labels: ['custodes_cheatsheet_review'],
          },
        },
        'r',
      ),
    ).toMatchObject({ ok: false, status: 403, error: 'this action needs no approval' });
    expect(await createApproval(testEnv, { ...review(), agentId: 'nobody' }, 'r')).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it('come with a token that finds exactly that approval, and reading it decides nothing', async () => {
    const c = await created();
    const found = await approvalByToken(testEnv, c.token);
    expect(found).toMatchObject({ ok: true, approval: { id: c.approval.id, status: 'pending' } });
    // The stored request and its hash are not part of what the page gets.
    expect(JSON.stringify(found)).not.toContain('actionHash');
    expect(JSON.stringify(found)).not.toContain('"request"');
  });
});

describe('approval tokens', () => {
  it('do not open another approval, even of the same agent', async () => {
    const a = await created(review('first'));
    const b = await created(review('second'));
    const [id, exp, sig] = a.token.split('.') as [string, string, string];
    const swapped = `${b.approval.id}.${exp}.${sig}`;
    expect(id).toBe(a.approval.id);
    expect(await approvalByToken(testEnv, swapped)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('are refused when tampered with, malformed or unknown', async () => {
    const a = await created();
    const [id, exp, sig] = a.token.split('.') as [string, string, string];
    expect(await approvalByToken(testEnv, `${id}.${Number(exp) + 60}.${sig}`)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(await approvalByToken(testEnv, 'x.y.z')).toEqual({ ok: false, reason: 'malformed' });
    expect(
      await approvalByToken(testEnv, `0d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44.${exp}.${sig}`),
    ).toEqual({ ok: false, reason: 'not_found' });
  });

  it('expire after a day', async () => {
    const a = await createApproval(testEnv, review(), 'r', new Date(Date.now() - 2 * 86_400_000));
    if (!a.ok) throw new Error(a.error);
    expect(await approvalByToken(testEnv, a.token)).toEqual({ ok: false, reason: 'expired' });
    // An expired request can no longer be decided, so the operator's list does not show it.
    const listed = await new ApprovalStore(env.AUDIT).listPending(1000);
    expect(listed.map((p) => p.id)).not.toContain(a.approval.id);
  });
});

describe('deciding', () => {
  it('posts the stored review once on approval; a second click does nothing', async () => {
    const fetchSpy = githubOk();
    const c = await created();
    const first = await decideApproval(testEnv, c.approval.id, 'approved', 'op@example.org');
    expect(first).toMatchObject({ result: 'ok', decision: 'approved', executed: { ok: true } });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const second = await decideApproval(testEnv, c.approval.id, 'approved', 'op@example.org');
    expect(second).toEqual({ result: 'not_pending' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // The post is in the signed audit log like any other side effect.
    if (first.result !== 'ok' || first.decision !== 'approved' || !first.executed.ok)
      throw new Error('expected a post');
    const att = await new AuditStore(env.AUDIT).get(first.executed.attestationId);
    expect(att?.record.decision).toBe('allowed');
  });

  it('posts nothing on rejection', async () => {
    const fetchSpy = githubOk();
    const c = await created();
    expect(await decideApproval(testEnv, c.approval.id, 'rejected', 'op@example.org')).toEqual({
      result: 'ok',
      decision: 'rejected',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('decides nothing while the agent is halted, and a rejection still works (ADR 0032)', async () => {
    const fetchSpy = githubOk();
    const c = await created();
    const ks = new KillSwitch(env.KILL_SWITCH);
    await ks.halt('cheatsheet-review', 'test', 'test');
    try {
      const out = await decideApproval(testEnv, c.approval.id, 'approved', 'op@example.org');
      expect(out).toEqual({ result: 'halted' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await new ApprovalStore(env.AUDIT).get(c.approval.id)).toMatchObject({
        status: 'pending',
        consumedAt: null,
      });
      expect(
        await decideApproval(testEnv, c.approval.id, 'rejected', 'op@example.org'),
      ).toMatchObject({ result: 'ok', decision: 'rejected' });
    } finally {
      await ks.resume('cheatsheet-review');
    }
  });
});

describe('entrypoints', () => {
  const call = async (
    fetcher: { fetch: (r: Request) => Response | Promise<Response> },
    path: string,
  ) =>
    fetcher.fetch(
      new Request(`https://broker.internal${path}`, {
        method: 'POST',
        // The approver's own Access token: the broker checks it on every admin write (#104).
        headers: await asOperator(),
        body: JSON.stringify({ decision: 'approved', by: 'agent' }),
      }),
    );

  it('give agents no way to decide approvals, read the audit log or rotate keys', async () => {
    const c = await created();
    const agents = {
      fetch: (r: Request) =>
        broker.fetch(r as Parameters<typeof broker.fetch>[0], testEnv, {} as ExecutionContext),
    };
    for (const path of [
      `/v1/approvals/${c.approval.id}/decide`,
      `/v1/approvals/token/${c.token}/decide`,
      '/v1/keys/cheatsheet-review/rotate',
    ])
      // The default entrypoint refuses everything (it serves no agent, ADR 0018).
      expect((await call(agents, path)).status).toBe(403);
    for (const path of ['/v1/approvals', `/v1/approvals/token/${c.token}`, '/v1/attestations'])
      expect((await agents.fetch(new Request(`https://broker.internal${path}`))).status).toBe(403);
    const after = await approvalByToken(testEnv, c.token);
    expect(after).toMatchObject({ ok: true, approval: { status: 'pending' } });
  });

  it('let the admin entrypoint decide through a valid token only', async () => {
    githubOk();
    const c = await created();
    const admin = new BrokerAdmin({} as ExecutionContext, testEnv);
    expect((await call(admin, `/v1/approvals/token/x.1.y/decide`)).status).toBe(404);
    const res = await call(admin, `/v1/approvals/token/${c.token}/decide`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: 'ok', decision: 'approved' });
  });
});

describe('single shot (review M1)', () => {
  it('keeps an approval clicked while halted pending, so it posts once after Resume (ADR 0032)', async () => {
    const fetchSpy = githubOk();
    const c = await created(review('halted then resumed'));
    const ks = new KillSwitch(env.KILL_SWITCH);
    await ks.halt('cheatsheet-review', 'test', 'test');
    try {
      expect(await decideApproval(testEnv, c.approval.id, 'approved', 'op@example.org')).toEqual({
        result: 'halted',
      });
    } finally {
      await ks.resume('cheatsheet-review');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      await decideApproval(testEnv, c.approval.id, 'approved', 'op@example.org'),
    ).toMatchObject({ result: 'ok', decision: 'approved', executed: { ok: true } });
    // Spent now: the broker's own pipeline refuses it a second time.
    const { act } = await import('../src/act.js');
    expect(
      await act(testEnv, { ...review('halted then resumed'), approvalId: c.approval.id }),
    ).toMatchObject({ ok: false, code: 'approval_invalid' });
  });
});

describe('deciding by id (review M2, L1)', () => {
  const byId = async (id: string, decision: string) =>
    new BrokerAdmin({} as ExecutionContext, testEnv).fetch(
      new Request(`https://broker.internal/v1/approvals/${id}/decide`, {
        method: 'POST',
        headers: await asOperator(),
        body: JSON.stringify({ decision, by: 'op@example.org' }),
      }),
    );

  it('may only reject: approving needs the link page, which shows the action', async () => {
    const fetchSpy = githubOk();
    const c = await created();
    expect((await byId(c.approval.id, 'approved')).status).toBe(400);
    expect(await approvalByToken(testEnv, c.token)).toMatchObject({
      approval: { status: 'pending' },
    });
    const res = await byId(c.approval.id, 'rejected');
    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lets only one of two simultaneous decisions win', async () => {
    const fetchSpy = githubOk();
    const c = await created();
    const [a, b] = await Promise.all([
      decideApproval(testEnv, c.approval.id, 'approved', 'tab-1'),
      decideApproval(testEnv, c.approval.id, 'rejected', 'tab-2'),
    ]);
    expect([a.result, b.result].filter((r) => r === 'ok')).toHaveLength(1);
    expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe('what the page shows (review L2)', () => {
  it('is the copy that would run, and nothing if that copy no longer matches the hash', async () => {
    const c = await created(review('original'));
    expect(await approvalByToken(testEnv, c.token)).toMatchObject({
      approval: { action: { body: 'original' } },
    });
    const row = await env.AUDIT.prepare('SELECT request_json FROM approvals WHERE id = ?1')
      .bind(c.approval.id)
      .first<{ request_json: string }>();
    const stored = JSON.parse(row!.request_json) as { request: BrokerRequest };
    stored.request = review('swapped');
    await env.AUDIT.prepare('UPDATE approvals SET request_json = ?2 WHERE id = ?1')
      .bind(c.approval.id, JSON.stringify(stored))
      .run();
    expect(await approvalByToken(testEnv, c.token)).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('approval requests are bounded (review L4)', () => {
  /** An inline review on OWASP pull n: needs an approval (requiresApprovalOn), one per pull. */
  const review = (n: number): BrokerRequest => ({
    ...base,
    agentId: 'cheatsheet-review',
    action: {
      type: 'pr.review.inline',
      repo: 'OWASP/CheatSheetSeries',
      pull: 1000 + n,
      commitId: '0123456789abcdef0123456789abcdef01234567',
      event: 'COMMENT',
      body: 'x',
      comments: [],
    },
  });

  it('are refused while the agent is halted', async () => {
    const ks = new KillSwitch(env.KILL_SWITCH);
    await ks.halt('cheatsheet-review', 'test', 'test');
    try {
      expect(await createApproval(testEnv, review(1), 'r')).toMatchObject({
        ok: false,
        error: 'agent is halted',
      });
    } finally {
      await ks.resume('cheatsheet-review');
    }
  });

  it('stop at the pending cap per agent', async () => {
    let last: Awaited<ReturnType<typeof createApproval>> | undefined;
    const made: string[] = [];
    try {
      for (let n = 1; n <= MAX_PENDING_PER_AGENT + 1; n++) {
        last = await createApproval(testEnv, review(n), 'r');
        if (last.ok) made.push(last.approval.id);
      }
      expect(last).toMatchObject({ ok: false, error: 'too many pending approvals' });
    } finally {
      // The queue is shared with the other cheatsheet-review tests in this file: empty it again.
      const store = new ApprovalStore(env.AUDIT);
      for (const p of await store.listPending(1000))
        if (p.agentId === 'cheatsheet-review') await store.decide(p.id, 'rejected', 'test cleanup');
    }
    expect(made.length).toBeGreaterThan(0);
  });
});

describe('one live approval per pull request (CI review L1, L2)', () => {
  it('rejects the older pending request for the same pull request as superseded', async () => {
    const fetchSpy = githubOk();
    const older = await created(review('older'));
    const newer = await created(review('newer'));
    expect(await approvalByToken(testEnv, older.token)).toMatchObject({
      approval: { status: 'rejected', decidedBy: 'superseded' },
    });
    expect(await decideApproval(testEnv, older.approval.id, 'approved', 'op')).toEqual({
      result: 'not_pending',
    });
    expect(await approvalByToken(testEnv, newer.token)).toMatchObject({
      approval: { status: 'pending' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('leaves requests for other pull requests alone', async () => {
    const a = await created(review('a'));
    await created({
      ...review('b'),
      action: { ...review('b').action, pull: 99 } as BrokerRequest['action'],
    });
    expect(await approvalByToken(testEnv, a.token)).toMatchObject({
      approval: { status: 'pending' },
    });
  });
});

describe("admin writes need the operator's own Access token, checked by the broker (#104)", () => {
  const admin = () => new BrokerAdmin({} as ExecutionContext, testEnv);
  const post = (path: string, headers: Record<string, string>, body: unknown = {}) =>
    admin().fetch(
      new Request(`https://broker.internal${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }),
    );
  const plain = { 'content-type': 'application/json' };

  it('refuses to decide with no token, a service token, a non-approver or an expired token', async () => {
    const fetchSpy = githubOk();
    const c = await created();
    const path = `/v1/approvals/token/${c.token}/decide`;
    const body = { decision: 'approved', by: APPROVER };
    expect((await post(path, plain, body)).status).toBe(401);
    expect((await post(path, await asOperator({ service: 'abc.access' }), body)).status).toBe(403);
    expect((await post(path, await asOperator('mallory@example.com'), body)).status).toBe(403);
    const expired = await accessToken(APPROVER, { exp: Math.floor(Date.now() / 1000) - 3600 });
    expect((await post(path, { ...plain, 'cf-access-jwt-assertion': expired }, body)).status).toBe(
      401,
    );
    expect(await approvalByToken(testEnv, c.token)).toMatchObject({
      approval: { status: 'pending' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('records who decided from the token, never from the body', async () => {
    githubOk();
    const c = await created();
    const res = await post(`/v1/approvals/token/${c.token}/decide`, await asOperator(), {
      decision: 'rejected',
      by: 'mallory@example.com',
    });
    expect(res.status).toBe(200);
    expect(await new ApprovalStore(env.AUDIT).get(c.approval.id)).toMatchObject({
      status: 'rejected',
      decidedBy: APPROVER,
    });
  });

  it('refuses a wrong verdict on an approval with no verdict to correct (ADR 0032)', async () => {
    const fetchSpy = githubOk();
    const c = await created();
    const res = await post(`/v1/approvals/token/${c.token}/decide`, await asOperator(), {
      decision: 'rejected',
      feedback: { operatorState: 'no_action', note: '' },
    });
    expect(res.status).toBe(400);
    expect(await approvalByToken(testEnv, c.token)).toMatchObject({
      approval: { status: 'pending' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lets an approver only rotate the broker key', async () => {
    const path = '/v1/keys/cheatsheet-review/rotate';
    expect((await post(path, plain)).status).toBe(401);
    expect((await post(path, await asOperator('mallory@example.com'))).status).toBe(403);
    expect((await post(path, await asOperator())).status).toBe(201);
  });

  it('lets any operator halt, and only an approver resume (the kill switch lives here)', async () => {
    const ks = new KillSwitch(env.KILL_SWITCH);
    try {
      expect((await post('/v1/agents/pr-gate/halt', plain, { reason: 'test halt' })).status).toBe(
        401,
      );
      expect(
        (
          await post('/v1/agents/pr-gate/halt', await asOperator({ service: 'abc.access' }), {
            reason: 'test halt',
          })
        ).status,
      ).toBe(403);
      const operator = 'second-operator@example.com';
      expect(
        (await post('/v1/agents/pr-gate/halt', await asOperator(operator), { reason: 'test halt' }))
          .status,
      ).toBe(200);
      expect(await ks.state('pr-gate')).toMatchObject({ halted: true, by: operator });
      expect((await post('/v1/agents/pr-gate/resume', await asOperator(operator))).status).toBe(
        403,
      );
      expect((await ks.state('pr-gate')).halted).toBe(true);
      expect((await post('/v1/agents/pr-gate/resume', await asOperator())).status).toBe(200);
      expect((await ks.state('pr-gate')).halted).toBe(false);
    } finally {
      await ks.resume('pr-gate');
    }
  });
});

describe('kill-switch states for the operator page', () => {
  it('lists the fleet flag and every agent own flag, read only', async () => {
    const ks = new KillSwitch(env.KILL_SWITCH);
    await ks.halt('pr-gate', 'page test', 'op@example.com');
    try {
      const res = await new BrokerAdmin({} as ExecutionContext, testEnv).fetch(
        new Request('https://broker.internal/v1/agents/states'),
      );
      const rows = await res.json<{ id: string; halted: boolean; by?: string }[]>();
      expect(rows[0]).toMatchObject({ id: '*', halted: false });
      expect(rows.find((r) => r.id === 'pr-gate')).toMatchObject({
        halted: true,
        by: 'op@example.com',
      });
      expect(rows.find((r) => r.id === 'triage')).toMatchObject({ halted: false });
    } finally {
      await ks.resume('pr-gate');
    }
  });
});
