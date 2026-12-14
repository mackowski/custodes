import { mentionsIn, pingProblem } from '@custodes/core';
import type { BacklogVerdict, BrokerAction, IssueSnapshot, PullSnapshot } from '@custodes/schema';

/**
 * backlog-review's HOTL classes (#132 cutover, operator decisions 2026-12-03): the only actions
 * that run directly through the broker. Everything else goes into one broker approval per verdict
 * (ADR 0032). The class is the action's shape (`hotlClass`); whether it may act now is the guard
 * (`hotlGuard`: quiet, cooldowns, caps), and a class whose guard fails is deferred. Decided by code
 * from typed fields only (the verdict's state and evidence enums, the action's type and labels),
 * never from free text; the enums are still chosen by the model, so an injection can choose them
 * too (threat model H1). The policy lets every `issue.comment`, `issue.label.remove` and
 * `issue.label.add` act (`mode: hotl` with the rest in `requiresApproval`); this narrows each to
 * one class (the label add since the operator decisions on #132 of 2026-12-11). The
 * broker repeats these limits on every direct write (`workers/github-broker/src/hotl.ts`, ADR 0021):
 * keep both in step.
 */
export const HOTL_CLASSES = [
  'status_ping',
  'help_wanted_removal',
  'full_review_label',
  'ci_approve',
  'help_wanted_add',
] as const;
export type HotlClass = (typeof HOTL_CLASSES)[number];
/** Classes whose direct writes take no HOTL slot (the runtime's `hotlExempt`). */
export const HOTL_EXEMPT_TYPES = ['pr.ci.approve'] as const;

/** The trigger label of the full-review handoff (ADR 0024): the only label backlog-review adds on its own. */
export const FULL_REVIEW_LABEL = 'custodes_cheatsheet_review';
/**
 * At most one HOTL full-review label add per pull request in 7 days (operator decisions on #132,
 * 2026-12-11): bounds the once-per-head check's `committed`-date shortcut (`brokerEvidence`).
 */
export const FULL_REVIEW_LABEL_COOLDOWN_MS = 7 * 24 * 3_600_000;
/**
 * At most one full-review label add per run (operator decision on #212, 2026-12-11, option D):
 * cheatsheet-review runs one deep pass per repository at a time (ADR 0027, decision 1), so reviews
 * started side by side would skip it. Runs are hourly and a review is capped at 30 minutes.
 */
export const FULL_REVIEW_LABELS_PER_RUN = 1;
/**
 * A pull request carrying the full-review label and changed within this window means a review is
 * running (the add itself changes `updated_at`; the review ends within 30 minutes, ADR 0026). A
 * label left behind by a failed review stops counting after it, so it cannot block adds for good.
 */
export const REVIEW_IN_FLIGHT_MS = 3_600_000;

/** Whether a cheatsheet-review run is likely in progress in this repository (code only). */
export function fullReviewRunning(
  pulls: readonly { labels: readonly { name: string }[]; updated_at: string }[],
  now: Date,
): boolean {
  const label = FULL_REVIEW_LABEL.toLowerCase();
  return pulls.some(
    (p) =>
      p.labels.some((l) => l.name.toLowerCase() === label) &&
      // Written so a date that does not parse (NaN) counts as running: fails safe (no add).
      !(now.getTime() - Date.parse(p.updated_at) >= REVIEW_IN_FLIGHT_MS),
  );
}

/** A status question is short (backlog rules: "one short status question"). */
export const STATUS_PING_MAX_CHARS = 600;
/** No second HOTL comment on one item within the comment cooldown (operator preferences: 5 days). */
export const HOTL_COMMENT_COOLDOWN_MS = 5 * 24 * 3_600_000;
/**
 * At most one HOTL `HELP_WANTED` removal per item within the verdict retention: a maintainer who
 * adds the label back meant it (security review r2 of #188, M1).
 */
export const HOTL_LABEL_COOLDOWN_MS = 90 * 24 * 3_600_000;
/** HOTL writes a day for a start (decisions 2026-12-03), on top of MAX_HOTL_WRITES_PER_TREE. */
export const HOTL_WRITES_PER_DAY = 5;
/**
 * Direct CI approvals a rolling day (ADR 0032, operator decision 2026-12-14), outside
 * HOTL_WRITES_PER_DAY; the broker holds the same cap (`CI_APPROVALS_PER_DAY` in its hotl.ts).
 */
export const CI_APPROVALS_PER_DAY = 10;
/**
 * A status ping only on an item quiet this long by the broker's read (`updated_at`), not by the
 * model's evidence (operator preferences: the author gets 5 days; security review r4 of #188).
 */
export const STATUS_PING_QUIET_MS = 5 * 24 * 3_600_000;

/** What code knows besides the verdict: the target as the broker read it, and the clock. */
export interface HotlContext {
  snapshot: IssueSnapshot | PullSnapshot;
  now: Date;
  /** The repository's listed maintainers (`policy.maintainers`). */
  maintainers?: readonly string[];
  /**
   * The verdict's status ping waits for its guard (deferred, ADR 0032): then a `HELP_WANTED`
   * removal in the same verdict is the only direct write left and may act.
   */
  pingWaits?: boolean;
}

/** Evidence types that mean a comment is about something else than a status question. */
const NOT_A_PING = new Set(['merged_pr', 'unresolved_thread', 'ci_fail', 'review']);

/**
 * The HOTL class of one action of one verdict (its shape), or undefined (an approval). The ping and the removal go
 * on issues only (security review of #207, passes 3 and 4); the full-review label is the only
 * pull-request action that acts (ADR 0030), everything else on a pull request goes into an approval.
 * - `status_ping`: the only comment of a `waiting_author` verdict whose evidence is the
 *   `last_activity` that made it due and nothing that marks a review, a failed check or a close,
 *   that mentions none of the repository's listed `maintainers` (a ping asks the author; the
 *   broker would let a maintainer be mentioned: security review r3 of #188) and has no item
 *   reference or link syntax (`pingProblem`: security review of #188). Whether the item is quiet
 *   for STATUS_PING_QUIET_MS by the broker's read is the guard's (`not_quiet`).
 * - `help_wanted_removal`: removing `HELP_WANTED` alone from an assigned item (the broker's read),
 *   when the verdict has no status ping (one HOTL write per verdict, because a second direct write
 *   carries no snapshot and the broker refuses it: lean review of #188; the ping goes first,
 *   operator decision 2026-12-10, and the removal waits for an approval; when the ping's guard
 *   defers it, `pingWaits`, the removal is the verdict's only direct write and acts) and does not also propose an
 *   assignment (that waits for the operator; removing the label first would hide an unassigned
 *   issue from volunteers: security review r2 of #188, L1).
 */
export function hotlClass(
  v: BacklogVerdict,
  a: BrokerAction,
  ctx: HotlContext,
): HotlClass | undefined {
  if (a.type === 'pr.ci.approve') return isCiApprove(v, a, ctx) ? 'ci_approve' : undefined;
  if (a.type === 'issue.label.add')
    return isFullReviewLabel(v, a, ctx)
      ? 'full_review_label'
      : isHelpWantedAdd(v, a, ctx)
        ? 'help_wanted_add'
        : undefined;
  if (a.type === 'issue.label.remove')
    // Issues only (security review of #207, pass 4): no designed pull-request move.
    return v.target.kind === 'issue' &&
      !('headSha' in ctx.snapshot) &&
      a.labels.length === 1 &&
      v.actions.filter((x) => x.type === 'issue.label.remove').length === 1 &&
      a.labels[0]?.toLowerCase() === 'help_wanted' &&
      !v.actions.some((x) => x.type === 'issue.assign' || x.type === 'issue.unassign') &&
      (ctx.pingWaits === true || statusPingOf(v, ctx) === undefined) &&
      ctx.snapshot.assignees.length > 0 &&
      ctx.snapshot.labels.some((l) => l.toLowerCase() === 'help_wanted')
      ? 'help_wanted_removal'
      : undefined;
  return a.type === 'issue.comment' && isStatusPing(v, a, ctx) ? 'status_ping' : undefined;
}

/**
 * `full_review_label` (operator decisions on #132, 2026-12-11, option a): the single label add of a
 * `needs_full_review` verdict on an open pull request, adding only the full-review trigger label the
 * broker read as absent. The broker's 3 a day cap (`TRIGGER_LABEL_DAILY_CAP`) and the once-per-head
 * evidence check still apply; the OWASP review it starts waits for the operator (ADR 0024).
 */
function isFullReviewLabel(
  v: BacklogVerdict,
  a: Extract<BrokerAction, { type: 'issue.label.add' }>,
  ctx: HotlContext,
): boolean {
  const label = FULL_REVIEW_LABEL.toLowerCase();
  return (
    v.target.kind === 'pull' &&
    'headSha' in ctx.snapshot &&
    ctx.snapshot.state === 'open' &&
    v.state === 'needs_full_review' &&
    v.actions.filter((x) => x.type === 'issue.label.add').length === 1 &&
    a.labels.length === 1 &&
    a.labels[0]?.toLowerCase() === label &&
    !ctx.snapshot.labels.some((l) => l.toLowerCase() === label)
  );
}

/**
 * `ci_approve` (ADR 0032, operator decision 2026-12-14): the single CI approval of a verdict on an
 * open pull request, for the head the broker read. The broker checks that every changed file is
 * Markdown (`ciApproveProblem`) and refuses otherwise; a refusal is the e-mail's to show.
 */
function isCiApprove(
  v: BacklogVerdict,
  a: Extract<BrokerAction, { type: 'pr.ci.approve' }>,
  ctx: HotlContext,
): boolean {
  return (
    v.target.kind === 'pull' &&
    'headSha' in ctx.snapshot &&
    ctx.snapshot.state === 'open' &&
    ctx.snapshot.headSha === a.headSha &&
    v.actions.filter((x) => x.type === 'pr.ci.approve').length === 1
  );
}

/**
 * `help_wanted_add` (ADR 0032, operator decision 2026-12-14): adding `HELP_WANTED` alone to an
 * open issue nobody is assigned to and that does not carry it, as the verdict's only label add and
 * with no assignment or close proposed. The timeline rules (no open linked pull request, never after a
 * maintainer removed it: `helpWantedAddProblem`) are read by the agent before it acts.
 */
function isHelpWantedAdd(
  v: BacklogVerdict,
  a: Extract<BrokerAction, { type: 'issue.label.add' }>,
  ctx: HotlContext,
): boolean {
  return (
    v.target.kind === 'issue' &&
    !('headSha' in ctx.snapshot) &&
    ctx.snapshot.state === 'open' &&
    ctx.snapshot.assignees.length === 0 &&
    v.actions.filter((x) => x.type === 'issue.label.add').length === 1 &&
    !v.actions.some(
      (x) => x.type === 'issue.assign' || x.type === 'issue.unassign' || x.type === 'issue.close',
    ) &&
    a.labels.length === 1 &&
    a.labels[0]?.toLowerCase() === 'help_wanted' &&
    !ctx.snapshot.labels.some((l) => l.toLowerCase() === 'help_wanted')
  );
}

/** The verdict's status ping (its class holds), if it has one. */
export function statusPingOf(
  v: BacklogVerdict,
  ctx: HotlContext,
): Extract<BrokerAction, { type: 'issue.comment' }> | undefined {
  return v.actions.find(
    (x): x is Extract<BrokerAction, { type: 'issue.comment' }> =>
      x.type === 'issue.comment' && isStatusPing(v, x, ctx),
  );
}

function isStatusPing(
  v: BacklogVerdict,
  a: Extract<BrokerAction, { type: 'issue.comment' }>,
  ctx: HotlContext,
): boolean {
  const maintainers = ctx.maintainers ?? [];
  return (
    // Issues only (security review of #207, pass 3; operator decision 2026-12-10, option a): on a
    // pull request a waiting_author comment can name a failed check or list open review points.
    v.target.kind === 'issue' &&
    !('headSha' in ctx.snapshot) &&
    v.state === 'waiting_author' &&
    v.actions.filter((x) => x.type === 'issue.comment').length === 1 &&
    v.evidence.some((e) => e.type === 'last_activity') &&
    !v.evidence.some((e) => NOT_A_PING.has(e.type)) &&
    a.body.length <= STATUS_PING_MAX_CHARS &&
    pingProblem(a.body) === null &&
    !mentionsIn(a.body).some((m) => maintainers.some((x) => x.toLowerCase() === m.toLowerCase()))
  );
}

/** The class shown for a HOTL action in the summary e-mail (by its type and labels). */
export function hotlLabel(a: BrokerAction): string {
  // The class, not a past tense: a row may say `halted` or `stale` (security review r7 of #188).
  if (a.type === 'issue.comment') return 'status ping';
  if (a.type === 'pr.ci.approve') return 'CI approval';
  const helpWanted = (labels: readonly string[]) =>
    labels.some((l) => l.toLowerCase() === 'help_wanted');
  if (a.type === 'issue.label.add')
    return helpWanted(a.labels) ? 'HELP_WANTED added' : 'full review requested';
  if (a.type === 'issue.label.remove')
    return helpWanted(a.labels) ? 'HELP_WANTED removal' : 'label removal';
  return a.type;
}

/**
 * Why a HOTL class may not act now (ADR 0032): the action is deferred and tried again at
 * `retryAfter`, with no model call, if the item has not changed by then.
 * - `not_quiet`: a status ping on an item changed within STATUS_PING_QUIET_MS.
 * - `cooldown`: the class already wrote on the item within its cooldown.
 * - `run_cap`: the full-review label was added once in this run already.
 * - `review_running`: a full review runs in the repository.
 * - `daily_cap`: the run tree's or the day's HOTL writes are used up (the dispatcher's slot).
 * - `next_run`: another HOTL write on the item comes first in this run (one per verdict).
 */
export const DEFER_REASONS = [
  'not_quiet',
  'cooldown',
  'run_cap',
  'review_running',
  'daily_cap',
  'next_run',
] as const;
export type DeferReason = (typeof DEFER_REASONS)[number];

/** A deferred action that has not acted after this long is listed under "Needs a look". */
export const DEFER_MAX_MS = 7 * 24 * 3_600_000;

/** The cooldown of each class: no second direct write of it on one item within this. */
export const HOTL_COOLDOWN_MS: Readonly<Record<HotlClass, number>> = {
  status_ping: HOTL_COMMENT_COOLDOWN_MS,
  help_wanted_removal: HOTL_LABEL_COOLDOWN_MS,
  full_review_label: FULL_REVIEW_LABEL_COOLDOWN_MS,
  // No cooldown: CI approvals are bounded by the head (one per head) and the daily cap.
  ci_approve: 0,
  help_wanted_add: HOTL_LABEL_COOLDOWN_MS,
};

/** What the guard knows besides the class: the broker's read, the clock and this run's state. */
export interface GuardState {
  snapshot: IssueSnapshot | PullSnapshot;
  now: Date;
  /** The class already wrote on this item within its cooldown (D1 and this DO's marks). */
  inCooldown: boolean;
  /** A full review runs in the repository (`fullReviewRunning`). */
  reviewRunning: boolean;
  /** Full-review label adds this run so far. */
  reviewAdds: number;
  /** Direct CI approvals in the last 24 hours, this run's included. */
  ciToday?: number;
}

/** Why `c` may not act now, or null (the guard). Code only, from the broker's read and counts. */
export function hotlGuard(c: HotlClass, g: GuardState): DeferReason | null {
  if (g.inCooldown) return 'cooldown';
  // Written so a date that does not parse (NaN) defers.
  if (
    c === 'status_ping' &&
    !(g.now.getTime() - Date.parse(g.snapshot.updatedAt) >= STATUS_PING_QUIET_MS)
  )
    return 'not_quiet';
  if (c === 'full_review_label') {
    if (g.reviewRunning) return 'review_running';
    if (g.reviewAdds >= FULL_REVIEW_LABELS_PER_RUN) return 'run_cap';
  }
  if (c === 'ci_approve' && (g.ciToday ?? 0) >= CI_APPROVALS_PER_DAY) return 'daily_cap';
  return null;
}

/**
 * When a deferred action is tried again: the item quiet for 5 days, the end of the cooldown since
 * the last write, a day for the daily cap, the next run for the rest.
 */
export function retryAfter(
  reason: DeferReason,
  c: HotlClass,
  ctx: { now: Date; updatedAt: string; lastWrite?: Date },
): Date {
  const at = (ms: number) => new Date(ms);
  if (reason === 'not_quiet') {
    const t = Date.parse(ctx.updatedAt);
    return at((Number.isFinite(t) ? t : ctx.now.getTime()) + STATUS_PING_QUIET_MS);
  }
  if (reason === 'cooldown') return at((ctx.lastWrite ?? ctx.now).getTime() + HOTL_COOLDOWN_MS[c]);
  if (reason === 'daily_cap') return at(ctx.now.getTime() + 24 * 3_600_000);
  return ctx.now;
}
