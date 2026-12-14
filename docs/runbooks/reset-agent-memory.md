# Reset an agent's memory (AISVS 8.3.2)

What each agent remembers between runs, how long it keeps it, and how the operator wipes it when it
is wrong, poisoned or no longer wanted. Owner of every step: the operator. A Claude Code session
may write the pull requests below; it never runs `wrangler d1 execute --remote`, `wrangler delete`
or a deploy (CLAUDE.md invariant 5), and Cloudflare MCP calls stay read-only (invariant 6).

## What is kept, and for how long

Every agent instance is a Durable Object named after its repository (`owasp-cheatsheetseries`,
`custodes-sandbox`; `workers/agents/src/instances.ts`). Its SQLite holds the Agents SDK's own
tables (`setState` state, schedules, Workflow tracking rows) plus the tables below.

| Worker / store                                             | What                                                                                                                                           | Retention in code                                                                                |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `custodes-pr-gate`, `PrGateAgent`                          | state (`day`, `closesToday`, `evaluationsToday`, `lastPollAt`, `lastErrors`); `decisions` (latest outcome per PR, with title and detail)       | state overwritten; **`decisions`: none**                                                         |
|                                                            | `events` (what the summary e-mail reports); `evaluations` (today's count per PR); `model_comparisons` (Jev vs Clef, numbers and ids)           | `events` 30 days after reported; `evaluations` today only; `model_comparisons` 180 days          |
| `custodes-cheatsheet-review`, `CheatsheetReviewAgent`      | `reviews` (ids and outcomes, no content); SDK Workflow tracking rows; state                                                                    | 180 days, both (`ensureSchema`)                                                                  |
| `custodes-triage`, `TriageAgent`                           | `assessments` (model assessment per issue); `failures` (attempt counts); `issue_context` (GitHub facts and the author's text for the card)     | **`assessments`, `failures`: none**; `issue_context` deleted once digested or the issue closed   |
| `custodes-triage`, `ProposalReviewAgent` (specialist)      | `jobs` (queue); `results` (one model result per issue); state (`jobsToday`, `lastErrors`)                                                      | jobs deleted when done; **`results`: none** (replaced per issue)                                 |
| `custodes-triage-apply`, `TriageApplyAgent`                | SDK tables only                                                                                                                                | n/a                                                                                              |
| `custodes-backlog-review`, `BacklogReviewAgent`: run store | `runtime_runs` (run tree, spend, HOTL write count, `killed`); `runtime_events` (model text and tool arguments, capped and redacted)            | 14 days, daily prune at 03:23 UTC (`RunStore.prune`, ADR 0023)                                   |
| `custodes-backlog-review`, `BacklogReviewAgent`: other     | `hotl_marks` (HOTL writes, for the cooldowns); `summary_counts` (stop and fallback counts for the next e-mail)                                 | `hotl_marks` 90 days, pruned on each write; `summary_counts` cleared when an e-mail reports them |
| D1 `custodes-backlog` (written only by backlog-review)     | `verdicts` (state, confidence, evidence, model reason capped at 2,000 characters); `verdict_actions` (each routed action and its result)       | 90 days, pruned at the start of every run (`VerdictStore.prune`)                                 |
| `custodes-self-improvement`, `SelfImprovementAgent`        | `spend:<day>` storage keys (one number per UTC day); it reads `custodes-backlog` read-only                                                     | **none**                                                                                         |
| Repository: lessons (ADR 0029)                             | `evals/agents/<suite>/cases-lessons.yaml`, `evals/fixtures/<suite>/lessons/`, and the prompt and rule files a draft may change (`SUITE_FILES`) | git history; changed only by a reviewed pull request                                             |

Not agent memory, and not reset by this runbook: each Worker's `Keyholder` (its signing key; see
[rotate-keys-schedule.md](rotate-keys-schedule.md)), the broker's audit D1 `custodes-audit` (signed
evidence), Workers traces (seven days, ADR 0016) and AI Gateway logs (newest 10,000, oldest
deleted; `infra/terraform/modules/ai-gateway`).

## Procedure

1. **Halt first.** Halt every id that uses the store ([kill-switch.md](kill-switch.md)): for the
   triage Worker both `triage` and `proposal-review`. A halted agent reads nothing and writes
   nothing, so its memory cannot be used while you wait for the reviewed change below; no
   dashboard edit is needed for speed.
2. **Save what you need.** Before deleting, read what explains the problem (the digest through the
   Cloudflare MCP, read only; `custodes audit list --agent <id>`), and note it in the incident or
   issue. Treat the rows as untrusted text (invariant 2).
3. **Reset each store** as below.
4. **Resume** once the change is deployed ([kill-switch.md](kill-switch.md)); run the agent once on
   the sandbox instance first if its code changed.

### D1 `custodes-backlog` (backlog-review's digest)

There is no reset entrypoint. The route is a reviewed migration that CI applies:

1. A pull request adds `workers/backlog-review/migrations/000N_reset_<reason>.sql`, for example:

   ```sql
   -- Reset of backlog-review's digest for <repo> (<issue link>).
   DELETE FROM verdict_actions WHERE verdict_id IN (SELECT id FROM verdicts WHERE repo = '<owner>/<repo>');
   DELETE FROM verdicts WHERE repo = '<owner>/<repo>';
   ```

   Narrow it with `AND issue = <n>` or `AND at < '<iso>'` to reset less.

2. Review and merge it; **Deploy Workers** runs `wrangler d1 migrations apply BACKLOG --remote`
   in the "Deploy backlog-review" step once you approve the `prod` environment.

What changes after it: every open item without a verdict counts as due again, so the next runs
review them anew (bounded by the $3 per day tree budget and the caps in `agent.md`).
self-improvement loses those verdicts as lesson sources. The HOTL cooldowns are the union of this
table and the Durable Object's `hotl_marks`, so they still hold unless the Durable Object is reset
too.

### Durable Object storage (every agent above)

**Gap: no reset entrypoint.** The Agents SDK's `destroy()` (which runs `ctx.storage.deleteAll()`
on one instance) exists, but no Custodes route, RPC method or schedule calls it, and the gateway
cannot reach an agent's Durable Object directly. Two reviewed routes exist today, both a pull
request and a deploy by CI:

- **Code change, one instance or one table.** A pull request that deletes the rows or keys in code
  (for example a one-shot `DELETE` in the agent's `ensureSchema`, guarded by a version constant so
  it runs once), or adds an approver-only, Access-protected reset route that calls `destroy()` on
  one named instance. A new route is a new operator capability: run `/grill-plan` first.
- **Configuration change, the whole class.** A pull request that renames the agent class and
  marks the old one `"state": "deleted"` in the Worker's `exports` (the `exports` form of a
  deleted-class migration; every agent Worker but the broker uses `exports`). It wipes **every**
  instance of that class, sandbox and OWASP alike. Check the exact rename and binding steps with
  `cloudflare-researcher` before writing it. ADR 0018's cutovers are the precedent for an agent
  that starts fresh.

Never touch the `Keyholder` class this way: deleting it deletes the Worker's signing key, and the
agent stays stopped until a new key is pinned ([agent-cutover.md](agent-cutover.md), steps 2-3).

What a reset loses, per agent:

- **pr-gate:** `closesToday` and `evaluationsToday` restart at zero, so the daily caps count
  afresh for that UTC day (the broker's rate limits still apply); `decisions` is gone, so open pull
  requests are evaluated again; `model_comparisons` history is lost.
- **triage and proposal-review:** every issue counts as new and is assessed again within the daily
  job cap.
- **backlog-review:** the run store (and with it today's spend and HOTL write counts) and
  `hotl_marks`. If the D1 digest is reset too, the comment and label cooldowns are gone: an item
  may be pinged or relabelled again sooner than 5 or 90 days. Resume with the instance out of
  `LIVE_INSTANCES` (shadow) if that is not acceptable.
- **cheatsheet-review:** review history; a pull request is reviewed again only when its trigger
  label is added again.
- **self-improvement:** today's spend counter.

### Lessons (repository)

A pull request from the operator (not an agent branch: `agent-pr-guard` keeps `cases-lessons.yaml`
append-only only on `custodes/self-improvement/*` branches) that deletes the lesson cases, their
fixtures under `evals/fixtures/<suite>/lessons/`, or reverts the prompt or rule lines a lesson
added. Run the suite's evals as `docs/sdlc.md` says. A proposal whose lesson is deleted is no
longer "already cited", so self-improvement may propose it again while it is 7 to 60 days old.

## Gaps

- No reset entrypoint for any agent's Durable Object storage (above).
- No age-based prune for pr-gate's `decisions`, triage's `assessments` and `failures`, the
  specialists' `results`, or self-improvement's `spend:<day>` keys: they are bounded only by the
  number of pull requests, issues or days.
