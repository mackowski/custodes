import { isNewPublicIssue } from '../triage/route.js';
import { MAINTAINER_ASSOCIATIONS } from '../pr-gate/rules.js';
import type { PublicIssue, PublicPull } from '../triage/github.js';

/** Issues one run reviews at most (threat model backlog-review, D1). */
export const MAX_ISSUES_PER_RUN = 20;
/** Pull requests one run reviews at most (#132 v2), on top of the issues. */
export const MAX_PULLS_PER_RUN = 10;
/**
 * A pull request is reviewed only once untouched this long (#132 v2): pr-gate closes PRs that break
 * the contributing guide about 30-35 minutes after their last change, so one still open after six
 * hours was passed or flagged by pr-gate. No channel between the agents is needed (#140). Six hours,
 * not a day: operator decision 2026-12-01 (#132).
 */
export const PULL_SETTLE_MS = 6 * 3_600_000;
/** A verdict older than this is reviewed again even if the issue did not change (#132). */
export const VERDICT_MAX_AGE_MS = 72 * 3_600_000;

/** The last verdict stored for an issue: the `updated_at` it saw and when it was made. */
export interface LastVerdict {
  issueUpdatedAt: string;
  at: string;
}

/**
 * The issues the next run reviews, chosen by code (no model, #132 v1): open issues outside triage's
 * new-issue stream that changed since their last verdict or whose verdict is at least 72 hours
 * old. Never-reviewed issues first, then the oldest verdict, then the lowest number; at most
 * MAX_ISSUES_PER_RUN, so a burst of changes on many issues cannot take the whole budget in one run.
 */
export function selectIssues(
  open: readonly PublicIssue[],
  last: ReadonlyMap<number, LastVerdict>,
  now: Date,
  max = MAX_ISSUES_PER_RUN,
): number[] {
  // GitHub lists pull requests on the issues endpoint; v2 reads them through `pulls` instead.
  const eligible = open.filter(
    (i) => (i.pull_request === undefined || i.pull_request === null) && !isNewPublicIssue(i),
  );
  return dueNumbers(eligible, last, now, max);
}

/**
 * The pull requests the next run reviews (#132 v2), chosen by code: open, not a draft, not by a
 * maintainer or a bot, untouched for PULL_SETTLE_MS, and changed since their last verdict or with
 * a verdict at least 72 hours old. Same order as issues; at most MAX_PULLS_PER_RUN.
 */
export function selectPulls(
  open: readonly PublicPull[],
  last: ReadonlyMap<number, LastVerdict>,
  now: Date,
  max = MAX_PULLS_PER_RUN,
): number[] {
  const eligible = open.filter((p) => {
    if (p.state !== 'open' || p.draft === true) return false;
    if (p.user === null || p.user.type === 'Bot') return false;
    if (MAINTAINER_ASSOCIATIONS.has(p.author_association ?? '')) return false;
    return now.getTime() - Date.parse(p.updated_at) >= PULL_SETTLE_MS;
  });
  return dueNumbers(eligible, last, now, max);
}

/**
 * Whether the item changed after the stored time: later, not just different, because after the
 * agent's own write the row keeps the time after that write (#132 cutover, self-trigger fix). A
 * time that does not parse counts as a change when it differs.
 */
export function changedSince(stored: string, current: string): boolean {
  const s = Date.parse(stored);
  const c = Date.parse(current);
  return Number.isFinite(s) && Number.isFinite(c) ? c > s : stored !== current;
}

/**
 * One rule for both kinds: never reviewed, changed since the last verdict, or a verdict at least
 * 72 hours old; never-reviewed first, then the oldest verdict, then the lowest number; at most `max`.
 */
function dueNumbers(
  items: readonly { number: number; updated_at: string }[],
  last: ReadonlyMap<number, LastVerdict>,
  now: Date,
  max: number,
): number[] {
  const due = items.filter((i) => {
    const v = last.get(i.number);
    if (!v) return true;
    return (
      changedSince(v.issueUpdatedAt, i.updated_at) ||
      now.getTime() - Date.parse(v.at) >= VERDICT_MAX_AGE_MS
    );
  });
  const age = (n: number) => {
    const v = last.get(n);
    return v ? Date.parse(v.at) : -Infinity;
  };
  return due
    .map((i) => i.number)
    .sort((a, b) => age(a) - age(b) || a - b)
    .slice(0, max);
}
