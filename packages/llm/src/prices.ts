import type { MessagesResponse } from './gateway.js';

/**
 * USD per million tokens (checked 2026-11-25 against the claude-api reference, cached 2026-11-03;
 * OpenRouter list price 2026-11-26). Only the models the runtime runs today (ADR 0023: #132 v1 runs
 * GPT-6.2 Sol, with Claude Sonnet 5.5 as fallback since #178); add a row with the model that needs it. A model missing here has no
 * price, and `costOf` refuses it: a run must never treat spend as zero. Kept out of `models.ts`,
 * which every eval suite depends on.
 */
export const PRICES_USD_PER_MTOK: Readonly<Record<string, { input: number; output: number }>> = {
  'claude-sonnet-5-5': { input: 2, output: 10 },
  // backlog-review's primary through OpenRouter (#132, #178; OpenRouter list price, 2026-11-26).
  'openai/gpt-6.2-sol': { input: 2, output: 10 },
  // cheatsheet-review's deep security reviewer (#161): Opus 5.5 primary (claude-api reference,
  // cached 2026-11-03), GPT-6.1 Sol fallback through OpenRouter (standard OpenAI endpoint,
  // 2026-12-08; prompts over 272k tokens list higher, 4/15).
  'claude-opus-5-5': { input: 4, output: 20 },
  'openai/gpt-6.1-sol': { input: 2, output: 10 },
};

/** USD for one response of `model`. Throws for a model without a price. */
export function costOf(model: string, usage: MessagesResponse['usage']): number {
  const price = Object.hasOwn(PRICES_USD_PER_MTOK, model) ? PRICES_USD_PER_MTOK[model] : undefined;
  if (!price) throw new Error(`no price for model ${model}`);
  const cost = (usage.input_tokens * price.input + usage.output_tokens * price.output) / 1_000_000;
  // The gateway does not validate `usage`: a missing count is NaN, and `NaN >= cap` is false.
  if (!Number.isFinite(cost) || cost < 0) throw new Error('response usage is not a token count');
  return cost;
}
