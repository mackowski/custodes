import { errorType, type Turn } from '@custodes/core';
import {
  AnthropicGateway,
  OpenRouterMessages,
  withFallback,
  type MessagesRequest,
  type MessagesResponse,
} from '@custodes/llm';

/**
 * triage's and proposal-review's fallback when Anthropic has an outage (429, 5xx, timeout; not a
 * 4xx such as an empty credit balance, #168 M1): GPT-6.2 Sol through OpenRouter, the model
 * backlog-review and self-improvement run on (operator decision 2026-12-17, #231).
 */
export const OUTAGE_FALLBACK_MODEL = 'openai/gpt-6.2-sol';

/**
 * Sol's reasoning tokens count against `max_tokens`, and Sonnet's budgets (700 for triage, 300 for
 * choosing files) are sized for an answer with thinking disabled: Sol would stop at the limit before
 * the JSON. The fallback request gets at least this much; it is a cap, only use is billed.
 */
export const OUTAGE_FALLBACK_MIN_TOKENS = 4_000;

export interface OutageFallbackConfig {
  accountId: string;
  gatewayId: string;
  gatewayToken: string;
  fetchImpl?: typeof fetch;
}

/**
 * Anthropic through AI Gateway (BYOK) with Sol as the outage fallback. The kill switch is checked
 * again before the fallback: the primary may have hung until its timeout. `reasoningEffort` is
 * Sol's: `low` for the short classifications, `medium` (OpenRouterMessages' default) for the
 * assessment Opus thinks through.
 */
export function anthropicWithOutageFallback(opts: {
  cfg: OutageFallbackConfig;
  guard: () => Promise<void>;
  agentId: string;
  reasoningEffort?: 'low' | 'medium';
}): (req: MessagesRequest, turn?: Turn) => Promise<MessagesResponse> {
  const gateway = new AnthropicGateway(opts.cfg);
  const sol = new OpenRouterMessages({
    ...opts.cfg,
    ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
  });
  return (req, turn) =>
    withFallback(
      (r) => gateway.messages(r, turn),
      async (r) => {
        await opts.guard();
        return sol.messages({
          ...r,
          max_tokens: Math.max(r.max_tokens, OUTAGE_FALLBACK_MIN_TOKENS),
        });
      },
      OUTAGE_FALLBACK_MODEL,
      (err) => {
        console.warn(
          JSON.stringify({
            event: `${opts.agentId}.model_fallback`,
            what: errorType(err),
            model: OUTAGE_FALLBACK_MODEL,
          }),
        );
      },
    )(req);
}
