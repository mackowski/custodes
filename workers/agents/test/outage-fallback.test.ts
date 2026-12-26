import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { getAgentByName } from 'agents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicCreditError, type MessagesRequest } from '@custodes/llm';
import type { AgentsEnv } from '../src/env.js';
import {
  anthropicWithOutageFallback,
  OUTAGE_FALLBACK_MIN_TOKENS,
  OUTAGE_FALLBACK_MODEL,
} from '../src/agents/outage-fallback.js';
import { assessRequest, selectRequest } from '../src/agents/specialists/model.js';
import type { SpecialistDeps } from '../src/agents/specialists/run.js';
import { isRequestRefused } from '../src/agents/triage/errors.js';
import { triageRequest } from '../src/agents/triage/model.js';
import { triageModel } from '../src/agents/triage.js';

const META = { agentId: 'triage', runId: 'r1', issue: '7' };
const CFG = { accountId: 'acct', gatewayId: 'custodes', gatewayToken: 'aig-token' };

const anthropicOk = (model: string) =>
  Response.json({
    id: 'msg_1',
    model,
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"from":"anthropic"}' }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });

const solOk = () =>
  Response.json({
    id: 'gen_1',
    choices: [{ finish_reason: 'stop', message: { content: '{"from":"sol"}' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });

const CREDIT_400 = () =>
  Response.json(
    {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message:
          'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
      },
    },
    { status: 400 },
  );
// A guardrail block on a 5xx status still never falls back (isProviderOutage, ADR 0028).
const GUARDRAIL_BLOCK = () =>
  Response.json({ error: [{ code: 2016, message: 'Prompt blocked' }] }, { status: 500 });

type Primary = () => Response | Promise<Response>;

/** A model fetch: Anthropic answers with `primary`, OpenRouter with `sol`; records both. */
function modelFetch(primary: Primary, sol: Primary = solOk) {
  const calls: { provider: 'anthropic' | 'openrouter'; body: Record<string, unknown> }[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    if (url.includes('/openrouter/')) {
      calls.push({ provider: 'openrouter', body });
      return sol();
    }
    calls.push({ provider: 'anthropic', body });
    return primary();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const quietWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined);

const fallbackLogs = (warn: ReturnType<typeof quietWarn>) =>
  warn.mock.calls
    .map((c: unknown[]) => String(c[0]))
    .filter((l) => l.includes('model_fallback'))
    .map((l) => JSON.parse(l) as { event: string; what: string; model: string });

const REQUESTS: [string, MessagesRequest][] = [
  ['triage classify', triageRequest('sys', 'user', META)],
  ['proposal-review select', selectRequest('sys', 'user', META)],
  ['proposal-review assess', assessRequest('sys', 'user', META)],
];
const REQ = REQUESTS[0]![1];
const OUTAGE_503 = () => new Response('overloaded', { status: 503 });

function sendWith(fetchImpl: typeof fetch, guard: () => Promise<void> = () => Promise.resolve()) {
  return anthropicWithOutageFallback({
    cfg: { ...CFG, fetchImpl },
    guard,
    agentId: 'triage',
    reasoningEffort: 'low',
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('anthropicWithOutageFallback (#231)', () => {
  it('falls back to Sol on an Anthropic 503, after the kill switch', async () => {
    const warn = quietWarn();
    const { fetchImpl, calls } = modelFetch(OUTAGE_503);
    const order: string[] = [];
    const guard = vi.fn(() => {
      order.push(`guard after ${calls.length} calls`);
      return Promise.resolve();
    });
    const res = await sendWith(fetchImpl, guard)(REQ);
    expect(res.model).toBe(OUTAGE_FALLBACK_MODEL);
    expect(res.content).toEqual([{ type: 'text', text: '{"from":"sol"}' }]);
    expect(calls.map((c) => c.provider)).toEqual(['anthropic', 'openrouter']);
    // The kill switch ran between the failed primary and the fallback.
    expect(order).toEqual(['guard after 1 calls']);
    expect(calls[1]!.body['model']).toBe('openai/gpt-6.2-sol');
    const logs = fallbackLogs(warn);
    expect(logs).toHaveLength(1);
    // Ids and the error type only, never the provider's error text.
    expect(Object.keys(logs[0]!).sort()).toEqual(['event', 'model', 'what']);
    expect(logs[0]).toMatchObject({ event: 'triage.model_fallback', model: OUTAGE_FALLBACK_MODEL });
    expect(logs[0]!.what).toMatch(/^GatewayError 503/);
  });

  it.each(REQUESTS)('%s: sends Sol its effort and at least the minimum budget', async (_n, req) => {
    quietWarn();
    const { fetchImpl, calls } = modelFetch(OUTAGE_503);
    const effort = req === REQ ? 'low' : 'medium';
    await anthropicWithOutageFallback({
      cfg: { ...CFG, fetchImpl },
      guard: () => Promise.resolve(),
      agentId: 'proposal-review',
      ...(effort === 'low' ? { reasoningEffort: 'low' as const } : {}),
    })(req);
    expect(calls[1]!.body['reasoning']).toEqual({ effort });
    expect(calls[1]!.body['max_tokens']).toBe(Math.max(req.max_tokens, OUTAGE_FALLBACK_MIN_TOKENS));
  });

  it('does not call Sol when the kill switch halts the agent after the outage', async () => {
    quietWarn();
    const { fetchImpl, calls } = modelFetch(OUTAGE_503);
    await expect(
      sendWith(fetchImpl, () => Promise.reject(new Error('halted')))(REQ),
    ).rejects.toThrow('halted');
    expect(calls.map((c) => c.provider)).toEqual(['anthropic']);
  });

  it.each(REQUESTS)('%s: falls back on the exact Anthropic credit response', async (_n, req) => {
    quietWarn();
    const { fetchImpl, calls } = modelFetch(CREDIT_400);
    const guard = vi.fn(() => Promise.resolve());
    const res = await sendWith(fetchImpl, guard)(req);
    expect(res.model).toBe(OUTAGE_FALLBACK_MODEL);
    expect(calls.map((c) => c.provider)).toEqual(['anthropic', 'openrouter']);
    expect(guard).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'an ordinary 400',
      () =>
        Response.json(
          { error: { type: 'invalid_request_error', message: 'prompt too long' } },
          { status: 400 },
        ),
    ],
    [
      'a forged credit code',
      () => Response.json({ error: { type: 'anthropic_credit_balance' } }, { status: 400 }),
    ],
    ['a guardrail block', GUARDRAIL_BLOCK],
    [
      'a credit-shaped guardrail block',
      () =>
        Response.json(
          {
            type: 'error',
            internalCode: 2017,
            error: {
              type: 'invalid_request_error',
              message:
                'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
            },
          },
          { status: 400 },
        ),
    ],
  ] as [string, Primary][])('does not fall back on %s', async (_what, primary) => {
    const warn = quietWarn();
    const { fetchImpl, calls } = modelFetch(primary);
    const guard = vi.fn(() => Promise.resolve());
    await expect(sendWith(fetchImpl, guard)(REQ)).rejects.toMatchObject({ name: 'GatewayError' });
    expect(calls.map((c) => c.provider)).toEqual(['anthropic']);
    expect(guard).not.toHaveBeenCalled();
    expect(fallbackLogs(warn)).toEqual([]);
  });

  it('does not call Sol when the kill switch halts after a credit error', async () => {
    quietWarn();
    const { fetchImpl, calls } = modelFetch(CREDIT_400);
    const halted = new Error('halted');
    await expect(sendWith(fetchImpl, () => Promise.reject(halted))(REQ)).rejects.toBe(halted);
    expect(calls.map((c) => c.provider)).toEqual(['anthropic']);
  });

  it('keeps the primary when Anthropic answers', async () => {
    const { fetchImpl, calls } = modelFetch(() => anthropicOk(REQ.model));
    const guard = vi.fn(() => Promise.resolve());
    expect((await sendWith(fetchImpl, guard)(REQ)).model).toBe(REQ.model);
    expect(calls.map((c) => c.provider)).toEqual(['anthropic']);
    expect(guard).not.toHaveBeenCalled();
  });

  // triage counts a 4xx against the issue (isRequestRefused): an outage must not count, whichever
  // provider failed (security review of #233).
  it('rethrows the Anthropic 503 when Sol fails with a 402', async () => {
    quietWarn();
    const { fetchImpl, calls } = modelFetch(OUTAGE_503, () =>
      Response.json({ error: { message: 'Insufficient credits' } }, { status: 402 }),
    );
    const err = await sendWith(fetchImpl)(REQ).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'GatewayError', status: 503 });
    expect(isRequestRefused(err)).toBe(false);
    expect(calls.map((c) => c.provider)).toEqual(['anthropic', 'openrouter']);
  });

  it.each([400, 402, 503])(
    'preserves the Anthropic credit error when Sol fails with HTTP %i',
    async (status) => {
      quietWarn();
      const { fetchImpl, calls } = modelFetch(CREDIT_400, () =>
        Response.json({ error: { message: 'Sol failed' } }, { status }),
      );
      const err = await sendWith(fetchImpl)(REQ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AnthropicCreditError);
      expect(err).toMatchObject({ status: 400, errorType: 'anthropic_credit_balance' });
      expect(isRequestRefused(err)).toBe(false);
      expect(calls.map((c) => c.provider)).toEqual(['anthropic', 'openrouter']);
    },
  );

  it('propagates a Sol guardrail block after an Anthropic credit error', async () => {
    quietWarn();
    const { fetchImpl } = modelFetch(CREDIT_400, GUARDRAIL_BLOCK);
    const err = await sendWith(fetchImpl)(REQ).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'GatewayError', errorType: 'guardrail_prompt_blocked' });
    expect(isRequestRefused(err)).toBe(true);
  });

  it('propagates a cut-off Sol answer as itself, not as the Anthropic 503', async () => {
    quietWarn();
    const { fetchImpl } = modelFetch(OUTAGE_503, () =>
      Response.json({
        choices: [{ finish_reason: 'length', message: { content: '' } }],
        usage: {},
      }),
    );
    const err = await sendWith(fetchImpl)(REQ).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'ModelOutputError', model: OUTAGE_FALLBACK_MODEL });
  });

  it('propagates a Sol guardrail block after an Anthropic 503', async () => {
    quietWarn();
    const { fetchImpl } = modelFetch(OUTAGE_503, GUARDRAIL_BLOCK);
    const err = await sendWith(fetchImpl)(REQ).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'GatewayError', errorType: 'guardrail_prompt_blocked' });
    expect(isRequestRefused(err)).toBe(true);
  });
});

describe('agents use the outage fallback (#231)', () => {
  const testEnv = env as unknown as AgentsEnv;

  it('triage classifies on Sol when Anthropic has no credits', async () => {
    const warn = quietWarn();
    const { fetchImpl, calls } = modelFetch(CREDIT_400);
    const guard = vi.fn(() => Promise.resolve());
    const res = await triageModel(
      testEnv,
      'triage',
      guard,
      fetchImpl,
    )(triageRequest('sys', 'user', META));
    expect(guard).toHaveBeenCalledOnce();
    expect(res.model).toBe(OUTAGE_FALLBACK_MODEL);
    expect(calls[1]!.body['reasoning']).toEqual({ effort: 'low' });
    expect(fallbackLogs(warn)[0]).toMatchObject({ event: 'triage.model_fallback' });
  });

  it('proposal-review selects and assesses on Sol when Anthropic has no credits', async () => {
    const warn = quietWarn();
    const stub = await getAgentByName(testEnv.ProposalReviewAgent, 'test-fallback');
    const { fetchImpl, calls } = modelFetch(CREDIT_400);
    const out = await runInDurableObject(stub, async (agent) => {
      const a = agent as unknown as {
        modelFetch: typeof fetch | undefined;
        guard(): Promise<void>;
        deps(runId: string, turn: unknown): SpecialistDeps;
      };
      const guard = vi.spyOn(a, 'guard').mockResolvedValue();
      a.modelFetch = fetchImpl;
      try {
        const deps = a.deps('r1', undefined);
        const texts = [await deps.select('sys', 'user', 7), await deps.assess('sys', 'user', 7)];
        // Before each call and again before each fallback.
        expect(guard).toHaveBeenCalledTimes(4);
        return texts;
      } finally {
        a.modelFetch = undefined;
      }
    });
    expect(out).toEqual(['{"from":"sol"}', '{"from":"sol"}']);
    expect(calls.map((c) => [c.provider, c.body['model']])).toEqual([
      ['anthropic', 'claude-sonnet-5'],
      ['openrouter', OUTAGE_FALLBACK_MODEL],
      ['anthropic', 'claude-opus-5-5'],
      ['openrouter', OUTAGE_FALLBACK_MODEL],
    ]);
    expect(calls[1]!.body['reasoning']).toEqual({ effort: 'low' });
    expect(calls[3]!.body['reasoning']).toEqual({ effort: 'medium' });
    expect(fallbackLogs(warn).map((l) => l.event)).toEqual([
      'proposal-review.model_fallback',
      'proposal-review.model_fallback',
    ]);
  });
});
