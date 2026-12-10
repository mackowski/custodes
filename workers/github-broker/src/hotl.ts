import { mentionsIn, pingProblem } from '@custodes/core';
import type { BrokerRequest } from '@custodes/schema';
import type { BrokerEnv } from './env.js';
import { policy } from './policy.js';
import { AuditStore } from './store.js';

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
const HOTL_TYPES = ['issue.comment', 'issue.label.remove'] as const;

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
  // Every other action of this agent needs an approval in its policy.
  if (a.type !== 'issue.comment' && a.type !== 'issue.label.remove') return null;
  if (snap === undefined) return 'hotl: a direct write needs the snapshot the agent read';
  // Issues only, for both classes: on a pull request a waiting_author comment can name a failed
  // check (contributor text) or list open review points, which the class cannot tell from a status
  // question, and HELP_WANTED removal is no designed pull-request move (security review of #207,
  // passes 3 and 4; operator decision 2026-12-10, option a).
  if ('headSha' in snap) return 'hotl: direct writes go on issues only';
  // Check-then-act: the counts below read audit rows written after GitHub is called. They hold
  // because each agent instance runs one run at a time (`busy`) and the runtime runs tool calls in
  // order; re-check if dispatch ever runs writes in parallel (security review of #188, Info).
  const audit = new AuditStore(env.AUDIT);
  const since = (ms: number) => new Date(now.getTime() - ms).toISOString();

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
    if (
      (await audit.countActionsSince(
        req.agentId,
        a.repo,
        [a.type],
        since(PING_COOLDOWN_MS),
        a.issue,
      )) > 0
    )
      return 'hotl: status ping cooldown (5 days per item)';
  } else {
    if (a.labels.length !== 1 || a.labels[0]?.toLowerCase() !== 'help_wanted')
      return 'hotl: only HELP_WANTED, alone, may be removed';
    if (snap.assignees.length === 0) return 'hotl: target not assigned';
    if (!snap.labels.some((l) => l.toLowerCase() === 'help_wanted'))
      return 'hotl: target does not carry HELP_WANTED';
    if (
      (await audit.countActionsSince(
        req.agentId,
        a.repo,
        [a.type],
        since(LABEL_COOLDOWN_MS),
        a.issue,
      )) > 0
    )
      return 'hotl: HELP_WANTED removal cooldown (90 days per item)';
  }
  if (
    (await audit.countActionsSince(req.agentId, a.repo, HOTL_TYPES, since(86_400_000))) >=
    HOTL_WRITES_PER_DAY
  )
    return `hotl: daily cap of ${HOTL_WRITES_PER_DAY} on ${a.repo} reached`;
  return null;
}
