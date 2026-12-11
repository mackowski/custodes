import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenRouterGateway, WorkersAiChat } from '../src/chat.js';
import { ClefClient, type AiRunner } from '../src/clef.js';
import {
  AnthropicGateway,
  errorTypeOf,
  GatewayError,
  gatewayFailure,
  guardrailBlockOf,
  guardrailBlockOfError,
  isGuardrailBlock,
  openRouterCode,
  watchGuardrails,
  type MessagesRequest,
} from '../src/gateway.js';
import { JevClient } from '../src/jev.js';
import { isProviderOutage, OpenRouterMessages, withFallback } from '../src/openrouter-messages.js';

/**
 * AI Gateway guardrail blocks (ADR 0028, update of 2026-12-11, #136): recognised by code only,
 * logged once with ids, never retried on another model.
 */

const request: MessagesRequest = {
  model: 'm',
  system: 's',
  messages: [{ role: 'user', content: 'u' }],
  max_tokens: 10,
  metadata: { agentId: 'cheatsheet-review', runId: 'run-1' },
};

const site = { provider: 'p', model: 'm', metadata: request.metadata };

const SECRETISH = 'model text that must not be logged';
const blockBody = (code: number) =>
  JSON.stringify({ success: false, error: [{ code, message: `Response blocked ${SECRETISH}` }] });

const warnings = () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  return () => warn.mock.calls.map((c) => String(c[0]));
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('guardrailBlockOf', () => {
  it('reads 2016 and 2017 wherever the gateway puts a code', () => {
    expect(guardrailBlockOf('{"internalCode":2016}')).toBe('guardrail_prompt_blocked');
    expect(guardrailBlockOf('{"code":2017}')).toBe('guardrail_response_blocked');
    expect(guardrailBlockOf('{"error":{"code":2017}}')).toBe('guardrail_response_blocked');
    expect(guardrailBlockOf(blockBody(2016))).toBe('guardrail_prompt_blocked');
    expect(guardrailBlockOf('{"errors":[{"code":1000},{"code":2017}]}')).toBe(
      'guardrail_response_blocked',
    );
  });

  it('ignores other codes, codes as text and bodies that are not JSON objects', () => {
    for (const body of [
      '{"internalCode":2044}',
      '{"error":{"code":"2017"}}',
      '{"error":{"message":"2017"}}',
      '"2017"',
      '2017',
      'null',
      'not json 2016',
    ])
      expect(guardrailBlockOf(body), body).toBeUndefined();
  });

  it('wins in errorTypeOf, so every HTTP client names the block', () => {
    expect(errorTypeOf(blockBody(2017))).toBe('guardrail_response_blocked');
    expect(errorTypeOf('{"internalCode":2044}')).toBe('aig_2044');
  });

  it('never takes a guardrail name from text the provider chose', () => {
    expect(errorTypeOf('{"error":{"type":"guardrail_response_blocked"}}')).toBeUndefined();
    expect(errorTypeOf('{"error":{"type":"x_guardrail_response_blocked"}}')).toBeUndefined();
    expect(openRouterCode('{"error":{"code":"x_guardrail_prompt_blocked"}}')).toBeUndefined();
    expect(openRouterCode('{"error":{"code":"guardrail_prompt_blocked"}}')).toBeUndefined();
    expect(isGuardrailBlock(gatewayFailure(400, '{"error":{"type":"guardrail_x"}}', site))).toBe(
      false,
    );
  });
});

describe('guardrailBlockOfError (Workers AI binding)', () => {
  it('reads the code or the documented reason from the message', () => {
    expect(guardrailBlockOfError(new Error('AiError: 2016: blocked'))).toBe(
      'guardrail_prompt_blocked',
    );
    expect(
      guardrailBlockOfError(new Error('Response blocked due to security configurations')),
    ).toBe('guardrail_response_blocked');
    expect(guardrailBlockOfError(new Error('5007: model not found'))).toBeUndefined();
    expect(guardrailBlockOfError(new Error('2017: blocked'))).toBe('guardrail_response_blocked');
    expect(
      guardrailBlockOfError(new Error('5021: input of 2016 tokens exceeds the limit of 2017')),
    ).toBeUndefined();
    expect(guardrailBlockOfError('2017')).toBeUndefined();
  });
});

describe('HTTP clients', () => {
  it('Anthropic: a block is a GatewayError naming it, logged once with ids only', async () => {
    const logs = warnings();
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(new Response(blockBody(2017), { status: 424 })),
    );
    const err = await new AnthropicGateway({
      accountId: 'a',
      gatewayId: 'g',
      gatewayToken: 't',
      fetchImpl,
    })
      .messages(request)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).errorType).toBe('guardrail_response_blocked');
    expect(isGuardrailBlock(err)).toBe(true);
    const lines = logs().filter((l) => l.includes('llm.guardrail_blocked'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toEqual({
      event: 'llm.guardrail_blocked',
      direction: 'response',
      provider: 'anthropic',
      model: 'm',
      agentId: 'cheatsheet-review',
      runId: 'run-1',
    });
    expect(lines[0]).not.toContain(SECRETISH);
  });

  it('OpenRouter: a block with a 5xx status is still a block, not an outage', async () => {
    const logs = warnings();
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(new Response(blockBody(2016), { status: 500 })),
    );
    const err = await new OpenRouterMessages({
      accountId: 'a',
      gatewayId: 'g',
      gatewayToken: 't',
      fetchImpl,
    })
      .messages(request)
      .catch((e: unknown) => e);
    expect((err as GatewayError).errorType).toBe('guardrail_prompt_blocked');
    expect(isProviderOutage(err)).toBe(false);
    expect(logs().filter((l) => l.includes('"direction":"prompt"'))).toHaveLength(1);
  });

  it('a body that is not JSON is never a block, whatever it says', () => {
    const logs = warnings();
    const err = gatewayFailure(424, 'Unexpected token: 2017 response blocked', site);
    expect(isGuardrailBlock(err)).toBe(false);
    expect(logs()).toEqual([]);
  });

  it('OpenRouter chat and Jev name and log a block the same way', async () => {
    const logs = warnings();
    const fetchImpl = vi.fn((_u: RequestInfo | URL, _i?: RequestInit) =>
      Promise.resolve(new Response(blockBody(2017), { status: 400 })),
    );
    const chat = await new OpenRouterGateway({
      accountId: 'a',
      gatewayId: 'g',
      gatewayToken: 't',
      fetchImpl,
    })
      .complete({ model: 'm', system: 's', user: 'u', max_tokens: 10, metadata: request.metadata })
      .catch((e: unknown) => e);
    expect(isGuardrailBlock(chat)).toBe(true);
    const jev = await new JevClient({
      transport: { kind: 'gateway', accountId: 'a', gatewayId: 'g', gatewayToken: 't' },
      fetchImpl,
    })
      .decide({
        model: 'm',
        state: 's',
        questions: { ok: { type: 'boolean', question: 'q?' } },
        metadata: request.metadata,
      } as never)
      .catch((e: unknown) => e);
    expect(isGuardrailBlock(jev)).toBe(true);
    const lines = logs().filter((l) => l.includes('llm.guardrail_blocked'));
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toContain(SECRETISH);
  });

  it('withFallback never sends a blocked request to the fallback model', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fallback = vi.fn(() => Promise.reject(new Error('must not run')));
    const send = withFallback(
      () => Promise.reject(new GatewayError(503, 'x', 'guardrail_response_blocked')),
      fallback,
      'fallback-model',
    );
    await expect(send(request)).rejects.toMatchObject({ errorType: 'guardrail_response_blocked' });
    expect(fallback).not.toHaveBeenCalled();
    // Control: a plain 503 still falls back.
    expect(isProviderOutage(new GatewayError(503, 'x', 'overloaded_error'))).toBe(true);
  });
});

describe('Workers AI binding clients', () => {
  it('WorkersAiChat turns a binding block into a GatewayError and logs it', async () => {
    const logs = warnings();
    const run = vi.fn<AiRunner['run']>(() =>
      Promise.reject(new Error('2017: Response blocked due to security configurations')),
    );
    const err = await new WorkersAiChat({ ai: { run }, gatewayId: 'gw' })
      .complete({
        model: '@cf/x/y',
        system: 's',
        user: 'u',
        max_tokens: 10,
        metadata: { agentId: 'cheatsheet-review', runId: 'run-2' },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).errorType).toBe('guardrail_response_blocked');
    expect((err as GatewayError).status).toBe(400);
    expect(logs().filter((l) => l.includes('llm.guardrail_blocked'))).toHaveLength(1);
  });

  it('ClefClient does the same, and other binding errors pass through unchanged', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const blocked = vi.fn<AiRunner['run']>(() =>
      Promise.reject(new Error('Prompt blocked due to security configurations')),
    );
    const clefReq = {
      model: '@cf/cloudflare/clef',
      state: { kind: 'pr-diff' as const } as never,
      questions: {},
      metadata: { agentId: 'pr-gate', runId: 'run-3' },
    };
    const err = await new ClefClient({ ai: { run: blocked }, gatewayId: 'custodes' })
      .decide(clefReq as never)
      .catch((e: unknown) => e);
    expect((err as GatewayError).errorType).toBe('guardrail_prompt_blocked');
    const other = new Error('5007: no such model');
    const failing = vi.fn<AiRunner['run']>(() => Promise.reject(other));
    await expect(
      new ClefClient({ ai: { run: failing }, gatewayId: 'custodes' }).decide(clefReq as never),
    ).rejects.toBe(other);
  });
});

describe('watchGuardrails', () => {
  it('never reads a GatewayError message: a provider body that mentions 2017 is not a block', async () => {
    const logs = warnings();
    const provider = new GatewayError(
      400,
      'your text mentions 2017 and response blocked due to security configurations',
      'invalid_request_error',
    );
    await expect(
      watchGuardrails({ provider: 'p', model: 'm', metadata: request.metadata }, () =>
        Promise.reject(provider),
      ),
    ).rejects.toBe(provider);
    expect(logs()).toEqual([]);
  });
});
