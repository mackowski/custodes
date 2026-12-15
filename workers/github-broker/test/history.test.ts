import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { KillSwitch, signRequest } from '@custodes/core';
import {
  AgentKeys,
  BrokerReadRequest,
  CONTENTS_MAX_BYTES,
  HISTORY_PAGE,
  HistoryResponse,
  type BrokerRequest,
  type CallerName,
} from '@custodes/schema';
import { callerApp } from '../src/index.js';
import { read, textFile } from '../src/read.js';
import { ApprovalStore } from '../src/store.js';

const KID = 'self-improvement-20261210-a1b2c3d4';
const PR_GATE_KID = 'pr-gate-20261210-a1b2c3d4';
let priv: CryptoKey;
let prGatePriv: CryptoKey;
let keys: AgentKeys;

beforeAll(async () => {
  const gen = async () =>
    (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
  const a = await gen();
  const b = await gen();
  priv = a.privateKey;
  prGatePriv = b.privateKey;
  const x = async (k: CryptoKey) => ((await crypto.subtle.exportKey('jwk', k)) as { x: string }).x;
  keys = AgentKeys.parse({
    version: 1,
    callers: {
      'custodes-self-improvement': [{ kid: KID, x: await x(a.publicKey), addedAt: '2026-12-10' }],
      'custodes-pr-gate': [{ kid: PR_GATE_KID, x: await x(b.publicKey), addedAt: '2026-12-10' }],
    },
  });
});

async function call(
  payload: unknown,
  opts: { caller?: CallerName; unsigned?: boolean } = {},
): Promise<Response> {
  const path = '/v1/history';
  const body = JSON.stringify(payload);
  const caller = opts.caller ?? 'custodes-self-improvement';
  const headers = opts.unsigned
    ? {}
    : await signRequest(
        caller === 'custodes-pr-gate' ? prGatePriv : priv,
        caller === 'custodes-pr-gate' ? PR_GATE_KID : KID,
        { method: 'POST', path, body },
      );
  return callerApp(caller, keys).request(
    path,
    { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body },
    env,
  );
}

/** Audit rows written straight into D1: only the columns history reads matter. */
async function auditRow(id: string, ts: string, agentId: string, action: object, extra = {}) {
  await env.AUDIT.prepare(
    `INSERT INTO audit (id, ts, agent_id, agent_version, run_id, decision, action_type, repo, action_hash, key_id, record_json, signature)
     VALUES (?1, ?2, ?3, '0.1.0', 'r', 'allowed', 't', 'o/r', 'h', 'k', ?4, 's')`,
  )
    .bind(
      id,
      ts,
      agentId,
      JSON.stringify({
        id,
        ts,
        agentId,
        action,
        reason: 'model said so',
        callerSignature: { signature: 'sig' },
        ...extra,
      }),
    )
    .run();
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const close = { type: 'pr.close', repo: 'OWASP/CheatSheetSeries', pull: 3, body: 'closing' };

describe('/v1/history (#133, ADR 0029)', () => {
  it('refuses an unsigned request', async () => {
    const res = await call(
      { agentId: 'triage-apply', since: '2026-11-01T00:00:00Z', until: '2026-11-02T00:00:00Z' },
      { unsigned: true },
    );
    expect(res.status).toBe(401);
  });

  it('refuses a Worker whose agents hold no history grant, and an agent not granted', async () => {
    const window = { since: '2026-11-01T00:00:00Z', until: '2026-11-02T00:00:00Z' };
    const fromPrGate = await call({ agentId: 'triage', ...window }, { caller: 'custodes-pr-gate' });
    expect(fromPrGate.status).toBe(403);
    expect(await fromPrGate.json()).toMatchObject({ code: 'policy_denied' });
    // Its own records are not in its grant either.
    const own = await call({ agentId: 'self-improvement', ...window });
    expect(own.status).toBe(403);
  });

  it('refuses a window over 60 days, a reversed one and a bad cursor', async () => {
    for (const w of [
      { since: '2026-09-01T00:00:00Z', until: '2026-11-01T00:00:00Z' },
      { since: '2026-11-02T00:00:00Z', until: '2026-11-01T00:00:00Z' },
      { since: '2026-11-01T00:00:00Z', until: '2026-11-02T00:00:00Z', cursor: 'x' },
    ]) {
      const res = await call({ agentId: 'triage-apply', ...w });
      expect(res.status, JSON.stringify(w)).toBe(400);
    }
    const sixty = await call({
      agentId: 'triage-apply',
      since: '2026-09-02T00:00:00Z',
      until: '2026-11-01T00:00:00Z',
    });
    expect(sixty.status).toBe(200);
  });

  it('returns audit and approval rows of that agent in the window, ids and actions only', async () => {
    await auditRow(uuid(1), '2026-10-05T10:00:00.000Z', 'triage-apply', close, {
      githubUrl: 'https://github.com/OWASP/CheatSheetSeries/pull/3',
    });
    await auditRow(uuid(2), '2026-10-05T11:00:00.000Z', 'pr-gate', close);
    await auditRow(uuid(3), '2026-09-01T10:00:00.000Z', 'triage-apply', close);
    const store = new ApprovalStore(env.AUDIT);
    const req: BrokerRequest = {
      agentId: 'triage-apply',
      agentVersion: '0.1.0',
      runId: uuid(9),
      triggeredBy: { kind: 'schedule' },
      action: { type: 'issue.label.add', repo: 'OWASP/CheatSheetSeries', issue: 4, labels: ['x'] },
    };
    const approval = await store.create(
      req,
      'secret rationale',
      'h',
      3600,
      new Date('2026-10-06T00:00:00Z'),
    );
    await store.decide(
      approval.id,
      'rejected',
      'operator@example.com',
      new Date('2026-10-06T01:00:00Z'),
      { operatorState: 'waiting_author', note: 'Asked for changes yesterday.' },
    );

    const res = await call({
      agentId: 'triage-apply',
      since: '2026-10-01T00:00:00Z',
      until: '2026-10-10T00:00:00Z',
    });
    expect(res.status).toBe(200);
    const body = HistoryResponse.parse(await res.json());
    expect(body.nextCursor).toBeUndefined();
    expect(body.entries).toEqual([
      {
        kind: 'audit',
        id: uuid(1),
        at: '2026-10-05T10:00:00.000Z',
        agentId: 'triage-apply',
        actionType: 'pr.close',
        repo: 'OWASP/CheatSheetSeries',
        status: 'allowed',
        action: close,
        githubUrl: 'https://github.com/OWASP/CheatSheetSeries/pull/3',
      },
      {
        kind: 'approval',
        id: approval.id,
        at: '2026-10-06T00:00:00.000Z',
        agentId: 'triage-apply',
        actionType: 'issue.label.add',
        repo: 'OWASP/CheatSheetSeries',
        status: 'rejected',
        action: req.action,
        // A wrong verdict (ADR 0033): the state and note, never who decided.
        feedback: {
          operatorState: 'waiting_author',
          note: 'Asked for changes yesterday.',
          at: '2026-10-06T01:00:00.000Z',
        },
      },
    ]);
    const text = JSON.stringify(body);
    for (const leak of ['secret rationale', 'operator@example.com', 'model said so', 'sig'])
      expect(text).not.toContain(leak);
  });

  it('pages HISTORY_PAGE at a time with a cursor, oldest first', async () => {
    const base = Date.parse('2026-08-01T00:00:00.000Z');
    const n = HISTORY_PAGE + 5;
    for (let i = 0; i < n; i++)
      await auditRow(uuid(1000 + i), new Date(base + i * 60_000).toISOString(), 'triage-apply', {
        ...close,
        pull: i + 1,
      });
    const window = { since: '2026-08-01T00:00:00Z', until: '2026-08-02T00:00:00Z' };
    const first = HistoryResponse.parse(
      await (await call({ agentId: 'triage-apply', ...window })).json(),
    );
    expect(first.entries).toHaveLength(HISTORY_PAGE);
    expect(first.nextCursor).toBeDefined();
    const second = HistoryResponse.parse(
      await (await call({ agentId: 'triage-apply', ...window, cursor: first.nextCursor })).json(),
    );
    expect(second.entries.map((e) => e.id)).toEqual(
      Array.from({ length: 5 }, (_, i) => uuid(1000 + HISTORY_PAGE + i)),
    );
    expect(second.nextCursor).toBeUndefined();
  });

  it('applies the reader kill switch', async () => {
    const ks = new KillSwitch(env.KILL_SWITCH);
    await ks.halt('self-improvement', 'test', 'tester');
    const res = await call({
      agentId: 'triage-apply',
      since: '2026-11-01T00:00:00Z',
      until: '2026-11-02T00:00:00Z',
    });
    await ks.resume('self-improvement');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'halted' });
  });
});

// ---------------------------------------------------------------------------------------------

const runId = '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44';
const contents = (path: string, repo = 'mackowski/custodes') =>
  BrokerReadRequest.safeParse({
    agentId: 'self-improvement',
    runId,
    repo,
    resource: 'contents',
    path,
  });
const testEnv = { ...env, PAT_READONLY: { get: () => Promise.resolve('ro-token') } };
const b64 = (s: string) => {
  let bin = '';
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
};
const fileAnswer = (path: string, text: string, over: object = {}) => ({
  type: 'file',
  path,
  sha: 'c'.repeat(40),
  size: new TextEncoder().encode(text).length,
  encoding: 'base64',
  content: b64(text),
  ...over,
});

describe('contents read (#133)', () => {
  it.each([
    'workers/agents/src/agents/specialists/proposal-system.md',
    'docs/agents/proposal-review.md',
    'evals/agents/proposal-review/cases-lessons.yaml',
    'evals/agents/self-improvement/cases-lessons.yaml',
    'evals/fixtures/backlog-review/feedback/2026-12-02.jsonl',
    // Read only, to count it against the suite limit (operator decision 2026-12-10).
    'evals/agents/triage/cases.yaml',
  ])('accepts %s', (path) => {
    expect(contents(path).success).toBe(true);
  });

  it.each([
    '.github/workflows/deploy-workers.yml',
    'CLAUDE.md',
    'workers/github-broker/policy/policy.json',
    'packages/core/src/policy-eval.ts',
    'evals/providers/anthropic.mjs',
    'evals/agents/triage/cases.yml',
    'evals/agents/triage/promptfooconfig.yaml',
    'evals/fixtures/backlog-review/feedback/last-review.json',
    'evals/fixtures/backlog-review/feedback/../../../../CLAUDE.jsonl',
    'workers/agents/src/agents/self-improvement/prompt.ts',
    'workers/agents/wrangler.jsonc',
    // Only the listed prompt files of each suite, not the agents' other code (security M3).
    'workers/agents/src/agents/triage/run.ts',
    'workers/agents/src/agents/backlog-review/run.ts',
  ])('refuses %s in the schema', (path) => {
    expect(contents(path).success).toBe(false);
  });

  it('reads the default branch as text and refuses another repository', async () => {
    const path = 'docs/agents/proposal-review.md';
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(Response.json(fileAnswer(path, 'zażółć\n'))),
    );
    const ok = contents(path);
    if (!ok.success) throw new Error('parse');
    expect(await read(testEnv, ok.data, fetchImpl)).toEqual({
      ok: true,
      data: { path, sha: 'c'.repeat(40), text: 'zażółć\n' },
    });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      `https://api.github.com/repos/mackowski/custodes/contents/${path}`,
    );
    const other = contents(path, 'OWASP/CheatSheetSeries');
    if (!other.success) throw new Error('parse');
    expect(await read(testEnv, other.data, fetchImpl)).toMatchObject({
      ok: false,
      code: 'policy_denied',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a directory, a followed symlink, an oversized or binary file', () => {
    const p = 'docs/agents/a.md';
    expect(textFile([{ type: 'file', path: p }], p)).toBeNull();
    expect(textFile(fileAnswer('packages/core/src/x.ts', 'x'), p)).toBeNull();
    expect(textFile(fileAnswer(p, 'x', { type: 'symlink' }), p)).toBeNull();
    expect(textFile(fileAnswer(p, 'x', { size: CONTENTS_MAX_BYTES + 1 }), p)).toBeNull();
    expect(textFile(fileAnswer(p, 'a\u0000b'), p)).toBeNull();
    expect(textFile({ ...fileAnswer(p, 'x'), content: btoa('\xff\xfe'), size: 2 }, p)).toBeNull();
    expect(textFile(fileAnswer(p, 'ok'), p)).toEqual({ path: p, sha: 'c'.repeat(40), text: 'ok' });
  });
});
