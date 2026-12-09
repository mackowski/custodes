/**
 * Which model plays which role, with one explicit fallback each (ADR 0017). Changing a model here
 * is a model choice: run `/grill-plan` and the evals first. Pure.
 */
import {
  REVIEW_MODELS,
  type ChatRequest,
  type ReviewModel,
  type ReviewModelName,
} from '@custodes/llm';
import type { ReviewerRole } from './scope.js';

export type Role = ReviewerRole | 'scope-classifier' | 'claim-verifier' | 'judge';

export interface Casting {
  primary: ReviewModelName;
  fallback: ReviewModelName;
  max_tokens: number;
  /** Reasoning effort for both models, where they take one (ChatRequest.reasoning_effort). */
  effort?: ChatRequest['reasoning_effort'];
}

/**
 * Chosen from the one-off benchmark on 30 OWASP pull requests (scripts/benchmark/REPORT.md):
 * DeepSeek V4.1 Flash found more than V4 Pro without its Workers AI timeouts, and Sonnet found the
 * most practicality problems. Astra judges by the operator's preference: its lead over Sol was
 * within noise. The duplication checker was not in the benchmark; #161 picked it on its eval suite.
 */
export const LINEUP: Readonly<Record<Role, Casting>> = {
  'scope-classifier': { primary: 'claudeHaiku', fallback: 'gptOss20b', max_tokens: 2_000 },
  'security-reviewer': { primary: 'claudeOpus', fallback: 'gptSol', max_tokens: 16_000 },
  // #79.6: at 'high' the reasoning used the whole budget on larger PRs (#2884); the benchmark
  // found 'low' as good (7 hits each) and faster. #161 (ADR 0017 amendment 2026-12-03): 24k was cut
  // on OWASP 3022 and 3038; 32k at ~145 tokens/s still ends inside Workers AI's ~235 s.
  'security-second-voice': {
    primary: 'deepseekFlash',
    fallback: 'deepseekFlashOpenRouter',
    max_tokens: 32_000,
    effort: 'low',
  },
  'practicality-reviewer': { primary: 'claudeSonnet', fallback: 'museSpark', max_tokens: 8_000 },
  // #161: on the duplication eval (recorded OWASP rounds) Sol found 6/6, Muse Spark 4/6: Muse
  // missed advice repeated inside the same sheet (3009, 3056) in two runs.
  'duplication-checker': { primary: 'gptSol', fallback: 'museSpark', max_tokens: 8_000 },
  // Explicit: unset, Workers AI defaults DeepSeek to 'high' (same max_tokens risk as above).
  // #155: like the original OWASP command (a strong model reading most of each page); the old
  // primary is the fallback. `effort` applies to DeepSeek only (Anthropic ignores it).
  'link-auditor': {
    primary: 'claudeSonnet',
    fallback: 'deepseekFlash',
    max_tokens: 8_000,
    effort: 'low',
  },
  // #90: the link auditor's pair; it already reads untrusted pages and passes the injection evals.
  'claim-verifier': {
    primary: 'deepseekFlash',
    fallback: 'gptLuna',
    max_tokens: 8_000,
    effort: 'low',
  },
  'language-reviewer': { primary: 'gptLuna', fallback: 'claudeHaiku', max_tokens: 8_000 },
  judge: { primary: 'gptAstra', fallback: 'claudeSonnet', max_tokens: 8_000 },
};

/**
 * OpenRouter's wait for one answer (#161, ADR 0017 amendment 2026-12-03): a fallback after a timeout
 * or max_tokens runs with 1.5x the budget, 48k for the second voice, about 230 s at the ~210
 * tokens/s AI Gateway logged. The eval replay uses the same value.
 */
export const OPENROUTER_TIMEOUT_MS = 300_000;

/**
 * The largest budget a Workers AI call can use up before the platform ends it (~235 s at the ~145
 * tokens/s AI Gateway logged for DeepSeek V4.1 Flash; ADR 0017 amendment 2026-12-03). A same-model
 * retry above it would only time out (lean review of #184).
 */
export const WORKERS_AI_MAX_TOKENS = 32_000;

export const SECURITY_ROLES: readonly Role[] = ['security-reviewer', 'security-second-voice'];

export function model(name: ReviewModelName): ReviewModel {
  return REVIEW_MODELS[name];
}

/** What happened to one role: which model answered, and which one failed first, if any. */
export type RoleOutcome =
  | { role: Role; status: 'ran'; model: ReviewModelName }
  | { role: Role; status: 'fallback'; model: ReviewModelName; failed: ReviewModelName; why: string }
  | { role: Role; status: 'unavailable'; tried: ReviewModelName[]; why: string };

/**
 * The multi-model invariant (ADR 0017), checked after fallbacks:
 * - when both security voices were asked for, both answered and come from different vendors;
 * - the judge answered and is a different model from every security voice;
 * - at least two different models answered (a light review may be one vendor's two models).
 * Returns the reason it fails, or null.
 */
export function invariantBreach(outcomes: readonly RoleOutcome[]): string | null {
  const answered = outcomes.filter(
    (o): o is Extract<RoleOutcome, { model: ReviewModelName }> => o.status !== 'unavailable',
  );
  const byRole = new Map(outcomes.map((o) => [o.role, o]));
  const judge = byRole.get('judge');
  if (!judge || judge.status === 'unavailable') return 'judge unavailable';
  const wanted = SECURITY_ROLES.filter((r) => byRole.has(r));
  if (wanted.length > 0) {
    const security = answered.filter((o) => SECURITY_ROLES.includes(o.role));
    if (security.length !== wanted.length) return 'a security reviewer is unavailable';
    const vendors = new Set(security.map((o) => model(o.model).vendor));
    if (vendors.size !== security.length) return 'security reviewers share a vendor';
    if (security.some((o) => o.model === judge.model)) return 'judge is also a security reviewer';
  }
  if (new Set(answered.map((o) => o.model)).size < 2) return 'fewer than two models answered';
  return null;
}
