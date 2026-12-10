import type { MessagesRequest } from '@custodes/llm';

/**
 * The primary is GPT-6.2 Sol through OpenRouter, with backlog-review's fallback (Sonnet 5.5 through
 * AI Gateway BYOK) when OpenRouter fails (ADR 0029: "model Sol with backlog-review's fallback").
 */
export const SELF_IMPROVEMENT_MODEL = 'openai/gpt-6.2-sol';

/**
 * backlog-review's fallback (`FALLBACK_MODEL` there; a unit test keeps them equal). Not imported
 * from it, so this Worker does not bundle backlog-review's agent.
 */
export const FALLBACK_MODEL = 'claude-sonnet-5-5';

/**
 * One cap for both steps. The draft step writes whole files (proposal-review's prompt file is about
 * 28 KB, some 8k tokens) after its reasoning; the cap bounds cost, actual use is billed.
 */
export const SELF_IMPROVEMENT_MAX_TOKENS = 24_000;

/**
 * The single place self-improvement's model request is shaped, for both steps (lessons and draft).
 * The agent, the eval config test and the deploy smoke use it. No sampling parameters (current
 * Claude models reject them, and the fallback receives the same request).
 */
export function selfImprovementRequest(
  system: string,
  user: string,
  metadata: MessagesRequest['metadata'],
): MessagesRequest {
  return {
    model: SELF_IMPROVEMENT_MODEL,
    system,
    messages: [{ role: 'user', content: user }],
    max_tokens: SELF_IMPROVEMENT_MAX_TOKENS,
    metadata,
  };
}
