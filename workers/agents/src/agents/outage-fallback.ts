import { errorType, type Turn } from '@custodes/core';
import {
  AnthropicGateway,
  AnthropicCreditError,
  GatewayError,
  isGuardrailBlock,
  isProviderOutage,
  OpenRouterMessages,
  withFallback,
  type GatewayConfig,
  type MessagesRequest,
  type MessagesResponse,
} from '@custodes/llm';
import { SELF_IMPROVEMENT_MODEL } from './self-improvement/model.js';

/**
 * triage's and proposal-review's fallback when Anthropic has an outage (429, 5xx, timeout or the
 * specific credit-balance 400): GPT-6.2 Sol through OpenRouter, the model
 * backlog-review and self-improvement run on (operator decision 2026-12-17, #231).
 */
export const OUTAGE_FALLBACK_MODEL = SELF_IMPROVEMENT_MODEL;

/**
 * Sol's reasoning tokens count against `max_tokens`, and Sonnet's budgets (700 for triage, 300 for
 * choosing files) are sized for an answer with thinking disabled: Sol would stop at the limit before
 * the JSON. The fallback request gets at least this much; it is a cap, only use is billed.
 */
export const OUTAGE_FALLBACK_MIN_TOKENS = 4_000;

/**
 * Anthropic through AI Gateway (BYOK) with Sol as the outage fallback. The kill switch is checked
 * again before the fallback: the primary may have hung until its timeout. `reasoningEffort` is
 * Sol's: `low` for the short classifications, `medium` (OpenRouterMessages' default) for the
 * assessment Opus thinks through.
 *
 * When Sol fails with an HTTP error too (an OpenRouter 402 or 404, say), the caller gets the
 * primary's outage error, not Sol's: an outage must never count against an issue, whichever
 * provider failed. A guardrail block on Sol is about this text and propagates as itself (ADR 0028).
 */
export function anthropicWithOutageFallback(opts: {
  cfg: GatewayConfig;
  guard: () => Promise<void>;
  agentId: string;
  reasoningEffort?: 'low' | 'medium';
}): (req: MessagesRequest, turn?: Turn) => Promise<MessagesResponse> {
  const gateway = new AnthropicGateway(opts.cfg);
  const sol = new OpenRouterMessages({
    ...opts.cfg,
    ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
  });
  return (req, turn) => {
    let outage: unknown;
    return withFallback(
      (r) => gateway.messages(r, turn),
      async (r) => {
        await opts.guard();
        try {
          return await sol.messages({
            ...r,
            max_tokens: Math.max(r.max_tokens, OUTAGE_FALLBACK_MIN_TOKENS),
          });
        } catch (err) {
          if (err instanceof GatewayError && !isGuardrailBlock(err)) throw outage;
          throw err;
        }
      },
      OUTAGE_FALLBACK_MODEL,
      (err) => {
        outage = err;
        console.warn(
          JSON.stringify({
            event: `${opts.agentId}.model_fallback`,
            what: errorType(err),
            model: OUTAGE_FALLBACK_MODEL,
          }),
        );
      },
      (err) => err instanceof AnthropicCreditError || isProviderOutage(err),
    )(req);
  };
}
