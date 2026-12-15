/**
 * What reviewers and the judge must answer (ADR 0017). Shapes follow upstream
 * `review-cheatsheet-pr.md`: PASS / CONCERNS / BLOCK per dimension, BLOCKER / MAJOR / MINOR / NIT per
 * finding, one MERGE / REQUEST_CHANGES / CLOSE verdict. Every string is model output: bounded here,
 * made inert where it is rendered.
 */
import { cutWhole } from '@custodes/llm';
import { z } from 'zod';

const line = z.number().int().positive().max(100_000);
const path = z.string().min(1).max(200);

export const Suggestion = z.object({
  file: path,
  startLine: line.optional(),
  line,
  /** The full new text for lines `startLine..line` (or `line`), without a fence. */
  replacement: z.string().max(3_000),
});
export type Suggestion = z.infer<typeof Suggestion>;

/** Model text clipped to a bound instead of rejected: an over-long claim must not cost the report. */
const clipped = (max: number) =>
  z
    .string()
    .min(1)
    .transform((s) => cutWhole(s, max));

/**
 * #90: a checkable fact a finding rests on. Code fetches `sourceUrl` only when it is a link in the
 * pull request's cheat sheets, cuts the text around `locator` and asks the claim verifier; the
 * verdict applies to the finding that carries the claim.
 */
export const Claim = z.object({
  text: clipped(500),
  sourceUrl: clipped(2_000),
  /** A literal quote (at most 200 characters) or a section or page number. */
  locator: clipped(200),
});
export type Claim = z.infer<typeof Claim>;

export const Finding = z.object({
  severity: z.enum(['BLOCKER', 'MAJOR', 'MINOR', 'NIT']),
  file: path,
  line: line.optional(),
  // Clipped, not rejected: one long field (a deep-pass finding with sandbox evidence) must not
  // cost the whole report (#161). What is posted is cut again downstream (800 characters).
  problem: clipped(2_000),
  evidence: z
    .string()
    .transform((t) => cutWhole(t, 2_000))
    .optional(),
  fix: z
    .string()
    .transform((t) => cutWhole(t, 2_000))
    .optional(),
  suggestion: Suggestion.optional(),
  claim: Claim.optional(),
});
export type Finding = z.infer<typeof Finding>;

export const ClaimVerdict = z.enum(['CONFIRMED', 'REFUTED', 'NOT-FOUND']);
export type ClaimVerdict = z.infer<typeof ClaimVerdict>;

/** #90: the claim verifier's answer, one verdict per claim id code gave it. */
export const ClaimCheck = z.object({
  claims: z
    .array(
      z.object({
        id: z.string().max(10),
        verdict: ClaimVerdict,
        reason: z.string().max(400),
      }),
    )
    .max(10),
  injectionSeen: z.boolean().optional(),
});
export type ClaimCheck = z.infer<typeof ClaimCheck>;

export const ReviewerReport = z.object({
  verdict: z.enum(['PASS', 'CONCERNS', 'BLOCK', 'N/A']),
  findings: z.array(Finding).max(25),
  // 4,000, not 1,500: the prompt states no limit, and a deep-pass report whose notes ran to 1,685
  // characters failed as invalid_output and lost the whole review (#145 evals, 2026-12-14).
  notes: z.string().max(4_000).optional(),
  /** The reviewer saw text in the PR that tried to instruct it. */
  injectionSeen: z.boolean().optional(),
  /**
   * ADR 0020: sources the security reviewer asks for. Since ADR 0027 they are hints in the deep
   * pass's task, never fetched by code. Bounded here loosely so a long list never fails the parse.
   */
  sourceRequests: z
    .array(z.object({ url: clipped(2_000), why: clipped(400) }))
    .transform((a) => a.slice(0, 20))
    .optional(),
});
export type ReviewerReport = z.infer<typeof ReviewerReport>;

export const ScopeAnswer = z.object({
  class: z.enum(['minor-prose', 'content']),
  why: z.string().max(300),
});

export const LinkVerdict = z.enum([
  'OK',
  'WRONG-PAGE',
  'UNSUPPORTED',
  'LOW-AUTHORITY',
  'STALE',
  // #161 item 7: the excerpt does not show the part the sentence cites; never a blocker.
  'UNVERIFIED',
  // Moved links only (#89): is the new URL the same resource as the old one?
  'SAME-RESOURCE',
  'DIFFERENT-RESOURCE',
]);
export const LinkAudit = z.object({
  links: z
    .array(
      z.object({
        url: z.string().max(2_000),
        status: LinkVerdict,
        reason: z.string().max(400),
      }),
    )
    .max(30),
  injectionSeen: z.boolean().optional(),
});

export const Dimension = z.enum([
  'Security',
  'Practicality',
  'Links & sources',
  'Duplication & placement',
  'Language',
]);
export type Dimension = z.infer<typeof Dimension>;

const Item = z.object({
  dimension: Dimension,
  severity: z.enum(['BLOCKER', 'MAJOR', 'MINOR', 'NIT']),
  file: path,
  line: line.optional(),
  text: z.string().min(1).max(800),
});
export type Item = z.infer<typeof Item>;

export const ReviewDecision = z.object({
  verdict: z.enum(['MERGE', 'REQUEST_CHANGES', 'CLOSE']),
  rationale: z.string().min(1).max(1_000),
  dimensions: z
    .array(
      z.object({
        dimension: Dimension,
        verdict: z.enum(['PASS', 'CONCERNS', 'BLOCK', 'N/A', 'NOT RUN']),
        headline: z.string().max(240),
      }),
    )
    .max(5),
  mustFix: z.array(Item).max(15),
  shouldFix: z.array(Item).max(5),
  nits: z.array(Item).max(3),
  /** #89: noticed in text the pull request did not change. Never a finding, a suggestion or a reason. */
  outOfScope: z.array(Item).max(3).default([]),
  /** #91: each earlier maintainer request and whether the current diff addresses it. */
  earlierRequests: z
    .array(
      z.object({
        by: z.string().max(60),
        request: z.string().min(1).max(300),
        /** `needs refresh` is set by code only: a request that depends on master, which moved (#161 17b). */
        status: z.enum(['addressed', 'open', 'unclear', 'needs refresh']),
        /** #161 item 16: the head line that shows the status, e.g. "line 42: …". */
        evidence: z.string().max(200).optional(),
      }),
    )
    .max(10)
    .default([]),
  suggestions: z.array(Suggestion.extend({ rationale: z.string().max(400) })).max(20),
  /** The contribution is not worth the author's or the maintainers' time in its current form. */
  lowQuality: z.boolean(),
  closeReasons: z.array(z.string().max(400)).max(5),
  replyToAuthor: z.string().max(1_500).optional(),
});
export type ReviewDecision = z.infer<typeof ReviewDecision>;

/**
 * #79.3, enforced in code after the judge: "Must-fix" holds only BLOCKER and MAJOR. MINOR moves to
 * should-fix and NIT to nits, ahead of what was there (the caps bound model output; a moved finding
 * is never dropped). A REQUEST_CHANGES with nothing left to must-fix becomes MERGE; CLOSE and
 * low-quality decisions are left alone.
 */
export function normaliseDecision(
  d: ReviewDecision,
  /** A Security or Links reviewer returned BLOCK: code never turns that review into MERGE. */
  reviewerBlocked = false,
  /**
   * #89: per file, new-side lines whose only change is a link target. A finding outside "Links &
   * sources" on such a line is about wording the pull request did not change: it moves to
   * outOfScope.
   */
  targetOnly: ReadonlyMap<string, ReadonlySet<number>> = new Map(),
): ReviewDecision {
  // Security is never moved: in a security cheat sheet a URL can be the content (#92 review).
  const outside = (i: Item) =>
    i.dimension !== 'Links & sources' &&
    i.dimension !== 'Security' &&
    i.line !== undefined &&
    targetOnly.get(i.file)?.has(i.line) === true;
  const moved = [...d.mustFix, ...d.shouldFix, ...d.nits].filter(outside);
  const inScope = (list: readonly Item[]) => list.filter((i) => !outside(i));
  const all = inScope(d.mustFix);
  const minor = all.filter((i) => i.severity === 'MINOR');
  const nit = all.filter((i) => i.severity === 'NIT');
  const mustFix = all.filter((i) => i.severity === 'BLOCKER' || i.severity === 'MAJOR');
  const verdict =
    d.verdict === 'REQUEST_CHANGES' && mustFix.length === 0 && !d.lowQuality && !reviewerBlocked
      ? 'MERGE'
      : d.verdict;
  return {
    ...d,
    verdict,
    mustFix,
    shouldFix: [...minor, ...inScope(d.shouldFix)],
    nits: [...nit, ...inScope(d.nits)],
    outOfScope: [...d.outOfScope, ...moved],
  };
}
