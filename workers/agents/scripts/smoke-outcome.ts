import { ChatTimeoutError, GatewayError } from '@custodes/llm';

/**
 * Whether a failed model smoke check fails the deploy (operator decision on #132, 2026-12-01).
 * Only provider unavailability warns: it says nothing about what the deploy ships, and an outage
 * must not block a broker security fix. Everything else (a rejected parameter, a bad BYOK key or
 * gateway token, an answer that does not parse) is what the smoke exists to catch: it fails.
 *
 * - both: 5xx, a timeout or a network failure warn;
 * - `anthropic`: 429 warns too (the low-credit 400 is handled before, as SKIPPED);
 * - `openrouter`: 402 warns too (OpenRouter's balance is account state).
 */
export function smokeOutcome(provider: 'anthropic' | 'openrouter', err: unknown): 'warn' | 'fail' {
  if (err instanceof ChatTimeoutError) return 'warn';
  // Node's fetch rejects with exactly this when the host cannot be reached.
  if (err instanceof TypeError && err.message === 'fetch failed') return 'warn';
  if (!(err instanceof GatewayError)) return 'fail';
  if (err.status >= 500) return 'warn';
  if (provider === 'anthropic' && err.status === 429) return 'warn';
  if (provider === 'openrouter' && err.status === 402) return 'warn';
  return 'fail';
}
