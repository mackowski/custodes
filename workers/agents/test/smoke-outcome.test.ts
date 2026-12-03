import { ChatTimeoutError, GatewayError, StructuredOutputError } from '@custodes/llm';
import { describe, expect, it } from 'vitest';
import { smokeOutcome } from '../scripts/smoke-outcome.js';

/** Which model smoke failures only warn (provider unavailable) and which fail the deploy (#132). */
const http = (status: number) => new GatewayError(status, 'detail');

describe('smokeOutcome', () => {
  it('warns on unavailability for both providers', () => {
    for (const p of ['anthropic', 'openrouter'] as const) {
      for (const err of [
        http(500),
        http(529),
        new ChatTimeoutError(),
        new TypeError('fetch failed'),
      ])
        expect(smokeOutcome(p, err), `${p} ${String(err)}`).toBe('warn');
    }
  });

  it('warns on 429 for Anthropic and 402 for OpenRouter only', () => {
    expect(smokeOutcome('anthropic', http(429))).toBe('warn');
    expect(smokeOutcome('openrouter', http(402))).toBe('warn');
    expect(smokeOutcome('anthropic', http(402))).toBe('fail');
    expect(smokeOutcome('openrouter', http(429))).toBe('fail');
  });

  it('fails on a rejected request, a bad key or token, and an answer that does not parse', () => {
    for (const p of ['anthropic', 'openrouter'] as const) {
      for (const err of [
        http(400),
        http(401),
        http(403),
        http(404),
        new StructuredOutputError('bad', ''),
        new TypeError('x is not a function'),
        new Error('runtime loop stopped: rounds'),
        'not an error',
      ])
        expect(smokeOutcome(p, err), `${p} ${String(err)}`).toBe('fail');
    }
  });
});
