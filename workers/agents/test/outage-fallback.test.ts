import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { getAgentByName } from 'agents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessagesRequest, MessagesResponse } from '@custodes/llm';
import type { AgentsEnv } from '../src/env.js';
import {
  anthropicWithOutageFallback,
  OUTAGE_FALLBACK_MIN_TOKENS,
  OUTAGE_FALLBACK_MODEL,
} from '../src/agents/outage-fallback.js';
import { assessRequest, selectRequest } from '../src/agents/specialists/model.js';
import type { SpecialistDeps } from '../src/agents/specialists/run.js';
import { triageRequest } from '../src/agents/triage/model.js';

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
        message: 'Your credit balance is too low to access the Anthropic API.',
      },
    },
    { status: 400 },
  );
// A guardrail block on a 5xx status still never falls back (isProviderOutage, ADR 0028).
const GUARDRAIL_BLOCK = () =>
  Response.json({ error: [{ code: 2016, message: 'Prompt blocked' }] }, { status: 500 });

type Primary = () => Response | Promise<Response>;

/** A model fetch: Anthropic answers with `primary`, OpenRouter with a Sol answer; records both. */
function modelFetch(primary: Primary) {
  const calls: { provider: 'anthropic' | 'openrouter'; body: Record<string, unknown> }[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    if (url.includes('/openrouter/')) {
      calls.push({ provider: 'openrouter', body });
      return solOk();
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('anthropicWithOutageFallback (#231)', () => {
  describe.each(REQUESTS)('%s', (_name, req) => {
    it.each([
      ['503', () => new Response('overloaded', { status: 503 })],
      ['529', () => new Response('overloaded', { status: 529 })],
      ['429', () => new Response('rate limited', { status: 429 })],
    ] as [string, Primary][])(
      'falls back to Sol on an Anthropic %s, after the kill switch',
      async (_status, primary) => {
        const warn = quietWarn();
        const { fetchImpl, calls } = modelFetch(primary);
        const order: string[] = [];
        const guard = vi.fn(() => {
          order.push(`guard after ${calls.length} calls`);
          return Promise.resolve();
        });
        const send = anthropicWithOutageFallback({
          cfg: { ...CFG, fetchImpl },
          guard,
          agentId: 'triage',
          reasoningEffort: 'low',
        });
        const res = await send(req);
        expect(res.model).toBe(OUTAGE_FALLBACK_MODEL);
        expect(res.content).toEqual([{ type: 'text', text: '{"from":"sol"}' }]);
        expect(calls.map((c) => c.provider)).toEqual(['anthropic', 'openrouter']);
        // The kill switch ran between the failed primary and the fallback.
        expect(order).toEqual(['guard after 1 calls']);
        const sol = calls[1]!.body;
        expect(sol['model']).toBe('openai/gpt-6.2-sol');
        expect(sol['reasoning']).toEqual({ effort: 'low' });
        expect(sol['max_tokens']).toBe(Math.max(req.max_tokens, OUTAGE_FALLBACK_MIN_TOKENS));
        const logs = fallbackLogs(warn);
        expect(logs).toHaveLength(1);
        // Ids and the error type only, never the provider's error text.
        expect(Object.keys(logs[0]!).sort()).toEqual(['event', 'model', 'what']);
        expect(logs[0]).toMatchObject({
          event: 'triage.model_fallback',
          model: OUTAGE_FALLBACK_MODEL,
        });
        expect(logs[0]!.what).toMatch(/^GatewayError \d{3}/);
      },
    );

    it('falls back on a network error or timeout (no HTTP answer)', async () => {
      quietWarn();
      const { fetchImpl, calls } = modelFetch(() => {
        throw new TypeError('network connection lost');
      });
      const send = anthropicWithOutageFallback({
        cfg: { ...CFG, fetchImpl },
        guard: () => Promise.resolve(),
        agentId: 'proposal-review',
      });
      expect((await send(req)).model).toBe(OUTAGE_FALLBACK_MODEL);
      expect(calls.map((c) => c.provider)).toEqual(['anthropic', 'openrouter']);
      expect(calls[1]!.body['reasoning']).toEqual({ effort: 'medium' });
    });

    it.each([
      ['a credit-balance 400', CREDIT_400],
      ['a guardrail block', GUARDRAIL_BLOCK],
    ] as [string, Primary][])('does not fall back on %s', async (_what, primary) => {
      const warn = quietWarn();
      const { fetchImpl, calls } = modelFetch(primary);
      const guard = vi.fn(() => Promise.resolve());
      const send = anthropicWithOutageFallback({
        cfg: { ...CFG, fetchImpl },
        guard,
        agentId: 'triage',
      });
      await expect(send(req)).rejects.toMatchObject({ name: 'GatewayError' });
      expect(calls.map((c) => c.provider)).toEqual(['anthropic']);
      expect(guard).not.toHaveBeenCalled();
      expect(fallbackLogs(warn)).toEqual([]);
    });

    it('does not call Sol when the kill switch halts the agent after the outage', async () => {
      quietWarn();
      const { fetchImpl, calls } = modelFetch(() => new Response('', { status: 503 }));
      const send = anthropicWithOutageFallback({
        cfg: { ...CFG, fetchImpl },
        guard: () => Promise.reject(new Error('halted')),
        agentId: 'triage',
      });
      await expect(send(req)).rejects.toThrow('halted');
      expect(calls.map((c) => c.provider)).toEqual(['anthropic']);
    });

    it('keeps the primary when Anthropic answers', async () => {
      const { fetchImpl, calls } = modelFetch(() => anthropicOk(req.model));
      const guard = vi.fn(() => Promise.resolve());
      const send = anthropicWithOutageFallback({
        cfg: { ...CFG, fetchImpl },
        guard,
        agentId: 'triage',
      });
      expect((await send(req)).model).toBe(req.model);
      expect(calls.map((c) => c.provider)).toEqual(['anthropic']);
      expect(guard).not.toHaveBeenCalled();
    });
  });
});

describe('agents use the outage fallback (#231)', () => {
  const testEnv = env as unknown as AgentsEnv;

  it('triage classifies on Sol when Anthropic is down', async () => {
    const warn = quietWarn();
    const stub = await getAgentByName(testEnv.TriageAgent, 'custodes-sandbox');
    const { fetchImpl, calls } = modelFetch(() => new Response('', { status: 503 }));
    const model = await runInDurableObject(stub, async (agent) => {
      const a = agent as unknown as {
        modelFetch: typeof fetch | undefined;
        guard(): Promise<void>;
        send(): (req: MessagesRequest) => Promise<MessagesResponse>;
      };
      const guard = vi.spyOn(a, 'guard').mockResolvedValue();
      a.modelFetch = fetchImpl;
      try {
        const res = await a.send()(triageRequest('sys', 'user', META));
        expect(guard).toHaveBeenCalledOnce();
        return res.model;
      } finally {
        a.modelFetch = undefined;
      }
    });
    expect(model).toBe(OUTAGE_FALLBACK_MODEL);
    expect(calls[1]!.body['reasoning']).toEqual({ effort: 'low' });
    expect(fallbackLogs(warn)[0]).toMatchObject({ event: 'triage.model_fallback' });
  });

  it('proposal-review selects and assesses on Sol when Anthropic is down', async () => {
    const warn = quietWarn();
    const stub = await getAgentByName(testEnv.ProposalReviewAgent, 'test-fallback');
    const { fetchImpl, calls } = modelFetch(() => new Response('', { status: 503 }));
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
