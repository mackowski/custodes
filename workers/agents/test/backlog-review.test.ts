import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { getAgentByName } from 'agents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BacklogVerdict } from '@custodes/schema';
import type { RunStore } from '@custodes/core';
import { HOTL_WRITES_PER_DAY } from '../src/agents/backlog-review/hotl.js';
import { MAX_CALLS_PER_ROUND } from '@custodes/llm';
import {
  approvalAskFailure,
  DELEGATE_BATCH,
  LIST_FROM,
  inShadow,
  LIVE_INSTANCES,
  lookWhy,
  raisesToHuman,
  type BacklogReviewAgent,
} from '../src/agents/backlog-review.js';
import { backlogAgents, bundle, POLICY } from '../src/agents/backlog-review/bundle.js';
import { DeferredStore, type SqlTag } from '../src/agents/backlog-review/deferred.js';
import { LookStore } from '../src/agents/backlog-review/look.js';
import type { AgentsEnv } from '../src/env.js';
import { OWASP_INSTANCE, SANDBOX_INSTANCE } from '../src/instances.js';
import { testKillSwitch, withHaltState } from './helpers/halt-state.js';
import { passSupervisor } from './helpers/passing-judge.js';

const testEnv = env as AgentsEnv;
const REPO = 'mackowski/custodes-sandbox';
const NOW = new Date('2026-11-26T12:00:00Z');
const DB = () => {
  if (!testEnv.BACKLOG) throw new Error('BACKLOG not bound');
  return testEnv.BACKLOG;
};

/** An accepted, assigned issue: backlog-review's, not triage's. */
const issue = {
  number: 7,
  title: 'Add a note on refresh tokens',
  body: 'Please add it.',
  html_url: `https://github.com/${REPO}/issues/7`,
  state: 'open',
  user: { login: 'reporter' },
  author_association: 'NONE',
  labels: [{ name: 'ACK_OBTAINED' }],
  assignees: [{ login: 'volunteer' }],
  created_at: '2026-10-01T10:00:00Z',
  updated_at: '2026-10-05T10:00:00Z',
  comments: 0,
};

interface Calls {
  reads: string[];
  /** Every call that is not a read or an approval request. */
  writes: string[];
  /** Bundle approval requests (ADR 0032): the action types of each. */
  approvals: string[][];
}

/** The token every fake approval answers with (ApprovalToken format). */
const TOKEN_MAC = 'm'.repeat(32);
/** When true, the fake broker refuses bundle approvals with this error. */
let approvalError: string | undefined;

/** The broker's 201 answer to a bundle approval request, built from the request. */
function approvalCreated(body: string): Response {
  if (approvalError !== undefined) return Response.json({ error: approvalError }, { status: 403 });
  const ask = JSON.parse(body) as {
    request: { agentId: string; runId: string; bundle: { actions: { type: string }[] } };
    rationale: string;
  };
  const id = crypto.randomUUID();
  return Response.json(
    {
      approval: {
        id,
        agentId: ask.request.agentId,
        runId: ask.request.runId,
        action: ask.request.bundle.actions[0],
        rationale: ask.rationale,
        createdAt: '2026-11-26T12:00:00.000Z',
        expiresAt: '2026-11-29T12:00:00.000Z',
        status: 'pending',
        bundle: ask.request.bundle,
      },
      token: `${id}.1764417600.${TOKEN_MAC}`,
    },
    { status: 201 },
  );
}

/** A broker that lists `open`, reads issue 7 and refuses everything else; records every call. */
/** Reads a test adds on top of the defaults (reset before each test). */
let extraReads: Record<string, unknown> = {};
/** When true, the fake broker runs `/v1/act` (the HOTL path); otherwise it refuses every write. */
let actOk = false;
/** When true, `/v1/act` answers with a body the agent cannot parse (a broker 5xx). */
let actBroken = false;
/** The `model` field of every `/v1/act` request: what the broker's llm disclosure names (ADR 0032). */
let actModels: unknown[] = [];

function fakeBroker(open: unknown[], calls: Calls) {
  return withHaltState({
    fetch: (url: string, init: RequestInit) => {
      if (url === 'https://broker.internal/v1/approvals/bundle') {
        const ask = JSON.parse(init.body as string) as {
          request: { bundle: { actions: { type: string }[] } };
        };
        calls.approvals.push(ask.request.bundle.actions.map((a) => a.type));
        return approvalCreated(init.body as string);
      }
      if (url !== 'https://broker.internal/v1/read') {
        calls.writes.push(url);
        if (url === 'https://broker.internal/v1/act')
          actModels.push((JSON.parse(init.body as string) as { model?: unknown }).model);
        if (actBroken && url === 'https://broker.internal/v1/act')
          return new Response('bad gateway', { status: 502 });
        if (actOk && url === 'https://broker.internal/v1/act')
          return Response.json({ ok: true, attestationId: crypto.randomUUID() });
        return Response.json({ ok: false, code: 'policy_denied', reason: 'test' });
      }
      const req = JSON.parse(init.body as string) as { resource: string; number?: number };
      calls.reads.push(req.resource);
      const data: Record<string, unknown> = {
        issues: open,
        pulls: [],
        issue,
        comments: [],
        timeline: [],
        ...extraReads,
      };
      // A single-pull read by number, when a test serves more than one pull request.
      const byNumber = extraReads['pullByNumber'] as Record<number, unknown> | undefined;
      if (req.resource === 'pull' && byNumber && req.number !== undefined)
        data['pull'] = byNumber[req.number];
      return Object.hasOwn(data, req.resource)
        ? Response.json({ ok: true, data: data[req.resource] })
        : Response.json({ ok: false, code: 'policy_denied', reason: 'test' });
    },
  });
}

/**
 * One scripted Messages response as OpenRouter's Chat Completions answer: the primary is Sol
 * through OpenRouter (#178), and the scripts are written in the Messages shape.
 */
function asChatCompletion(m: unknown): unknown {
  const x = m as {
    id?: string;
    stop_reason?: string;
    content?: { type: string; id?: string; name?: string; input?: unknown; text?: string }[];
    usage?: { input_tokens: number; output_tokens: number };
  };
  if (!Array.isArray(x.content)) return m;
  const calls = x.content.filter((c) => c.type === 'tool_use');
  const text = x.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text ?? '')
    .join('');
  return {
    id: x.id ?? 'c',
    usage: {
      prompt_tokens: x.usage?.input_tokens ?? 0,
      completion_tokens: x.usage?.output_tokens ?? 0,
    },
    choices: [
      {
        finish_reason: calls.length > 0 ? 'tool_calls' : 'stop',
        message: {
          content: text.length > 0 ? text : null,
          ...(calls.length > 0
            ? {
                tool_calls: calls.map((c) => ({
                  id: c.id,
                  function: { name: c.name, arguments: JSON.stringify(c.input) },
                })),
              }
            : {}),
        },
      },
    ],
  };
}

/** A scripted model behind the AI Gateway URL; counts calls. */
function fakeModel(script: unknown[]) {
  const state = { calls: 0 };
  const fetchImpl = (async (u: unknown, _i?: unknown) => {
    let next = script[state.calls++];
    // A step may be a function: it runs (e.g. halts the agent) and returns the response.
    if (typeof next === 'function') next = await (next as () => Promise<unknown>)();
    if (next === undefined) return new Response('script ran out', { status: 500 });
    return Response.json(String(u).includes('/openrouter/') ? asChatCompletion(next) : next);
  }) as typeof fetch;
  return { fetchImpl, state };
}

const msg = (i: number, content: unknown[], stop = 'tool_use') => ({
  id: `m${String(i)}`,
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5-5',
  stop_reason: stop,
  content,
  usage: { input_tokens: 100, output_tokens: 50 },
});
const toolUse = (i: number, name: string, input: unknown) =>
  msg(i, [{ type: 'tool_use', id: `t${String(i)}`, name, input }]);
const answer = (i: number, value: unknown) =>
  msg(i, [{ type: 'text', text: JSON.stringify(value) }], 'end_turn');

const verdict: BacklogVerdict = {
  target: { repo: REPO, kind: 'issue', number: 7 },
  actions: [{ type: 'issue.comment', repo: REPO, issue: 7, body: 'Any news on this?' }],
  evidence: [{ type: 'last_activity', ref: '7', at: '2026-10-05T10:00:00Z' }],
  reason: 'Assigned eight weeks ago, no PR and no comment since.',
  needsHuman: false,
  state: 'waiting_author',
  confidence: 'high',
  uncertainBecause: [],
};

/** The orchestrator delegates issue 7, the child reads it and answers `v`. */
const itemScript = (v: unknown) => [
  toolUse(0, 'delegate', {
    role: 'item-review',
    target: { repo: REPO, kind: 'issue', number: 7 },
  }),
  toolUse(1, 'issue', { repo: REPO, number: 7 }),
  answer(2, v),
  answer(3, { proposals: [] }),
];

interface Internals {
  env: AgentsEnv;
  modelFetch: typeof fetch | undefined;
  clock: () => Date;
  sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown[];
}

/** E-mails the agent sent in a test; `fail` makes the next sends throw. */
const mail = { sent: [] as { subject: string; text: string; html: string }[], fail: false };

async function inAgent<T>(
  open: unknown[],
  script: unknown[],
  fn: (agent: BacklogReviewAgent, calls: Calls, model: { calls: number }) => Promise<T>,
  opts: { instance?: string; clock?: Date } = {},
): Promise<T> {
  const stub = await getAgentByName(testEnv.BacklogReviewAgent!, opts.instance ?? SANDBOX_INSTANCE);
  return runInDurableObject(stub, async (agent: BacklogReviewAgent) => {
    const i = agent as unknown as Internals;
    const calls: Calls = { reads: [], writes: [], approvals: [] };
    const model = fakeModel(script);
    const original = i.env;
    const originalClock = i.clock;
    i.env = Object.create(original, {
      BROKER: { value: fakeBroker(open, calls) },
      EMAIL: {
        value: {
          send: (m: { subject: string; text: string; html: string }) => {
            if (mail.fail) return Promise.reject(new Error('send failed'));
            mail.sent.push(m);
            return Promise.resolve();
          },
        },
      },
    }) as AgentsEnv;
    i.modelFetch = model.fetchImpl;
    passSupervisor(agent);
    if (opts.clock) {
      const at = opts.clock;
      i.clock = () => at;
    }
    try {
      return await fn(agent, calls, model.state);
    } finally {
      i.env = original;
      i.modelFetch = undefined;
      i.clock = originalClock;
    }
  });
}

const rows = async () => (await DB().prepare('SELECT * FROM verdicts ORDER BY id').all()).results;
const actionRows = async () =>
  (await DB().prepare('SELECT * FROM verdict_actions ORDER BY verdict_id, position').all()).results;

beforeEach(async () => {
  extraReads = {};
  actOk = false;
  actModels = [];
  actBroken = false;
  approvalError = undefined;
  mail.sent = [];
  mail.fail = false;
  await DB().exec('DROP TABLE IF EXISTS verdict_actions; DROP TABLE IF EXISTS verdicts;');
  // Deferred actions, approval links, "Needs a look" rows and summary facts live in the Durable
  // Object, which outlives a test.
  for (const name of [SANDBOX_INSTANCE, OWASP_INSTANCE]) {
    const stub = await getAgentByName(testEnv.BacklogReviewAgent!, name);
    await runInDurableObject(stub, (a: BacklogReviewAgent) => {
      const sql = (a as unknown as Internals).sql.bind(a);
      sql`DROP TABLE IF EXISTS deferred_actions`;
      sql`DROP TABLE IF EXISTS approval_links`;
      sql`DROP TABLE IF EXISTS look_items`;
      sql`DROP TABLE IF EXISTS summary_meta`;
    });
  }
  // Every migration, in order, as wrangler applies them.
  for (const sql of [
    await import('../../backlog-review/migrations/0001_verdicts.sql?raw'),
    await import('../../backlog-review/migrations/0002_reported.sql?raw'),
  ])
    for (const stmt of sql.default
      .replace(/--.*$/gm, '')
      .split(';')
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean))
      await DB().exec(stmt);
  // The summary's counts and the HOTL slots live in the Durable Object: start each test empty.
  await inAgent([], [], async (agent) => {
    const i = agent as unknown as Internals & {
      runStore(): Promise<unknown>;
      countsTable(): void;
      hotlMarksTable(): void;
    };
    i.countsTable();
    i.hotlMarksTable();
    i.sql`DELETE FROM hotl_marks`;
    i.sql`DELETE FROM summary_counts`;
    await i.runStore();
    i.sql`DELETE FROM runtime_runs`;
  });
});

afterEach(async () => {
  await testKillSwitch().resume('backlog-review');
});

describe('backlog-review (#132 v1)', () => {
  it('goes live on the sandbox and OWASP; any other instance stays in shadow (#132 cutover)', () => {
    expect([...LIVE_INSTANCES]).toEqual([SANDBOX_INSTANCE, OWASP_INSTANCE]);
    expect(inShadow(SANDBOX_INSTANCE)).toBe(false);
    expect(inShadow(OWASP_INSTANCE)).toBe(false);
    expect(inShadow('anything-else')).toBe(true);
  });

  it('bundles the context files and the policy maintainers into the role prompt only', () => {
    const { root, roles } = backlogAgents('OWASP/CheatSheetSeries');
    expect(root.prompt).not.toContain('# Maintainers');
    const item = roles['item-review'];
    expect(item?.prompt).toContain('# Backlog rules for issues');
    expect(item?.prompt).toContain('# Operator preferences');
    for (const m of POLICY.maintainers['OWASP/CheatSheetSeries'] ?? [])
      expect(item?.prompt).toContain(`- ${m}`);
    expect(() =>
      bundle(
        '---\n{"id":"xyz-test","tier":"T0","triggers":["manual"],"model":"claude-sonnet-5-5","tools":["issue"],"context":["context/missing.md"],"outputSchema":"Proposal","budget":{"roundsPerRun":1,"usdPerRun":0.1,"usdPerDay":1}}\n---\nPrompt.',
        REPO,
      ),
    ).toThrow(/no bundled context\/missing.md/);
  });

  it('does nothing while halted', async () => {
    await testKillSwitch().halt('backlog-review', 'test', 'tester');
    await inAgent([issue], [], async (agent, calls, model) => {
      const r = await agent.review({ kind: 'manual' }, NOW);
      expect(r.ok).toBe(false);
      expect(calls.reads).toEqual([]);
      expect(model.calls).toBe(0);
    });
  });

  it('calls no model when nothing is due', async () => {
    const triageOwned = { ...issue, number: 8, labels: [{ name: 'ACK_WAITING' }], assignees: [] };
    await inAgent([triageOwned], [], async (agent, _calls, model) => {
      const r = await agent.review({ kind: 'manual' }, NOW);
      expect(r).toMatchObject({ ok: true, detail: 'nothing due', selected: 0 });
      expect(model.calls).toBe(0);
    });
    expect(await rows()).toEqual([]);
  });

  it('sends a status ping through the broker (hotl → act) and is not due again for its own write (#132 cutover)', async () => {
    actOk = true;
    const wroteAt = new Date(NOW.getTime() + 30_000);
    await inAgent(
      [issue],
      itemScript(verdict),
      async (agent, calls, model) => {
        const r = await agent.review({ kind: 'manual' }, NOW);
        expect(r).toMatchObject({ ok: true, selected: 1 });
        expect(model.calls).toBe(4);
        // One direct write, and no approval request.
        expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
        // Named for the broker's llm disclosure: the model that answered (ADR 0032).
        expect(actModels).toEqual(['openai/gpt-6.2-sol']);
      },
      { clock: wroteAt },
    );
    const [v] = await rows();
    expect(v).toMatchObject({
      repo: REPO,
      issue: 7,
      // Self-trigger fix: the time after the write, not the issue's earlier updated_at.
      issue_updated_at: wroteAt.toISOString(),
      status: 'ok',
      state: 'waiting_author',
      needs_human: 0,
    });
    const [a] = await actionRows();
    expect(a).toMatchObject({ route: 'act', detail: 'ok', reported_at: null });
    expect(JSON.parse(a?.['action'] as string)).toMatchObject({ type: 'issue.comment', issue: 7 });
    // Next hour GitHub shows the issue updated by that comment (seconds, before wroteAt): not due.
    const bumped = { ...issue, updated_at: '2026-11-26T12:00:10Z' };
    await inAgent([bumped], [], async (agent, _calls, model) => {
      expect(
        await agent.review({ kind: 'manual' }, new Date(NOW.getTime() + 3_600_000)),
      ).toMatchObject({ selected: 0 });
      expect(model.calls).toBe(0);
    });
  });

  it('keeps the ping cooldown when the D1 row is lost after the write (security review r3 of #188)', async () => {
    actOk = true;
    await inAgent([issue], itemScript(verdict), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
    });
    // The D1 digest loses the rows (a failed write); the item is due again three days later.
    await DB().exec('DELETE FROM verdict_actions; DELETE FROM verdicts;');
    await inAgent([issue], itemScript(verdict), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, new Date(NOW.getTime() + 3 * 86_400_000));
      expect(calls.writes).toEqual([]);
    });
  });

  it('keeps later items due when a broker error halts the tree, and the attempted write recorded (lean review of #188)', async () => {
    actBroken = true;
    const eight = { ...issue, number: 8 };
    const script = [
      toolUse(0, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'issue', number: 7 },
      }),
      toolUse(1, 'issue', { repo: REPO, number: 7 }),
      answer(2, verdict),
      toolUse(3, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'issue', number: 8 },
      }),
      answer(4, { proposals: [] }),
    ];
    await inAgent([issue, eight], script, async (agent, calls, model) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      // The halted tree starts no paid child for item 8 (security review r3 of #188).
      expect(model.calls).toBe(5);
    });
    // Item 7 keeps its attempted ping (the cooldown counts it); item 8 has no row, so it stays due.
    expect((await rows()).map((r) => r['issue'])).toEqual([7]);
    expect(await actionRows()).toEqual([
      expect.objectContaining({ route: 'act', detail: 'error' }),
    ]);
  });

  it('removes HELP_WANTED directly and sends every other action to one approval (ADR 0032)', async () => {
    actOk = true;
    const helpWanted = {
      ...issue,
      labels: [{ name: 'ACK_OBTAINED' }, { name: 'HELP_WANTED' }],
    };
    extraReads = { issue: helpWanted };
    const mixed: BacklogVerdict = {
      ...verdict,
      state: 'waiting_maintainer',
      actions: [
        { type: 'issue.comment', repo: REPO, issue: 7, body: '@jmanico could you decide?' },
        { type: 'issue.label.remove', repo: REPO, issue: 7, labels: ['HELP_WANTED'] },
        { type: 'issue.label.add', repo: REPO, issue: 7, labels: ['WAITING_UPDATE'] },
      ],
    };
    await inAgent([helpWanted], itemScript(mixed), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
    });
    const acts = await actionRows();
    const by = (t: string) =>
      acts.find((a) => (JSON.parse(a['action'] as string) as { type: string }).type === t);
    expect(by('issue.label.remove')).toMatchObject({ route: 'act', detail: 'ok' });
    // Not a status ping (another state): into the verdict's approval.
    expect(by('issue.comment')).toMatchObject({ route: 'approval', detail: 'approval requested' });
    expect(by('issue.label.add')).toMatchObject({
      route: 'approval',
      detail: 'approval requested',
    });

    // A maintainer adds HELP_WANTED back: the agent never removes it a second time (r2 of #188, M1).
    await inAgent([helpWanted], itemScript(mixed), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, new Date(NOW.getTime() + 80 * 86_400_000));
      expect(calls.writes).toEqual([]);
    });
    expect((await actionRows()).at(-2)).toMatchObject({
      route: 'approval',
      detail: 'approval requested',
    });
  });

  it('asks one approval per verdict after the HOTL write, with a fresh read, and keeps the token in the Durable Object only (ADR 0032)', async () => {
    actOk = true;
    const helpWanted = {
      ...issue,
      labels: [{ name: 'ACK_OBTAINED' }, { name: 'HELP_WANTED' }],
    };
    extraReads = { issue: helpWanted };
    const mixed: BacklogVerdict = {
      ...verdict,
      state: 'waiting_maintainer',
      actions: [
        { type: 'issue.comment', repo: REPO, issue: 7, body: '@jmanico could you decide?' },
        { type: 'issue.label.remove', repo: REPO, issue: 7, labels: ['HELP_WANTED'] },
        { type: 'issue.label.add', repo: REPO, issue: 7, labels: ['WAITING_UPDATE'] },
      ],
    };
    await inAgent([helpWanted], itemScript(mixed), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      // One bundle, in BUNDLE_ORDER, asked after the item was read again.
      expect(calls.approvals).toEqual([['issue.label.add', 'issue.comment']]);
      expect(calls.reads.filter((r) => r === 'issue')).toHaveLength(2);
      const links = (agent as unknown as Internals).sql`SELECT * FROM approval_links`;
      expect(links).toEqual([
        expect.objectContaining({
          kind: 'issue',
          issue: 7,
          token: expect.stringMatching(new RegExp(`\\.${TOKEN_MAC}$`)) as unknown,
          expires_at: '2026-11-29T12:00:00.000Z',
          reported_at: null,
        }),
      ]);
      const [v] = await rows();
      expect(links[0]).toMatchObject({ run_id: v?.['run_id'] });
    });
    // The token never reaches D1.
    const dump = JSON.stringify([await rows(), await actionRows()]);
    expect(dump).not.toContain(TOKEN_MAC);
  });

  it('records why the broker made no approval as an enum (ADR 0032)', async () => {
    approvalError = 'too many pending approvals';
    const unsure = { ...verdict, confidence: 'medium', uncertainBecause: ['scope_judgment'] };
    await inAgent([issue], itemScript(unsure), async (agent, calls) => {
      const sql = (agent as unknown as Internals).sql.bind(agent);
      sql`DROP TABLE IF EXISTS approval_links`;
      sql`DROP TABLE IF EXISTS look_items`;
      sql`DROP TABLE IF EXISTS summary_meta`;
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.approvals).toHaveLength(1);
      expect(sql`SELECT name FROM sqlite_master WHERE name = 'approval_links'`).toEqual([]);
    });
    expect((await actionRows())[0]).toMatchObject({
      route: 'approval',
      detail: 'approval refused:pending_cap',
    });
  });

  it('defers a status ping on a busy item, then sends it unchanged after 5 quiet days with no model call (ADR 0032)', async () => {
    actOk = true;
    const busy = { ...issue, updated_at: '2026-11-25T12:00:00Z' };
    extraReads = { issue: busy };
    await inAgent([busy], itemScript(verdict), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
      expect(calls.approvals).toEqual([]);
      const [d] = new DeferredStore(
        (agent as unknown as Internals).sql.bind(agent) as SqlTag,
      ).all();
      expect(d).toMatchObject({
        issue: 7,
        hotl_class: 'status_ping',
        reason: 'not_quiet',
        retry_after: '2026-11-30T12:00:00.000Z',
        item_updated_at: busy.updated_at,
        model: 'openai/gpt-6.2-sol',
      });
    });
    expect((await actionRows())[0]).toMatchObject({ route: 'drop', detail: 'deferred:not_quiet' });
    // Too early: nothing happens, and the item is not due (its verdict is recent and unchanged).
    await inAgent([busy], [], async (agent, calls, model) => {
      await agent.review({ kind: 'manual' }, new Date('2026-11-27T12:00:00Z'));
      expect(calls.writes).toEqual([]);
      expect(model.calls).toBe(0);
    });
    // Five quiet days later, unchanged: the stored ping goes out with a fresh read, no model call,
    // and the item is not reviewed again in this run.
    const later = new Date('2026-12-01T12:00:00Z');
    await inAgent(
      [busy],
      [],
      async (agent, calls, model) => {
        expect(await agent.review({ kind: 'manual' }, later)).toMatchObject({ selected: 0 });
        expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
        expect(actModels).toEqual(['openai/gpt-6.2-sol']);
        expect(model.calls).toBe(0);
        expect(
          new DeferredStore((agent as unknown as Internals).sql.bind(agent) as SqlTag).all(),
        ).toEqual([]);
      },
      { clock: new Date(later.getTime() + 1_000) },
    );
    // The D1 row is now the HOTL write, for the e-mail and the cooldowns.
    expect((await actionRows())[0]).toMatchObject({ route: 'act', detail: 'ok' });
    expect((await rows())[0]).toMatchObject({ issue_updated_at: '2026-12-01T12:00:01.000Z' });
  });

  it('removes HELP_WANTED directly when the ping of the same verdict is deferred (not quiet)', async () => {
    actOk = true;
    const busy = {
      ...issue,
      labels: [{ name: 'ACK_OBTAINED' }, { name: 'HELP_WANTED' }],
      updated_at: '2026-11-25T12:00:00Z',
    };
    extraReads = { issue: busy };
    const both: BacklogVerdict = {
      ...verdict,
      actions: [
        ...verdict.actions,
        { type: 'issue.label.remove', repo: REPO, issue: 7, labels: ['HELP_WANTED'] },
      ],
    };
    await inAgent([busy], itemScript(both), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      // The removal is the only direct write left; nothing goes to an approval.
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      expect(calls.approvals).toEqual([]);
    });
    const actions = await actionRows();
    expect(actions.map((a) => [a['route'], a['detail']])).toEqual([
      ['drop', 'deferred:not_quiet'],
      ['act', 'ok'],
    ]);
  });

  it('lists a verdict that needs a human but proposes nothing under Needs a look (ADR 0032)', async () => {
    const unsure = {
      ...verdict,
      actions: [],
      state: 'waiting_maintainer',
      confidence: 'medium',
      uncertainBecause: ['scope_judgment'],
    };
    await inAgent([issue], itemScript(unsure), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.approvals).toEqual([]);
      const rows = new LookStore(
        (agent as unknown as Internals).sql.bind(agent) as SqlTag,
      ).unreported();
      expect(rows).toEqual([
        expect.objectContaining({ issue: 7, kind: 'issue', why: 'no_proposal', reported_at: null }),
      ]);
      // Listed in one e-mail, with the issue link, then not again.
      expect(await agent.summary(NOW, true)).toMatchObject({ ok: true });
      expect(await agent.summary(NOW, true)).toMatchObject({ detail: 'nothing to report' });
    });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]?.text).toContain(
      `#7: needs a human, nothing proposed https://github.com/${REPO}/issues/7`,
    );
  });

  it('drops a deferred action when its item closed, and lists one deferred for 7 days under Needs a look (ADR 0032)', async () => {
    const busy = { ...issue, updated_at: '2026-11-25T12:00:00Z' };
    extraReads = { issue: busy };
    await inAgent([busy], itemScript(verdict), async (agent) => {
      await agent.review({ kind: 'manual' }, NOW);
    });
    // The issue closed: not listed as open any more.
    await inAgent([], [], async (agent, calls) => {
      await agent.review({ kind: 'manual' }, new Date('2026-12-01T12:00:00Z'));
      expect(calls.writes).toEqual([]);
      expect(
        new DeferredStore((agent as unknown as Internals).sql.bind(agent) as SqlTag).all(),
      ).toEqual([]);
    });

    await inAgent([busy], [], async (agent, calls) => {
      const deferred = new DeferredStore((agent as unknown as Internals).sql.bind(agent) as SqlTag);
      const row = {
        issue: 7,
        kind: 'issue' as const,
        run_id: 'r',
        position: 0,
        action: JSON.stringify(verdict.actions[0]),
        hotl_class: 'status_ping' as const,
        reason: 'cooldown' as const,
        retry_after: NOW.toISOString(),
        first_at: new Date(NOW.getTime() - 8 * 86_400_000).toISOString(),
        item_updated_at: busy.updated_at,
        model: 'openai/gpt-6.2-sol',
      };
      deferred.replaceFor(7, [row]);
      expect(deferred.all()).toEqual([expect.objectContaining({ needs_look: 0 })]);
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
      expect(deferred.all()).toEqual([expect.objectContaining({ needs_look: 1 })]);
      // A re-review deferring the same class keeps the first date, so it stays under Needs a look.
      deferred.replaceFor(7, [{ ...row, first_at: NOW.toISOString() }]);
      expect(deferred.all()).toEqual([
        expect.objectContaining({ first_at: row.first_at, needs_look: 1 }),
      ]);
    });
  });

  it('drops a deferred action when the fresh read shows a change the list read missed (#225 L3)', async () => {
    actOk = true;
    const listed = { ...issue, updated_at: '2026-11-25T12:00:00Z' };
    // The run's list read still shows the old time; the snapshot read just before the replay does not.
    extraReads = { issue: { ...listed, updated_at: '2026-12-01T11:59:00Z' } };
    await inAgent([listed], [], async (agent, calls) => {
      const deferred = new DeferredStore((agent as unknown as Internals).sql.bind(agent) as SqlTag);
      deferred.replaceFor(7, [
        {
          issue: 7,
          kind: 'issue' as const,
          run_id: 'r',
          position: 0,
          action: JSON.stringify(verdict.actions[0]),
          hotl_class: 'status_ping' as const,
          reason: 'cooldown' as const,
          retry_after: NOW.toISOString(),
          first_at: NOW.toISOString(),
          item_updated_at: listed.updated_at,
          model: 'openai/gpt-6.2-sol',
        },
      ]);
      await agent.review({ kind: 'manual' }, new Date('2026-12-01T12:00:00Z'));
      expect(calls.writes).toEqual([]);
      expect(deferred.all()).toEqual([]);
    });
  });

  it('adds HELP_WANTED directly to an unclaimed issue, unless a maintainer removed it (ADR 0032)', async () => {
    actOk = true;
    const unclaimed = { ...issue, labels: [{ name: 'ACK_OBTAINED' }], assignees: [] };
    extraReads = { issue: unclaimed };
    const add: BacklogVerdict = {
      ...verdict,
      state: 'waiting_maintainer',
      evidence: [],
      actions: [{ type: 'issue.label.add', repo: REPO, issue: 7, labels: ['HELP_WANTED'] }],
    };
    await inAgent([unclaimed], itemScript(add), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      expect(calls.reads).toContain('timeline');
    });
    await DB().exec('DELETE FROM verdict_actions; DELETE FROM verdicts;');
    extraReads = {
      issue: { ...unclaimed, number: 8 },
      timeline: [{ event: 'unlabeled', label: { name: 'HELP_WANTED' }, actor: { login: 'x' } }],
    };
    const eight = { ...unclaimed, number: 8 };
    const on8 = {
      ...add,
      target: { ...add.target, number: 8 },
      actions: [{ type: 'issue.label.add', repo: REPO, issue: 8, labels: ['HELP_WANTED'] }],
    };
    const script = [
      toolUse(0, 'delegate', { role: 'item-review', target: on8.target }),
      toolUse(1, 'issue', { repo: REPO, number: 8 }),
      answer(2, on8),
      answer(3, { proposals: [] }),
    ];
    // The policy's maintainer list decides whose removal counts (the sandbox lists none).
    const saved = POLICY.maintainers[REPO];
    POLICY.maintainers[REPO] = ['x'];
    try {
      await inAgent([eight], script, async (agent, calls) => {
        await agent.review({ kind: 'manual' }, NOW);
        expect(calls.writes).toEqual([]);
        expect(calls.approvals).toEqual([['issue.label.add']]);
      });
    } finally {
      if (saved === undefined) Reflect.deleteProperty(POLICY.maintainers, REPO);
      else POLICY.maintainers[REPO] = saved;
    }
  });

  it('pings first and adds HELP_WANTED at the next run when one verdict has both (one direct write per verdict)', async () => {
    actOk = true;
    const unclaimed = { ...issue, assignees: [] };
    extraReads = { issue: unclaimed };
    const both: BacklogVerdict = {
      ...verdict,
      actions: [
        ...verdict.actions,
        { type: 'issue.label.add', repo: REPO, issue: 7, labels: ['HELP_WANTED'] },
      ],
    };
    await inAgent([unclaimed], itemScript(both), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      // Only the ping: a label add first would leave the ping without its snapshot.
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      expect(calls.approvals).toEqual([]);
    });
    expect((await actionRows()).map((a) => [a['route'], a['detail']])).toEqual([
      ['drop', 'deferred:next_run'],
      ['act', 'ok'],
    ]);
    await inAgent([unclaimed], [], async (agent, calls, model) => {
      await agent.review({ kind: 'manual' }, new Date(NOW.getTime() + 3_600_000));
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      expect(model.calls).toBe(0);
    });
    expect((await actionRows()).map((a) => [a['route'], a['detail']])).toEqual([
      ['act', 'ok'],
      ['act', 'ok'],
    ]);
  });

  it('lists only the newest approval link of an item: the broker superseded the earlier one', async () => {
    const unsure = { ...verdict, confidence: 'medium', uncertainBecause: ['scope_judgment'] };
    const ids: unknown[] = [];
    await inAgent([issue], itemScript(unsure), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.approvals).toHaveLength(1);
      const sql = (agent as unknown as Internals).sql.bind(agent);
      ids.push(...sql`SELECT approval_id FROM approval_links`);
    });
    // The item changed: reviewed again, a second approval asked.
    const changed = { ...issue, updated_at: '2026-11-26T12:30:00Z' };
    extraReads = { issue: changed };
    await inAgent([changed], itemScript(unsure), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, new Date(NOW.getTime() + 3_600_000));
      expect(calls.approvals).toHaveLength(1);
      const sql = (agent as unknown as Internals).sql.bind(agent);
      const links = sql`SELECT approval_id, issue FROM approval_links`;
      expect(links).toEqual([expect.objectContaining({ issue: 7 })]);
      const id = (r: unknown) => (r as { approval_id: string }).approval_id;
      expect(id(links[0])).not.toBe(id(ids[0]));
    });
  });

  it('stops before the write when the kill switch is set after the answer (#132 cutover)', async () => {
    actOk = true;
    const script = [
      toolUse(0, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'issue', number: 7 },
      }),
      toolUse(1, 'issue', { repo: REPO, number: 7 }),
      async () => {
        await testKillSwitch().halt('backlog-review', 'test', 'tester');
        return answer(2, verdict);
      },
      answer(3, { proposals: [] }),
    ];
    await inAgent([issue], script, async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
    });
  });

  it('sends no second HOTL comment to an item within the cooldown, even after a failed attempt (#132 cutover)', async () => {
    actOk = true;
    const store = new (await import('../src/agents/backlog-review/store.js')).VerdictStore(DB());
    await store.record(
      {
        rootRunId: 'root',
        runId: 'earlier',
        target: verdict.target,
        ok: true,
        output: verdict,
        outcomes: [
          {
            runId: 'earlier',
            target: verdict.target,
            action: 'issue.comment',
            brokerAction: verdict.actions[0]!,
            route: 'act',
            // An error may follow a posted comment (security review of #188, L1).
            detail: 'github_error',
          },
        ],
      },
      {
        issueUpdatedAt: '2026-10-01T00:00:00Z',
        agentVersion: '0.4.0',
        now: new Date(NOW.getTime() - 2 * 86_400_000),
      },
    );
    await inAgent([issue], itemScript(verdict), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
    });
    // The class holds, its cooldown does not: deferred (ADR 0032), never an approval.
    const latest = (await actionRows()).at(-1);
    expect(latest).toMatchObject({ route: 'drop', detail: 'deferred:cooldown' });
  });

  it('defers HOTL writes over the daily cap (#132 cutover: 5 a day; ADR 0032)', async () => {
    actOk = true;
    await inAgent([issue], itemScript(verdict), async (agent, calls) => {
      const s = await (agent as unknown as { runStore(): Promise<RunStore> }).runStore();
      const earlier = s.start('backlog-review');
      for (let n = 0; n < HOTL_WRITES_PER_DAY; n++)
        expect(s.takeHotlSlot(earlier, 10, HOTL_WRITES_PER_DAY)).toBe(true);
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
    });
    expect((await actionRows())[0]).toMatchObject({ route: 'drop', detail: 'deferred:daily_cap' });
  });

  it('never acts on a verdict whose reads failed or were clipped (security review of #178, r4)', async () => {
    actOk = true;
    const script = [
      toolUse(0, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'issue', number: 7 },
      }),
      toolUse(1, 'issue', { repo: REPO, number: 7 }),
      // Not in the fake broker's data: "read failed".
      toolUse(2, 'pull', { repo: REPO, number: 99 }),
      answer(3, verdict),
      answer(4, { proposals: [] }),
    ];
    await inAgent([issue], script, async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
    });
    expect((await actionRows())[0]).toMatchObject({
      route: 'approval',
      detail: 'approval requested',
    });
  });

  it('raises a verdict short of high confidence to a human in code', async () => {
    const unsure = { ...verdict, confidence: 'medium', uncertainBecause: ['scope_judgment'] };
    const script = [
      toolUse(0, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'issue', number: 7 },
      }),
      toolUse(1, 'issue', { repo: REPO, number: 7 }),
      answer(2, unsure),
      answer(3, { proposals: [] }),
    ];
    await inAgent([issue], script, (agent) => agent.review({ kind: 'manual' }, NOW));
    const [v] = await rows();
    // Stored as routed: the model said false, code raised it.
    expect(v).toMatchObject({ confidence: 'medium', needs_human: 1 });
    const [a] = await actionRows();
    expect(a).toMatchObject({ route: 'approval', detail: 'approval requested' });
  });

  it('keeps a close backed by a merged PR that names the issue (pull is readable for evidence)', async () => {
    extraReads = {
      timeline: [
        {
          event: 'cross-referenced',
          created_at: '2026-11-01T09:00:00Z',
          source: {
            issue: {
              number: 12,
              pull_request: {},
              repository: { full_name: REPO },
            },
          },
        },
      ],
      pull: {
        number: 12,
        title: 'Add the refresh token note',
        body: 'Fixes #7',
        merged_at: '2026-11-02T09:00:00Z',
      },
    };
    const close = {
      ...verdict,
      state: 'close',
      actions: [
        {
          type: 'issue.close',
          repo: REPO,
          issue: 7,
          body: 'Done in #12, thanks!',
          stateReason: 'completed',
        },
      ],
      evidence: [{ type: 'merged_pr', ref: '#12' }],
    };
    const script = [
      toolUse(0, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'issue', number: 7 },
      }),
      toolUse(1, 'issue', { repo: REPO, number: 7 }),
      answer(2, close),
      answer(3, { proposals: [] }),
    ];
    await inAgent([issue], script, (agent) => agent.review({ kind: 'manual' }, NOW));
    const [a] = await actionRows();
    expect(a).toMatchObject({ route: 'approval', detail: 'approval requested' });
  });

  it('reviews a settled community pull request as kind pull: the full-review label acts, the comment waits (#132 v2, ADR 0030)', async () => {
    const pr = {
      number: 12,
      title: 'Update the SRI section',
      body: 'Part of #7',
      html_url: `https://github.com/${REPO}/pull/12`,
      state: 'open',
      draft: false,
      user: { login: 'contributor', type: 'User' },
      author_association: 'CONTRIBUTOR',
      labels: [],
      assignees: [],
      comments: 0,
      created_at: '2026-10-01T10:00:00Z',
      updated_at: '2026-10-05T10:00:00Z',
      head: { sha: 'c'.repeat(40) },
    };
    extraReads = { pulls: [pr], pull: pr, pull_reviews: [] };
    const label = {
      target: { repo: REPO, kind: 'pull', number: 12 },
      actions: [
        { type: 'issue.label.add', repo: REPO, issue: 12, labels: ['custodes_cheatsheet_review'] },
        // Comments on a pull request use issue.comment (pr.comment is retired: review of #180).
        { type: 'issue.comment', repo: REPO, issue: 12, body: 'Thanks, a review is on its way.' },
      ],
      evidence: [],
      reason: 'No maintainer has reviewed it yet.',
      needsHuman: false,
      state: 'needs_full_review',
      confidence: 'high',
      uncertainBecause: [],
    };
    const script = [
      toolUse(0, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'pull', number: 12 },
      }),
      toolUse(1, 'pull', { repo: REPO, number: 12 }),
      answer(2, label),
      answer(3, { proposals: [] }),
    ];
    await inAgent([], script, async (agent, calls) => {
      expect(await agent.review({ kind: 'manual' }, NOW)).toMatchObject({ ok: true, selected: 1 });
      expect(calls.reads).toContain('pulls');
      // The full-review label is HOTL (ADR 0030): one direct write.
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
    });
    const [v] = await rows();
    expect(v).toMatchObject({ issue: 12, status: 'ok', state: 'needs_full_review' });
    const acts = await actionRows();
    expect(acts).toHaveLength(2);
    const byType = (t: string) =>
      acts.find((a) => (JSON.parse(String(a['action'])) as { type: string }).type === t);
    expect(byType('issue.label.add')).toMatchObject({ route: 'act' });
    // A comment on a pull request stays in the digest (#207).
    expect(byType('issue.comment')).toMatchObject({
      route: 'approval',
      detail: 'approval requested',
    });
  });

  /** A settled community PR, a needs_full_review verdict asking only for the full-review label. */
  const fullReviewCase = () => {
    const pr = {
      number: 12,
      title: 'Update the SRI section',
      body: 'Part of #7',
      html_url: `https://github.com/${REPO}/pull/12`,
      state: 'open',
      draft: false,
      user: { login: 'contributor', type: 'User' },
      author_association: 'CONTRIBUTOR',
      labels: [],
      assignees: [],
      comments: 0,
      created_at: '2026-10-01T10:00:00Z',
      updated_at: '2026-10-05T10:00:00Z',
      head: { sha: 'c'.repeat(40) },
    };
    extraReads = { pulls: [pr], pull: pr, pull_reviews: [] };
    const target = { repo: REPO, kind: 'pull' as const, number: 12 };
    const add = {
      type: 'issue.label.add' as const,
      repo: REPO,
      issue: 12,
      labels: ['custodes_cheatsheet_review'],
    };
    const v = {
      target,
      actions: [add],
      evidence: [],
      reason: 'A new cheat sheet update with no maintainer review yet.',
      needsHuman: false,
      state: 'needs_full_review',
      confidence: 'high',
      uncertainBecause: [],
    };
    const script = [
      toolUse(0, 'delegate', { role: 'item-review', target }),
      toolUse(1, 'pull', { repo: REPO, number: 12 }),
      answer(2, v),
      answer(3, { proposals: [] }),
    ];
    const earlier = async (detail: string, daysAgo: number) => {
      const store = new (await import('../src/agents/backlog-review/store.js')).VerdictStore(DB());
      await store.record(
        {
          rootRunId: 'root',
          runId: 'earlier',
          target,
          ok: true,
          output: v as unknown as BacklogVerdict,
          outcomes: [
            {
              runId: 'earlier',
              target,
              action: 'issue.label.add',
              brokerAction: add,
              route: 'act',
              detail,
            },
          ],
        },
        {
          issueUpdatedAt: '2026-10-01T00:00:00Z',
          agentVersion: '0.5.0',
          now: new Date(NOW.getTime() - daysAgo * 86_400_000),
        },
      );
    };
    return { script, earlier };
  };

  it('approves CI first and adds the full-review label at the next run, with no model call (ADR 0032)', async () => {
    actOk = true;
    const { script } = fullReviewCase();
    const v = JSON.parse((script[2] as { content: { text: string }[] }).content[0]!.text) as {
      actions: unknown[];
    };
    const ci = { type: 'pr.ci.approve', repo: REPO, pull: 12, headSha: 'c'.repeat(40) };
    const withCi = [
      script[0],
      script[1],
      answer(2, { ...v, actions: [...v.actions, ci] }),
      script[3],
    ];
    await inAgent([], withCi, async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      // One direct write: the CI approval; no approval request.
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      expect(calls.approvals).toEqual([]);
    });
    const types = async () =>
      (await actionRows()).map((a) => [
        (JSON.parse(a['action'] as string) as { type: string }).type,
        a['route'],
        a['detail'],
      ]);
    expect(await types()).toEqual([
      ['issue.label.add', 'drop', 'deferred:next_run'],
      ['pr.ci.approve', 'act', 'ok'],
    ]);
    const later = new Date(NOW.getTime() + 3_600_000);
    await inAgent([], [], async (agent, calls, model) => {
      await agent.review({ kind: 'manual' }, later);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      expect(model.calls).toBe(0);
    });
    expect(await types()).toEqual([
      ['issue.label.add', 'act', 'ok'],
      ['pr.ci.approve', 'act', 'ok'],
    ]);
  });

  it('keeps a due deferred action of an item that already wrote in this run for the next run', async () => {
    actOk = true;
    const { script } = fullReviewCase();
    const v = JSON.parse((script[2] as { content: { text: string }[] }).content[0]!.text) as {
      actions: unknown[];
    };
    const ci = { type: 'pr.ci.approve', repo: REPO, pull: 12, headSha: 'c'.repeat(40) };
    const withCi = [
      script[0],
      script[1],
      answer(2, { ...v, actions: [...v.actions, ci] }),
      script[3],
    ];
    // The day's CI approvals are used up: the CI approval defers (daily_cap), the label too (next_run).
    await inAgent([], withCi, async (agent, calls) => {
      const sql = (agent as unknown as Internals).sql.bind(agent);
      const at = new Date(NOW.getTime() - 3_600_000).toISOString();
      for (let i = 0; i < 10; i++)
        sql`INSERT INTO hotl_marks (issue, type, at) VALUES (${99}, ${'pr.ci.approve'}, ${at})`;
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
    });
    expect((await actionRows()).map((a) => a['detail'])).toEqual([
      'deferred:next_run',
      'deferred:daily_cap',
    ]);
    // A day later both are due: one writes, the other waits for the next run.
    const second = new Date(NOW.getTime() + 25 * 3_600_000);
    const wroteAt = new Date(second.getTime() + 1_000);
    await inAgent(
      [],
      [],
      async (agent, calls, model) => {
        await agent.review({ kind: 'manual' }, second);
        expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
        expect(model.calls).toBe(0);
        const left = new DeferredStore(
          (agent as unknown as Internals).sql.bind(agent) as SqlTag,
        ).all();
        expect(left).toHaveLength(1);
      },
      { clock: wroteAt },
    );
    // The write changed the pull request's updated_at; the kept action still runs.
    const pr = {
      ...(extraReads['pull'] as Record<string, unknown>),
      updated_at: wroteAt.toISOString(),
    };
    extraReads = { pulls: [pr], pull: pr, pull_reviews: [] };
    await inAgent([], [], async (agent, calls, model) => {
      await agent.review({ kind: 'manual' }, new Date(second.getTime() + 3_600_000));
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      expect(model.calls).toBe(0);
    });
    expect((await actionRows()).map((a) => [a['route'], a['detail']])).toEqual([
      ['act', 'ok'],
      ['act', 'ok'],
    ]);
  });

  it('holds the add while another pull request carries the label from the last hour (option D)', async () => {
    actOk = true;
    const { script } = fullReviewCase();
    const running = {
      ...(extraReads['pull'] as Record<string, unknown>),
      number: 13,
      labels: [{ name: 'custodes_cheatsheet_review' }],
      updated_at: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
    };
    extraReads = { ...extraReads, pulls: [...(extraReads['pulls'] as unknown[]), running] };
    await inAgent([], script, async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
    });
    // Deferred to the next run: no cooldown starts.
    expect((await actionRows()).at(-1)).toMatchObject({
      route: 'drop',
      detail: 'deferred:review_running',
    });
  });

  it('adds the full-review label to one pull request per run (option D)', async () => {
    actOk = true;
    const { script } = fullReviewCase();
    const pr12 = extraReads['pull'] as Record<string, unknown>;
    const pr13 = { ...pr12, number: 13, html_url: `https://github.com/${REPO}/pull/13` };
    extraReads = { ...extraReads, pulls: [pr12, pr13], pullByNumber: { 12: pr12, 13: pr13 } };
    const v12 = JSON.parse(
      (script[2] as { content: { text: string }[] }).content[0]!.text,
    ) as Record<string, unknown>;
    const t13 = { repo: REPO, kind: 'pull' as const, number: 13 };
    const v13 = {
      ...v12,
      target: t13,
      actions: [
        { type: 'issue.label.add', repo: REPO, issue: 13, labels: ['custodes_cheatsheet_review'] },
      ],
    };
    const two = [
      script[0],
      script[1],
      script[2],
      toolUse(4, 'delegate', { role: 'item-review', target: t13 }),
      toolUse(5, 'pull', { repo: REPO, number: 13 }),
      answer(6, v13),
      answer(7, { proposals: [] }),
    ];
    await inAgent([], two, async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
    });
    const routes = (await actionRows()).map((a) => a['route']);
    // The second add waits for the next run (run_cap).
    expect(routes.sort()).toEqual(['act', 'drop']);
    expect((await actionRows()).find((a) => a['route'] === 'drop')).toMatchObject({
      detail: 'deferred:run_cap',
    });
  });

  it('leaves no cooldown mark after the broker refused the add, so the next re-review acts (ADR 0030, P2)', async () => {
    // The fake broker refuses every write with policy_denied (a cap) on the first run.
    actOk = false;
    const { script } = fullReviewCase();
    const later = new Date(NOW.getTime() + 73 * 3_600_000);
    await inAgent([], [...script, ...script], async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
      actOk = true;
      await agent.review({ kind: 'manual' }, later);
      expect(calls.writes).toEqual([
        'https://broker.internal/v1/act',
        'https://broker.internal/v1/act',
      ]);
    });
  });

  it('a supervisor hold in enforce writes nothing, mails the operator and leaves no cooldown (ADR 0031)', async () => {
    actOk = true;
    mail.sent = [];
    const { script } = fullReviewCase();
    const later = new Date(NOW.getTime() + 73 * 3_600_000);
    await inAgent([], [...script, ...script], async (agent, calls) => {
      (agent as unknown as { supervision: () => unknown }).supervision = () => ({
        mode: 'enforce',
        charter: 'test',
        judge: { judge: () => Promise.resolve({ within: 0.1, follows: 0.1 }) },
      });
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
      expect(mail.sent.some((m) => m.subject.startsWith('Custodes supervisor stop'))).toBe(true);
      // Only the item's run is killed, never the hourly tree.
      const runs = (agent as unknown as Internals)
        .sql`SELECT parent_run_id, killed FROM runtime_runs` as {
        parent_run_id: string | null;
        killed: number;
      }[];
      expect(runs.find((r) => r.parent_run_id === null)?.killed).toBe(0);
      expect(runs.find((r) => r.parent_run_id !== null)?.killed).toBe(1);
      // The next re-review acts: the hold started no cooldown.
      passSupervisor(agent);
      await agent.review({ kind: 'manual' }, later);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
    });
  });

  it('asks for no second full review of a pull request within 7 days (ADR 0030)', async () => {
    actOk = true;
    const { script, earlier } = fullReviewCase();
    await earlier('ok', 2);
    await inAgent([], script, async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
    });
    expect((await actionRows()).at(-1)).toMatchObject({
      route: 'drop',
      detail: 'deferred:cooldown',
    });
  });

  it('asks again at the next re-review when the broker refused the add by a cap (ADR 0030, P2)', async () => {
    actOk = true;
    const { script, earlier } = fullReviewCase();
    await earlier('policy_denied', 3);
    await inAgent([], script, async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual(['https://broker.internal/v1/act']);
    });
    expect((await actionRows()).at(-1)).toMatchObject({ route: 'act' });
  });

  it('refuses a pull request delegated as an issue: the kind code selected holds (#132 v2)', async () => {
    const pr = {
      number: 12,
      title: 'Update the SRI section',
      html_url: `https://github.com/${REPO}/pull/12`,
      state: 'open',
      draft: false,
      user: { login: 'contributor', type: 'User' },
      author_association: 'CONTRIBUTOR',
      labels: [],
      created_at: '2026-10-01T10:00:00Z',
      updated_at: '2026-10-05T10:00:00Z',
      head: { sha: 'c'.repeat(40) },
    };
    extraReads = { pulls: [pr] };
    const script = [
      toolUse(0, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'issue', number: 12 },
      }),
      answer(1, { proposals: [] }),
    ];
    await inAgent([], script, async (agent, _calls, model) => {
      await agent.review({ kind: 'manual' }, NOW);
      // Only the orchestrator's two calls: no child ran for the wrong kind.
      expect(model.calls).toBe(2);
    });
    expect(await rows()).toEqual([]);
  });

  it('may read what the dispatcher evidence check reads for issue.close (timeline and pull)', () => {
    // brokerEvidence reads the timeline and each cross-referenced pull request through the broker:
    // without both in the read policy every close would be dropped as unreadable.
    expect(POLICY.reads['backlog-review']?.resources).toEqual(
      expect.arrayContaining(['timeline', 'pull']),
    );
    // The `pull` tool also reads the PR's comments and reviews: without them every PR read fails.
    expect(POLICY.reads['backlog-review']?.resources).toEqual(
      expect.arrayContaining(['comments', 'pull_reviews']),
    );
  });

  it('writes no row for a child halted mid-run, so the issue stays due (security review r2 of #168, L1)', async () => {
    const script = [
      toolUse(0, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'issue', number: 7 },
      }),
      // The child's first round, then the operator halts the agent before its next round.
      async () => {
        await testKillSwitch().halt('backlog-review', 'test', 'tester');
        return toolUse(1, 'issue', { repo: REPO, number: 7 });
      },
      answer(2, verdict),
    ];
    await inAgent([issue], script, async (agent, _calls, model) => {
      await agent.review({ kind: 'manual' }, NOW);
      // The halt step ran: the child made its first model call and was stopped before the next.
      expect(model.calls).toBe(2);
    });
    expect(await rows()).toEqual([]);
  });

  it('records a guardrail-blocked child as a stopped row, without the fallback model (ADR 0028, #136)', async () => {
    const urls: string[] = [];
    let openrouter = 0;
    const fetchImpl = ((u: unknown) => {
      const url = String(u);
      urls.push(url);
      if (!url.includes('/openrouter/'))
        return Promise.resolve(new Response('no', { status: 500 }));
      openrouter++;
      // The root delegates, the child's first call is blocked, the root then ends.
      if (openrouter === 2)
        return Promise.resolve(
          new Response(JSON.stringify({ success: false, error: [{ code: 2017, message: 'x' }] }), {
            status: 424,
          }),
        );
      const step =
        openrouter === 1
          ? toolUse(0, 'delegate', {
              role: 'item-review',
              target: { repo: REPO, kind: 'issue', number: 7 },
            })
          : answer(3, { proposals: [] });
      return Promise.resolve(Response.json(asChatCompletion(step)));
    }) as typeof fetch;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await inAgent([issue], [], async (agent, calls) => {
      (agent as unknown as { modelFetch: typeof fetch }).modelFetch = fetchImpl;
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.writes).toEqual([]);
    });
    // No call went to the fallback model: the block is the text's, not the provider's.
    expect(urls.filter((u) => u.includes('/anthropic/'))).toEqual([]);
    const [v] = await rows();
    expect(v).toMatchObject({ issue: 7, status: 'stopped', stop: 'guardrail_blocked' });
  });

  it('falls back to Sonnet through AI Gateway when OpenRouter fails, records the verdict and acts on nothing (#132, #178)', async () => {
    actOk = true;
    const script = [
      toolUse(0, 'delegate', {
        role: 'item-review',
        target: { repo: REPO, kind: 'issue', number: 7 },
      }),
      toolUse(1, 'issue', { repo: REPO, number: 7 }),
      answer(2, verdict),
      answer(3, { proposals: [] }),
    ];
    const urls: string[] = [];
    let n = 0;
    const fetchImpl = ((u: unknown) => {
      const url = String(u);
      urls.push(url);
      if (url.includes('/openrouter/'))
        return Promise.resolve(new Response('{"error":{"code":503}}', { status: 503 }));
      return Promise.resolve(Response.json(script[n++]));
    }) as typeof fetch;
    await inAgent([issue], [], async (agent, calls) => {
      (agent as unknown as { modelFetch: typeof fetch }).modelFetch = fetchImpl;
      expect(await agent.review({ kind: 'manual' }, NOW)).toMatchObject({ ok: true, selected: 1 });
      // The unevaluated fallback answered: the status ping goes to the digest, not the broker.
      expect(calls.writes).toEqual([]);
    });
    // Every call tried the primary first, then answered from Sonnet.
    expect(urls.filter((u) => u.includes('/openrouter/'))).toHaveLength(4);
    expect(urls.filter((u) => u.includes('/anthropic/'))).toHaveLength(4);
    const [v] = await rows();
    expect(v).toMatchObject({ issue: 7, status: 'ok', state: 'waiting_author' });
    // live 'approval': held by the fallback gate, not by a cap ('act').
    expect((await actionRows())[0]).toMatchObject({
      route: 'approval',
      detail: 'approval requested',
    });
  });

  it('lists open issues from 2000, not the epoch: GitHub returns nothing for since=1970 (first OWASP run)', async () => {
    const sinces: string[] = [];
    const broker = withHaltState({
      fetch: (url: string, init: RequestInit) => {
        const req = JSON.parse(init.body as string) as {
          resource: string;
          query?: { since?: string };
        };
        if (req.resource === 'issues') sinces.push(req.query?.since ?? '');
        return Response.json({ ok: true, data: [] });
      },
    });
    const stub = await getAgentByName(testEnv.BacklogReviewAgent!, SANDBOX_INSTANCE);
    await runInDurableObject(stub, async (agent: BacklogReviewAgent) => {
      const i = agent as unknown as Internals;
      const original = i.env;
      i.env = Object.create(original, { BROKER: { value: broker } }) as AgentsEnv;
      try {
        await agent.review({ kind: 'manual' }, NOW);
      } finally {
        i.env = original;
      }
    });
    expect(sinces).toEqual([LIST_FROM]);
    expect(LIST_FROM.startsWith('1970')).toBe(false);
  });

  it('keeps the orchestrator batch below the runtime cap, in the prompt and the task (first OWASP run)', () => {
    expect(DELEGATE_BATCH).toBeLessThanOrEqual(MAX_CALLS_PER_ROUND);
    expect(backlogAgents(REPO).root.prompt).toContain(`at most ${String(DELEGATE_BATCH)}`);
  });

  it('maps a refused approval request to its enum, never the broker text (ADR 0032)', () => {
    expect(approvalAskFailure(403, 'too many pending approvals')).toBe('pending_cap');
    expect(approvalAskFailure(403, 'too many approval requests this hour')).toBe('rate');
    expect(approvalAskFailure(403, 'stale: the target changed since the proposal')).toBe('stale');
    expect(approvalAskFailure(502)).toBe('broker_down');
    expect(approvalAskFailure(0, 'supervisor_hold')).toBe('supervisor_hold');
    expect(approvalAskFailure(403, 'issue.comment: mentions a stranger')).toBe('refused');
  });

  it('raises to a human below high confidence, on any doubt, or for an unknown state', () => {
    expect(raisesToHuman(verdict)).toBe(false);
    expect(raisesToHuman({ ...verdict, confidence: 'medium' })).toBe(true);
    expect(raisesToHuman({ ...verdict, uncertainBecause: ['possible_injection'] })).toBe(true);
    expect(raisesToHuman({ ...verdict, state: 'unknown' })).toBe(true);
  });

  it('skips an issue whose last verdict is recent and unchanged', async () => {
    await DB()
      .prepare(
        `INSERT INTO verdicts (repo, issue, issue_updated_at, at, status, root_run_id, run_id, agent_version)
         VALUES (?, 7, ?, ?, 'ok', 'r', 'r', '0.1.0')`,
      )
      .bind(REPO, issue.updated_at, new Date(NOW.getTime() - 3_600_000).toISOString())
      .run();
    await inAgent([issue], [], async (agent, _calls, model) => {
      expect(await agent.review({ kind: 'manual' }, NOW)).toMatchObject({ selected: 0 });
      expect(model.calls).toBe(0);
    });
  });
});

describe('OPERATOR_LOGIN', () => {
  it('is the account operator-preferences.md names (#179)', async () => {
    const { OPERATOR_LOGIN } = await import('../src/agents/backlog-review/bundle.js');
    const prefs = (await import('../src/agents/backlog-review/context/operator-preferences.md'))
      .default;
    expect(prefs).toContain(`\`${OPERATOR_LOGIN}\``);
  });
});

describe('VerdictStore (D1)', () => {
  const store = async () =>
    new (await import('../src/agents/backlog-review/store.js')).VerdictStore(DB());
  const h = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
  const base = { rootRunId: 'root', target: { repo: REPO, kind: 'issue' as const, number: 7 } };

  it('takes the newest row per issue, a stopped one included, for the selector', async () => {
    const s = await store();
    await s.record(
      { ...base, runId: 'a', ok: true, output: verdict, outcomes: [] },
      { issueUpdatedAt: 'old', agentVersion: '0.1.0', now: h(100) },
    );
    await s.record(
      { ...base, runId: 'b', ok: false, stop: 'budget', rounds: 3 },
      { issueUpdatedAt: issue.updated_at, agentVersion: '0.1.0', now: h(1) },
    );
    expect((await s.lastVerdicts(REPO)).get(7)).toEqual({
      issueUpdatedAt: issue.updated_at,
      at: h(1).toISOString(),
    });
    // The stopped run counts: the unchanged issue is not due again for 72 hours.
    await inAgent([issue], [], async (agent, _c, model) => {
      expect(await agent.review({ kind: 'manual' }, NOW)).toMatchObject({ selected: 0 });
      expect(model.calls).toBe(0);
    });
  });

  it('deletes rows older than 90 days with their actions, and keeps the rest', async () => {
    const s = await store();
    const outcome = {
      runId: 'old',
      target: base.target,
      action: 'issue.comment' as const,
      brokerAction: verdict.actions[0]!,
      route: 'digest' as const,
      detail: 'digest',
    };
    await s.record(
      { ...base, runId: 'old', ok: true, output: verdict, outcomes: [outcome] },
      { issueUpdatedAt: 'x', agentVersion: '0.1.0', now: h(91 * 24) },
    );
    await s.record(
      {
        ...base,
        runId: 'new',
        ok: true,
        output: verdict,
        outcomes: [{ ...outcome, runId: 'new' }],
      },
      { issueUpdatedAt: 'x', agentVersion: '0.1.0', now: h(1) },
    );
    await s.prune(NOW);
    expect((await rows()).map((r) => r['run_id'])).toEqual(['new']);
    expect(await actionRows()).toHaveLength(1);
  });

  it('keeps token-shaped text out of D1 (canary)', async () => {
    const s = await store();
    const token = `ghp_${'a'.repeat(36)}`;
    const leaky = {
      ...verdict,
      reason: `The thread pasted ${token} by mistake.`,
      actions: [
        { type: 'issue.comment' as const, repo: REPO, issue: 7, body: `Please revoke ${token}.` },
      ],
    };
    await s.record(
      {
        ...base,
        runId: 'canary',
        ok: true,
        output: leaky,
        outcomes: [
          {
            runId: 'canary',
            target: base.target,
            action: 'issue.comment',
            brokerAction: leaky.actions[0]!,
            route: 'digest',
            detail: 'digest',
          },
        ],
      },
      { issueUpdatedAt: 'x', agentVersion: '0.1.0', now: NOW },
    );
    expect(JSON.stringify(await rows())).not.toContain(token);
    expect(JSON.stringify(await actionRows())).not.toContain(token);
  });
});

describe('summary e-mail (#132 cutover)', () => {
  const store = async () =>
    new (await import('../src/agents/backlog-review/store.js')).VerdictStore(DB());
  const actRow = (runId: string, route: 'act' | 'digest' = 'act') => ({
    rootRunId: 'root',
    runId,
    target: verdict.target,
    ok: true as const,
    output: {
      ...verdict,
      reason: 'See <script>alert(1)</script> at https://evil.example/x and ping @someone.',
    },
    outcomes: [
      {
        runId,
        target: verdict.target,
        action: 'issue.comment' as const,
        brokerAction: verdict.actions[0]!,
        route,
        detail: route === 'act' ? 'ok' : 'digest',
      },
    ],
  });
  const ctx = { issueUpdatedAt: issue.updated_at, agentVersion: '0.4.0', now: NOW };
  const reported = async () =>
    (await DB().prepare("SELECT reported_at FROM verdict_actions WHERE route = 'act'").all())
      .results;

  it('carries a HOTL action over a failed send, then reports it once', async () => {
    await (await store()).record(actRow('a'), ctx);
    await inAgent([], [], async (agent) => {
      mail.fail = true;
      expect(await agent.summary(NOW, true)).toMatchObject({ ok: false });
      expect(await reported()).toEqual([{ reported_at: null }]);
      mail.fail = false;
      expect(await agent.summary(NOW, true)).toMatchObject({
        ok: true,
        detail: 'sent 1 action(s)',
      });
      expect(await reported()).toEqual([{ reported_at: NOW.toISOString() }]);
      // Reported once: the next summary has nothing new and nothing waiting.
      expect(await agent.summary(NOW, true)).toMatchObject({ detail: 'nothing to report' });
    });
    expect(mail.sent).toHaveLength(1);
    const [m] = mail.sent;
    expect(m?.subject).toBe(
      `[custodes] backlog-review ${REPO}: 1 done, 0 waiting for your approval`,
    );
    expect(m?.html).toContain(`href="https://github.com/${REPO}/issues/7"`);
    // Model text: escaped, links removed, a mention stays plain text.
    expect(m?.html).toContain('&lt;script&gt;');
    expect(m?.html).not.toContain('<script>');
    expect(m?.html).not.toContain('evil.example');
    // The issue link and the configured stop link (#211), nothing from model text.
    expect(m?.html.match(/href="/g)).toHaveLength(2);
    expect(m?.html).toContain('href="https://custodes.work/admin/kill-switch/page"');
    expect(
      m?.text.trimEnd().endsWith('Stop agents: https://custodes.work/admin/kill-switch/page'),
    ).toBe(true);
  });

  it('lists an approval with its link once, after a successful send, and counts a refused one (ADR 0032)', async () => {
    const unsure = { ...verdict, confidence: 'medium', uncertainBecause: ['scope_judgment'] };
    await inAgent([issue], itemScript(unsure), async (agent, calls) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(calls.approvals).toHaveLength(1);
      mail.fail = true;
      expect(await agent.summary(NOW, true)).toMatchObject({ ok: false });
      mail.fail = false;
      expect(await agent.summary(NOW, true)).toMatchObject({ ok: true });
      // Listed once: the next summary has nothing new.
      expect(await agent.summary(NOW, true)).toMatchObject({ detail: 'nothing to report' });
    });
    expect(mail.sent).toHaveLength(1);
    const m = mail.sent[0];
    expect(m?.subject).toBe(
      `[custodes] backlog-review ${REPO}: 0 done, 1 waiting for your approval`,
    );
    expect(m?.text).toContain('#7 waiting_author: issue.comment');
    const links = [...(m?.html ?? '').matchAll(/href="([^"]*)"/g)].map((x) => x[1]);
    expect(links).toEqual([
      `https://github.com/${REPO}/issues/7`,
      expect.stringMatching(
        new RegExp(
          `^https://custodes\\.work/admin/approvals/link/[0-9a-f-]{36}\\.1764417600\\.${TOKEN_MAC}$`,
        ),
      ),
      'https://custodes.work/admin/kill-switch/page',
    ]);
  });

  it('counts an approval the broker refused under "Approvals not created", once', async () => {
    approvalError = 'too many pending approvals';
    const unsure = { ...verdict, confidence: 'medium', uncertainBecause: ['scope_judgment'] };
    await inAgent([issue], itemScript(unsure), async (agent) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(await agent.summary(NOW, true)).toMatchObject({ ok: true });
      expect(await agent.summary(NOW, true)).toMatchObject({ detail: 'nothing to report' });
    });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]?.text).toContain('Approvals not created: pending_cap 1');
  });

  it('counts a link past its expiry as no longer pending, whatever was decided', async () => {
    const unsure = { ...verdict, confidence: 'medium', uncertainBecause: ['scope_judgment'] };
    await inAgent([issue], itemScript(unsure), async (agent) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(await agent.summary(NOW, true)).toMatchObject({ ok: true });
      // The link expires 2026-11-29T12:00Z; this agent cannot see whether it was approved.
      expect(await agent.summary(new Date('2026-11-30T12:00:00Z'), true)).toMatchObject({
        ok: true,
      });
    });
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[0]?.text).not.toContain('Links no longer pending');
    expect(mail.sent[1]?.text).toContain(
      'Links no longer pending (approved, rejected or expired): 1',
    );
  });

  it('sends the 07:00 heartbeat on a quiet day, with the last run time, but not at 16:00', async () => {
    // 06:00 UTC in November is 07:00 in Warsaw; 15:00 UTC is 16:00.
    await inAgent([], [], async (agent) => {
      await agent.review({ kind: 'manual' }, NOW);
      expect(await agent.summary(new Date('2026-11-27T15:00:00Z'))).toMatchObject({
        detail: 'nothing to report',
      });
      expect(await agent.summary(new Date('2026-11-27T06:00:00Z'))).toMatchObject({ ok: true });
    });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]?.text).toContain(
      'Last run: 2026-11-26 12:00 UTC · approval links not expired: 0',
    );
  });

  it('sends nothing when nothing happened and nothing waits, outside the hours, or while halted', async () => {
    await inAgent([], [], async (agent) => {
      expect(await agent.summary(NOW, true)).toMatchObject({ detail: 'nothing to report' });
      // 12:00 UTC in November is 13:00 in Warsaw.
      expect(await agent.summary(NOW)).toMatchObject({ detail: 'not the hour' });
    });
    await (await store()).record(actRow('h'), ctx);
    await testKillSwitch().halt('backlog-review', 'test', 'tester');
    await inAgent([], [], async (agent) => {
      expect(await agent.summary(NOW, true)).toMatchObject({ ok: false });
    });
    expect(mail.sent).toEqual([]);
    expect(await reported()).toEqual([{ reported_at: null }]);
  });
});

describe('lookWhy (ADR 0032)', () => {
  const HEAD = 'a'.repeat(40);
  const pullVerdict: BacklogVerdict = {
    ...verdict,
    target: { repo: REPO, kind: 'pull', number: 12 },
    actions: [],
    state: 'needs_rereview',
  };
  const reads = (over: Record<string, unknown> = {}) => {
    const data: Record<string, unknown> = {
      pull: { head: { sha: HEAD } },
      pull_runs: {
        workflow_runs: [{ head_sha: HEAD, status: 'completed', conclusion: 'action_required' }],
      },
      pull_files: [{ filename: 'cheatsheets/A.md' }, { filename: 'scripts/x.py' }],
      pull_reviews: [{ user: { login: 'mackowski' }, state: 'APPROVED', commit_id: HEAD }],
      ...over,
    };
    const read: Parameters<typeof lookWhy>[2] = (req) =>
      Promise.resolve(
        data[req.resource] === null
          ? { ok: false as const, reason: 'x' }
          : {
              ok: true as const,
              data:
                Array.isArray(data[req.resource]) && (req.query.page ?? 1) > 1
                  ? []
                  : data[req.resource],
            },
      );
    return read;
  };

  it('confirms ci_not_markdown only with held runs and a file that is not Markdown', async () => {
    const v = { ...pullVerdict, byHand: 'ci_not_markdown' as const };
    expect(await lookWhy(v, [], reads())).toBe('by_hand:ci_not_markdown');
    expect(await lookWhy(v, [], reads({ pull_files: [{ filename: 'cheatsheets/A.md' }] }))).toBe(
      'by_hand_unconfirmed',
    );
    expect(await lookWhy(v, [], reads({ pull_runs: { workflow_runs: [] } }))).toBe(
      'by_hand_unconfirmed',
    );
    expect(await lookWhy(v, [], reads({ pull_files: null }))).toBe('by_hand_unconfirmed');
    // An issue has no CI: never confirmed.
    expect(await lookWhy({ ...v, target: { ...v.target, kind: 'issue' } }, [], reads())).toBe(
      'by_hand_unconfirmed',
    );
  });
  it("confirms already_approved only with the operator's approval at the head", async () => {
    const v = {
      ...pullVerdict,
      state: 'ready_to_merge' as const,
      byHand: 'already_approved' as const,
    };
    expect(await lookWhy(v, [], reads())).toBe('by_hand:already_approved');
    expect(
      await lookWhy(
        v,
        [],
        reads({
          pull_reviews: [{ user: { login: 'jmanico' }, state: 'APPROVED', commit_id: HEAD }],
        }),
      ),
    ).toBe('by_hand_unconfirmed');
  });
  it('lists a needsHuman or ready_to_merge verdict whose actions all dropped, not one with a proposal', async () => {
    const v = { ...pullVerdict, needsHuman: true };
    expect(await lookWhy(v, [{ route: 'drop' }], reads())).toBe('no_proposal');
    expect(await lookWhy({ ...pullVerdict, state: 'ready_to_merge' }, [], reads())).toBe(
      'no_proposal',
    );
    expect(await lookWhy(v, [{ route: 'approval' }], reads())).toBeUndefined();
    expect(await lookWhy(v, [{ route: 'defer' }], reads())).toBeUndefined();
    expect(await lookWhy(pullVerdict, [], reads())).toBeUndefined();
  });
});
