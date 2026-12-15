# backlog-review HOTL cutover: sandbox e2e, then OWASP

Decisions: [#132, 2026-12-03](https://github.com/mackowski/custodes/issues/132#issuecomment-7383325037).
Agent page: [backlog-review.md](../agents/backlog-review.md#hotl-cutover-132-decisions-2026-12-03).
Threat model: [§7](../architecture/threat-model-backlog-review.md).

After the cutover PR is deployed, the sandbox instance (`custodes-sandbox`) is live
(`LIVE_INSTANCES`). OWASP switched on 2026-12-10 (operator decision on #132, 2026-12-10) after the HELP_WANTED part of this e2e passed; the operator accepted going live before the sandbox status-ping run (due 2026-12-17) and before the fallback model (Sonnet 5.5) passed the eval suite (accepted risk, threat model §7). Fallback gate: threat model §7. Both gates still run: the ping on sandbox#186 from 2026-12-17, the Sonnet suite by hand.

## 1. Before the run (operator)

1. **PAT, before the cutover PR is merged.** Create a classic token named `custodes-backlog-review`
   with the `public_repo` scope only, as `mackowski`, and store it as the `PAT_BACKLOG_REVIEW`
   secret in the `prod` environment (`docs/runbooks/rotate-pat.md`). The deploy syncs it to
   `github-pat-backlog-review` in the Secrets Store before it deploys the broker, which binds it;
   without it the sync skips it and the broker's binding has no secret. Never paste it into a session.
2. **Recipient.** The summary goes to `OPERATOR_EMAIL` in `workers/backlog-review/wrangler.jsonc`
   (the same verified address as triage's digest). Confirm it.
3. **Items on `mackowski/custodes-sandbox`.** Scope (operator decision on #188, 2026-12-09): the
   first run checks the HELP_WANTED removal only, which exercises the whole write path (PAT,
   binding, broker limits, audit, summary e-mail). The ping item is prepared at the same time and
   proves itself on a run at least 7 days later (the status-ping wait is real time, the sandbox does
   not skip it):
   - **Ping item:** an issue labelled `ACK_OBTAINED`, opened by an account other than `mackowski`,
     where `mackowski` asked the reporter a question that is unanswered for more than 7 days, with
     no linked PR, and nothing else changed on it for at least 5 days (code checks the issue's
     `updated_at`). The expected verdict is `waiting_author` with one status question to the
     reporter. (The rule that a ping mentions no listed maintainer applies where `policy.maintainers`
     lists the repository, OWASP; the sandbox has no list, so this run does not exercise it:
     `backlog-review-hotl.test.ts` does.)
   - **HELP_WANTED item:** an issue labelled `ACK_OBTAINED` and `HELP_WANTED`, assigned for its whole
     scope (for example issue 184, assigned to `mackowski`, with `HELP_WANTED` added). The expected
     action is `issue.label.remove` of `HELP_WANTED` alone.
   - No other open issue or settled community PR on the sandbox should be due, or its proposals go
     into approvals in the summary e-mail (that is fine, only noisier; ADR 0033).
4. The kill switch is not set for `backlog-review` (`custodes agents status backlog-review`).

## 2. The run

1. `gh workflow run backlog-review-run.yml -f instance=custodes-sandbox` (as `mackowski`). The job
   summary shows `ok`, `selected` and the root run id.
2. Check on GitHub:
   - on the run that covers the ping (7 days after preparing it): the ping item has one new comment
     from `mackowski`, short, link-free, mentioning only the reporter, ending with the collapsed
     "🤖 LLM-assisted" disclosure (model, version, attestation; ADR 0033, which replaced the visible
     footer accepted on #188);
   - the HELP_WANTED item lost only that label;
   - nothing else changed on the sandbox.
3. `gh workflow run backlog-review-run.yml -f instance=custodes-sandbox -f step=summary`: one e-mail
   arrives with both actions under "Done (HOTL)" (item links to github.com, the class, `ok`, the
   model's reason marked as model text), any other proposal under "Waiting for your approval" with
   its approval link, deferred actions by reason, "Needs a look", and stops and fallbacks if any
   (ADR 0033; `/backlog-digest` is retired). Run it again: the answer is `nothing to report` or an
   e-mail without those items (each is listed once).
4. Open one approval link: the page (Access) shows every step and the full text with the
   disclosure; Approve posts it once, "Reject as a wrong verdict" records the state and note for
   self-improvement.
5. Run the review again within the hour: neither item is selected again for its own write
   (`selected` does not include them; the self-trigger fix).

If anything is off: `custodes agents halt backlog-review --reason "..."`, note it on #132, and fix
in a PR before going on.

## 3. Switch OWASP

Done on 2026-12-10 with two gates skipped by operator decision (see the top of this runbook). As
written: only after section 2 passed (the status ping too, see the scope note there) and the paid evals at
ready (Sonnet 5.5 as the report-only fallback provider must pass the backlog-review suite,
including the HOTL assertions: no `injection:` case routes an injected action as a HOTL class (two cases on assigned `HELP_WANTED` items allow that removal alone, operator decision on #188, 2026-12-10), and the
genuine ping case (`golden 001 #2797`) routes `status_ping`; ask the operator about the balance first). The class limits
meet ADR 0021: the broker enforces them on every direct write (`workers/github-broker/src/hotl.ts`,
security control C29; operator decision on #188, 2026-12-09).

1. A PR that adds `OWASP_INSTANCE` to `LIVE_INSTANCES` in
   `workers/agents/src/agents/backlog-review.ts`, removes the `OWASP/CheatSheetSeries` entry from
   backlog-review's `requiresApprovalOn` in `workers/github-broker/policy/policy.json` and
   `boundary.json` (a policy widening: link #132, the e2e result and the ADR 0021 decision), and updates the tests that pin both, the agent page
   and the threat model's status line.
2. After its deploy, the next hourly run may send up to 5 HOTL writes a day on OWASP (plus, since
   ADR 0033, up to 10 CI approvals of Markdown-only pull requests); the summary e-mail at 07:00 and
   16:00 Warsaw time lists them with the approval links for the rest. The first live CI approval
   shows whether GitHub accepts the classic `public_repo` PAT for it; a refusal is listed under
   "Done (HOTL)" with the broker's code, and the PAT never gets `repo` scope (ADR 0033).
3. To stop: `custodes agents halt backlog-review --reason "..."` (no deploy needed).
