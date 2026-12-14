import { helpWantedAddProblem, mentionsIn, pingProblem } from '@custodes/core';
import type { BrokerRequest } from '@custodes/schema';
import type { BrokerEnv } from './env.js';
import { policy } from './policy.js';
import { AuditStore } from './store.js';
import { readTimeline } from './thread.js';

/**
 * backlog-review's HOTL class limits, enforced by the broker (ADR 0021: a HOTL class needs its hard
 * limits in the broker; operator decision on #188, 2026-12-09, option B). The agent applies the
 * same rules first (`workers/agents/src/agents/backlog-review/hotl.ts`); these hold even if its
 * code is wrong. Constants in code, like `ciApproveProblem`: changing one is a reviewed broker PR.
 */
export const HOTL_AGENT = 'backlog-review';
export const PING_MAX_CHARS = 600;
export const PING_QUIET_MS = 5 * 24 * 3_600_000;
export const PING_COOLDOWN_MS = 5 * 24 * 3_600_000;
export const LABEL_COOLDOWN_MS = 90 * 24 * 3_600_000;
export const HOTL_WRITES_PER_DAY = 5;
/** The one label backlog-review adds without an approval (operator decisions on #132, 2026-12-11). */
export const FULL_REVIEW_LABEL = 'custodes_cheatsheet_review';
/** One direct full-review label add per pull request in 7 days. */
export const FULL_REVIEW_COOLDOWN_MS = 7 * 24 * 3_600_000;
const HOTL_TYPES = ['issue.comment', 'issue.label.remove', 'issue.label.add'] as const;
/**
 * Direct CI approvals a rolling day per repository (ADR 0032, operator decision 2026-12-14): not
 * part of HOTL_WRITES_PER_DAY; only approvals without an approval id count.
 */
export const CI_APPROVALS_PER_DAY = 10;

/**
 * Why a direct (no approval) write by backlog-review breaks its class limits, or null. Runs after
 * the thread check, so `req.snapshot` equals the broker's own fresh read of the target. A failed
 * audit query throws before anything runs on GitHub.
 */
export async function hotlProblem(
  env: BrokerEnv,
  req: BrokerRequest,
  now: Date,
): Promise<string | null> {
  const a = req.action;
  const snap = req.snapshot;
  // Check-then-act: the counts below read audit rows written after GitHub is called. They hold
  // because each agent instance runs one run at a time (`busy`) and the runtime runs tool calls in
  // order; re-check if dispatch ever runs writes in parallel (security review of #188, Info).
  const audit = new AuditStore(env.AUDIT);
  const since = (ms: number) => new Date(now.getTime() - ms).toISOString();
  // CI approval of a Markdown-only pull request (ADR 0032): `ciApproveProblem` checks the files
  // and the head again after this; here the pull request as the agent read it, and the CI cap.
  if (a.type === 'pr.ci.approve') {
    if (snap === undefined) return 'hotl: a direct write needs the snapshot the agent read';
    if (!('headSha' in snap)) return 'hotl: CI approval goes on pull requests only';
    if (snap.state !== 'open') return 'hotl: target not open';
    if (snap.headSha !== a.headSha) return 'hotl: CI approval is not for the head read';
    const n = await audit.countActionsSince(
      req.agentId,
      a.repo,
      ['pr.ci.approve'],
      since(86_400_000),
      undefined,
      { directOnly: true },
    );
    return n >= CI_APPROVALS_PER_DAY
      ? `hotl: daily CI approval cap of ${CI_APPROVALS_PER_DAY} on ${a.repo} reached`
      : null;
  }
  // Every other action of this agent runs only behind an approval: a type this function does not
  // handle is refused, so a policy change that drops an action from requiresApproval cannot open
  // an unbounded direct write (ADR 0032).
  if (a.type !== 'issue.comment' && a.type !== 'issue.label.remove' && a.type !== 'issue.label.add')
    return `hotl: ${a.type} needs an approval`;
  if (snap === undefined) return 'hotl: a direct write needs the snapshot the agent read';
  /**
   * Whether this agent wrote this action type on this item within `ms` (its cooldown); for a label
   * class only writes of the class's one label count, approved or direct.
   */
  const label = a.type === 'issue.comment' ? undefined : a.labels[0];
  const recent = async (ms: number) =>
    (await audit.countActionsSince(
      req.agentId,
      a.repo,
      [a.type],
      since(ms),
      a.issue,
      label === undefined ? {} : { label },
    )) > 0;
  // Only direct writes count: approved writes (ADR 0032) do not use up the HOTL budget.
  const dailyCap = async () =>
    (await audit.countActionsSince(req.agentId, a.repo, HOTL_TYPES, since(86_400_000), undefined, {
      directOnly: true,
    })) >= HOTL_WRITES_PER_DAY
      ? `hotl: daily cap of ${HOTL_WRITES_PER_DAY} on ${a.repo} reached`
      : null;

  // The full-review handoff (operator decisions on #132, 2026-12-11, option a): the trigger label
  // alone, added to an open pull request that does not carry it, once per pull request in 7 days.
  // act() caps it at 3 a day (TRIGGER_LABEL_DAILY_CAP) before this runs; the OWASP review it
  // starts still waits for the operator's approval (ADR 0024). The 7 days bound the once-per-head
  // evidence check's `committed`-date shortcut (runtime-host `brokerEvidence`).
  // HELP_WANTED on an unclaimed issue (ADR 0032, operator decision 2026-12-14): open, nobody
  // assigned, no open pull request linking it, never after a maintainer removed it, one add per
  // item per 90 days (any add of HELP_WANTED on the item counts, approved or direct).
  if (
    a.type === 'issue.label.add' &&
    a.labels.length === 1 &&
    a.labels[0]?.toLowerCase() === 'help_wanted'
  ) {
    if ('headSha' in snap) return 'hotl: HELP_WANTED goes on issues only';
    if (snap.state !== 'open') return 'hotl: target not open';
    if (snap.assignees.length > 0) return 'hotl: target is assigned';
    if (snap.labels.some((l) => l.toLowerCase() === 'help_wanted'))
      return 'hotl: target already carries HELP_WANTED';
    if (await recent(LABEL_COOLDOWN_MS)) return 'hotl: HELP_WANTED add cooldown (90 days per item)';
    const timeline = await readTimeline(env, req.agentId, req.runId, a.repo, a.issue);
    if (!timeline.ok) return 'hotl: cannot read the timeline';
    const block = helpWantedAddProblem(timeline.items, policy.maintainers[a.repo] ?? []);
    if (block === 'open_linked_pr') return 'hotl: an open pull request links the issue';
    if (block === 'maintainer_removed') return 'hotl: a maintainer removed HELP_WANTED';
    return dailyCap();
  }
  if (a.type === 'issue.label.add') {
    if (a.labels.length !== 1 || a.labels[0]?.toLowerCase() !== FULL_REVIEW_LABEL)
      return `hotl: only ${FULL_REVIEW_LABEL} or HELP_WANTED, alone, may be added`;
    if (!('headSha' in snap)) return 'hotl: the full-review label goes on pull requests only';
    if (snap.state !== 'open') return 'hotl: target not open';
    if (snap.labels.some((l) => l.toLowerCase() === FULL_REVIEW_LABEL))
      return `hotl: target already carries ${FULL_REVIEW_LABEL}`;
    if (await recent(FULL_REVIEW_COOLDOWN_MS))
      return 'hotl: full-review label cooldown (7 days per pull request)';
    return dailyCap();
  }
  // Issues only, for both other classes: on a pull request a waiting_author comment can name a
  // failed check (contributor text) or list open review points, which the class cannot tell from a
  // status question, and HELP_WANTED removal is no designed pull-request move (security review of
  // #207, passes 3 and 4; operator decision 2026-12-10, option a).
  if ('headSha' in snap) return 'hotl: direct writes go on issues only';

  if (a.type === 'issue.comment') {
    if (a.body.length > PING_MAX_CHARS)
      return `hotl: status ping over ${PING_MAX_CHARS} characters`;
    const maintainers = (policy.maintainers[a.repo] ?? []).map((m) => m.toLowerCase());
    if (mentionsIn(a.body).some((m) => maintainers.includes(m.toLowerCase())))
      return 'hotl: status ping mentions a maintainer';
    const plain = pingProblem(a.body);
    if (plain === 'item_reference') return 'hotl: status ping references another item';
    if (plain === 'link_syntax') return 'hotl: status ping contains link syntax';
    if (snap.state !== 'open') return 'hotl: target not open';
    // Written so a date that does not parse (NaN) refuses.
    if (!(now.getTime() - Date.parse(snap.updatedAt) >= PING_QUIET_MS))
      return 'hotl: target not quiet for 5 days';
    if (await recent(PING_COOLDOWN_MS)) return 'hotl: status ping cooldown (5 days per item)';
  } else {
    if (a.labels.length !== 1 || a.labels[0]?.toLowerCase() !== 'help_wanted')
      return 'hotl: only HELP_WANTED, alone, may be removed';
    if (snap.assignees.length === 0) return 'hotl: target not assigned';
    if (!snap.labels.some((l) => l.toLowerCase() === 'help_wanted'))
      return 'hotl: target does not carry HELP_WANTED';
    if (await recent(LABEL_COOLDOWN_MS))
      return 'hotl: HELP_WANTED removal cooldown (90 days per item)';
  }
  // Every class shares the 5 direct writes a rolling day per repository.
  return dailyCap();
}
