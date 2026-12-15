import { z } from 'zod';

// A leaf module (zod only): admin, runtime and self-improvement all import it without a cycle.

/**
 * backlog-review's item states (#132, golden case 001), plus `unknown`: an item that maps to no
 * known state goes to a human. Scored against the golden case; never decides a write.
 */
export const BacklogState = z.enum([
  'close',
  'needs_full_review',
  'needs_rereview',
  'waiting_author',
  'waiting_maintainer',
  'ready_to_merge',
  'needs_fix_by_us',
  'untriaged_leave_to_triage',
  'no_action',
  'unknown',
]);
export type BacklogState = z.infer<typeof BacklogState>;

/**
 * Agents whose approvals come from a verdict with a state the operator can correct (ADR 0033): the
 * approval page offers "Wrong verdict" and the broker accepts it for these only.
 */
export const WRONG_VERDICT_AGENTS: ReadonlySet<string> = new Set(['backlog-review']);

/** The longest note a "Wrong verdict" rejection may carry (ADR 0033). */
export const WRONG_VERDICT_NOTE_MAX = 300;

/**
 * "Wrong verdict" (ADR 0033, ADR 0029 amendment): the operator rejects a backlog-review approval
 * and says which state was right, with a short note. Sent by the approval page, stored by the
 * broker on the approval record.
 */
export const WrongVerdict = z.strictObject({
  operatorState: BacklogState,
  note: z.string().max(WRONG_VERDICT_NOTE_MAX),
});
export type WrongVerdict = z.infer<typeof WrongVerdict>;

/** A stored "Wrong verdict": what the operator sent and when the broker recorded it. */
export const WrongVerdictRecord = WrongVerdict.extend({ at: z.iso.datetime() });
export type WrongVerdictRecord = z.infer<typeof WrongVerdictRecord>;
