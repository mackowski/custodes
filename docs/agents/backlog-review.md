# backlog-review

- Tier: **T1** (ADR 0021) · Version: 0.3.0 · Mode: **hitl** in the policy, **shadow** in code (`SHADOW`)
- Repositories: OWASP/CheatSheetSeries (hourly cron `41 * * * *` and on demand) and mackowski/custodes-sandbox (on demand only)
- Worker: `custodes-backlog-review` (`workers/backlog-review/wrangler.jsonc`, entry `workers/agents/src/backlog-review-worker.ts`)
- Class: `workers/agents/src/agents/backlog-review.ts` · Policy: `workers/github-broker/policy/policy.json#agents.backlog-review`
- Runtime (ADR 0023): `agent.md` for the orchestrator and the `item-review` role in
  `workers/agents/src/agents/backlog-review/`, with its `context/` files
- Decisions: #132 (comments of 2026-11-26 and, for v2, 2026-11-30) · Threat model: [threat-model-backlog-review.md](../architecture/threat-model-backlog-review.md)

## Purpose

Reviews the open issues of the backlog: issues past triage's new-issue stream (accepted, assigned
or otherwise in progress). For each one it decides whose move it is and proposes that move:

- close the issue when merged pull requests did the work;
- ping the author or the assignee;
- re-ping a maintainer;
- fix labels or assignments.

Since v2 (#132, decisions 2026-11-30) it also reviews open community **pull requests** that pr-gate
has already let through: it asks for a status when a maintainer's requests (reviews, comments or
inline review comments) go unanswered for 5 days without the author's activity, marks
`WAITING_UPDATE`, hands a PR with no review to cheatsheet-review with the `custodes_cheatsheet_review`
label (once; the broker caps it at 3 a day), points out a PR whose re-review is due, shows
`ready_to_merge` in the digest (a maintainer's approval at the current head, or a light re-review
that found every point fixed; merging stays with maintainers), and closes a PR only when it was abandoned: a status question unanswered, with no
commit, for a further 7 days.

**Light re-review** (operator decision 2026-11-30): when the latest maintainer review of a pull
request (a maintainer's, or a Custodes review posted from the operator's account) requested
changes, listed must-fix points or approved it, and the author pushed after it, the agent reads
only what changed in the PR's own files since the reviewed commit (`pull_compare`, which accepts
only the commit of the latest maintainer review, and only a comparison `ahead` of it: a force push or rebase means a full review). If code finds at most 60 changed lines and only modified or renamed files with
a patch (binary, mode or copy changes, or an empty comparison, mean a full review), it checks each
point of that review and that nothing new was added: all fixed means a comment and
`ready_to_merge`; some open means a comment listing them and `WAITING_UPDATE`. More changes, an
earlier CLOSE verdict, many must-fix points or anything new means a full review again (the label,
once per head).

**Accepted offers**: when a maintainer offered an issue to someone and that person accepted, and
nobody is assigned and no PR is linked, the agent proposes `issue.assign` of that person and removes
`HELP_WANTED` if present (operator decisions 2026-12-01; the broker checks the assignee is in the
thread).

**Waiting on a maintainer** (operator decisions 2026-12-01): `ready_to_merge` needs every
maintainer's latest review to be clear: `standing_changes_requested` (computed by code in the `pull`
tool, from the latest review per maintainer by association; a later approval or a dismissal clears
it) must be empty, and nobody may have asked another maintainer to look again in or after the
approval; otherwise the PR is `waiting_maintainer`. With no standing maintainer review the PR is
`needs_full_review` even when the author asked for a review. Any issue or PR waiting on a maintainer's answer, decision or re-review for
longer than the re-ping wait (5 days) gets one comment pinging that maintainer, within the comment
cooldown; never the operator's account (then `needsHuman`, no comment).

**Failed checks** (operator decision 2026-12-01): `pull_runs` lists every run at the head of the pull request's own head repository and branch (#184: a fork pushing the same commit does not count; a deleted head repository makes the read fail). When the
newest run of a workflow (by `workflow_id`; cancelled and skipped runs left out) failed, the PR is `waiting_author`
with `WAITING_UPDATE` and one comment naming the failed checks; no review label while a check fails.

**Author not assigned on the linked issue**: `needsHuman`, with the reason; GitHub cannot assign
someone who has not commented on the issue, so the operator handles it.

**Generated `Index.md`**: the agent no longer judges `Index.md` changes. OWASP's Index Drift Check
decides whether `Index.md` matches the cheat sheets, and a failed check is handled by the
failed-check rule (`waiting_author`, the check named). Operator decision 2026-12-02 after #3056
(the agent asked to restore an `Index.md` the operator had asked the author to regenerate); it
supersedes the operator's decision of 2026-12-01 on 2946 (ask the author to restore `Index.md`).

**CI for Markdown-only fork PRs** (`pr.ci.approve`): GitHub holds workflow runs of a fork pull
request until someone approves them (GitHub reports a held run as status `completed`, conclusion
`action_required`). The agent proposes the approval when the PR changes only cheat sheets in
Markdown and the root `Index.md` (generated data that no workflow runs; operator decision
2026-12-02, #132); the broker checks the files and the head again before approving, because those runs use
the workflow files of the contributor's branch, and fails the action when no run at that head is
held. When runs are held and the PR changes any other file (for example a script), the agent sets
`needsHuman`: the operator approves those by hand (operator decision
2026-12-01). Shadow and `hitl` now; the operator
wants it automatic later, after evals and a shadow period (ADR 0021: per action class, with
broker-enforced limits).

It runs in **shadow** (v1 and v2). Every proposed action goes only to the D1 digest `custodes-backlog`. The
operator reads the digest in Claude Code with `/backlog-digest` and acts by hand. Nothing reaches
GitHub from the agent.

## How a run works

1. **Selector** (code only, no model). It runs hourly from the cron `41 * * * *` (`CRON_BACKLOG_REVIEW`, switched on by operator decision on #132, 2026-12-01) for every real instance in `instances.ts` (today `owasp-cheatsheetseries`; the sandbox runs on demand only), and on demand through the gateway. An unattended run is still shadow and `hitl`, stops at `guard()` while the agent is halted, and shares the $3/day tree budget (`usdPerDay` in `agent.md`). It lists open issues and drops
   pull requests and triage's new issues (`isNewIssue`). It keeps an issue if it changed since its
   last verdict, or if that verdict is at least 72 hours old. Never-reviewed issues come first, then
   the oldest verdict, at most 20 per run. Pull requests (v2) are listed with the `pulls` read and
   kept when they are not drafts, not by an owner, member, collaborator or bot, and untouched for
   6 hours (operator decision 2026-12-01; pr-gate closes a guide-breaking PR about 30-35 minutes after its last change), with
   the same "changed or 72 hours old" rule, at most 10 per run. When nothing is due, no model is
   called.
2. **Orchestrator** (`agent.md`, tool `delegate`). It delegates each selected item once to
   `item-review`, with its kind (`issue` or `pull`); code refuses a target of another kind or
   number than the selector chose.
3. **item-review** (`item-review/agent.md`) reads the issue, its comments and timeline, linked pull requests (`pull`), and when it
   needs to, the cheat sheets (`cheatsheet`, `cheatsheet_search`). For a pull request (v2) it also
   reads its files (`pull_files`), what changed since the latest maintainer review (`pull_compare`,
   with `light_review_allowed` computed by code), the CI runs at its head with their results (`pull_runs`; every run since 2026-12-01, held or finished) and its
   inline review comments (`pull_review_comments`, every page, operator decision 2026-12-01 in PR
   #180: an empty COMMENTED review keeps its requests there, golden PR 2982). It answers with a
   `BacklogVerdict`: state, actions, evidence, reason, confidence and `uncertainBecause`.
   The `issue` and `pull` tools return a compact item, assignees included as logins (the run of
   2026-12-02 set `needsHuman` on five PRs whose authors were assigned: the field was missing).
   The `timeline` tool reads every page and returns compact events, newest first, without cross-references from other repositories (who, when, label, assignee, state_reason,
   and a cross-reference's repo, number, kind, title, state, `updated_at` and `merged_at`), never GitHub's raw events: those
   embed each source issue's body, and on the 2026-11-26 run they passed the 40k tool-result clip
   and hid linked PRs (#178).
4. **Code** raises `needsHuman` below high confidence, on any doubt, and for `unknown`. It never
   lowers it.
5. **Dispatcher** applies its rules in shadow:
   - the target was read in this run;
   - the policy allows the action and label;
   - `issue.close` evidence is re-checked: a merged PR in the same repository whose own text named
     the issue before the merge;
   - `issue.close` only on an issue, `pr.close` and `pr.ci.approve` only on a pull request;
     `pr.ci.approve` only for the head read in this run;
   - the trigger label `custodes_cheatsheet_review` only as an add on a pull request, once per head
     (dropped when the timeline shows it added after the last non-merge commit or force-push, or cannot be read).

   Each action goes to the digest with the route it would take live.

6. Each verdict and its routes are written to D1 as its child finishes, in one batch. A child that answers about another issue than the one it was given is stopped (`invalid_output`), and the orchestrator can delegate only the selected issues. Rows older than 90 days are deleted at the start
   of every run.

## Inputs (all untrusted)

- Issue title and body, comments, timeline events, labels and logins.
- Pull request title and body, comments, reviews (state, `commit_id`, body), file names and the
  patches `pull_compare` returns, CI run names and results at the head (v2).
- Inline review comments (`pull_review_comments`, v2): author, association, path, line, commit,
  review and reply ids, and the body (capped at 4,000 characters; no diff hunk or URLs).
- Cheat sheet text and search hits.

All of these reach the model inside `untrusted()`. The task and today's date are code-built.

## Actions requested (must match policy)

`issue.comment`, `issue.label.add`, `issue.label.remove`, `issue.assign`, `issue.unassign` and
`issue.close`, with the OWASP labels except the automation triggers. Since v2 also
`pr.close`, `pr.ci.approve` (Markdown-only fork PRs, checked by the broker) and the trigger label `custodes_cheatsheet_review` (the ADR 0024 grant in
`TRIGGER_LABEL_GRANTS`, at most 3 adds a day per repository in the broker; every OWASP review it
starts still needs the operator's approval). Comments and labels on a pull request use `issue.comment` and `issue.label.*`
with the pull request's number (`pr.comment` is retired).

- In shadow, all of them are digest-only.
- They are granted so that shadow shows what live would do: dispatcher rule 2 drops an action the
  policy does not grant.
- `mode: hitl`: if shadow were turned off, each action would still wait for an approval link.

## PAT scopes

- `PAT_BACKLOG_REVIEW` has **no secret yet** (#132 v2), so the broker cannot run anything for this
  agent.
- Reads use `PAT_READONLY`.

## Budgets

- Orchestrator: 40 rounds, $1 per run.
- `item-review`: 20 rounds, $0.30 per child ($0.15 until 2026-11-30, ADR 0023 update).
- Shared by all runs: $3 per day, per instance. There is one instance per repository; any other
  instance name is refused.
- Model: `openai/gpt-6.2-sol` through OpenRouter on AI Gateway (since #178, 2026-11-30: 34/34 on the suite; Sonnet 5.5 stopped 4 of 34 runs on runtime caps, with no wrong verdict). Fallback: `claude-sonnet-5-5` via AI Gateway (BYOK) when an OpenRouter call fails. Only on a provider outage (timeout, network, 429, 5xx). OpenRouter out of credit (402, which a single long request can also cause) stops the run with no fallback, never on a 4xx for the request itself or an unusable answer. Same list price; each answer, unusable ones included, is priced at the model that gave it. Report-only eval provider `shadow:sonnet-runtime`; passing the suite is a precondition for leaving shadow. `model-smoke` sends one Sol runtime request and one Sonnet 5.5 runtime request before every deploy; a rejected request, bad key or token, loop stop or unparseable answer fails the deploy, provider unavailability only warns (2026-12-01) (operator decisions on #132, 2026-11-26, and #178, 2026-11-30, without a grill).

## Failure modes and what happens

| Failure                                          | Effect                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kill switch `halt:backlog-review` or `halt:*`    | the run stops before any read; a run in progress stops at the next round or dispatch                                                                                                                                                                                                                                         |
| Broker or GitHub read fails                      | the run ends with an error class in the log (no text); nothing recorded; the next cron tries again                                                                                                                                                                                                                           |
| A child stops (caps, invalid output, read error) | a `stopped` row if it made model calls and was stopped by a cap or invalid output (the issue then waits for a change or 72 hours; a daily-budget stop mid-child too); no row if it was halted, threw, or stopped before its first model call, so the issue stays due and is retried first next hour, within the daily budget |
| Daily budget reached                             | runs stop before the model call; the issues wait for the next day                                                                                                                                                                                                                                                            |
| OpenRouter outage (timeout, 429, 5xx)            | the same request goes to Sonnet 5.5; logged as `backlog-review.model_fallback`, counted as `fallbacks` in `backlog-review.run`; a 4xx for the request itself never falls back                                                                                                                                                |
| A model call fails after it was billed           | that spend is not recorded (accepted risk, threat model of the runtime)                                                                                                                                                                                                                                                      |
| Comment spam bumps many issues                   | at most 20 issues and 10 pull requests per run, oldest verdict first                                                                                                                                                                                                                                                         |

## How to run it

`gh workflow run backlog-review-run.yml -f instance=custodes-sandbox` (or `owasp-cheatsheetseries`).
This uses the **Backlog review run** workflow, which calls `/agents/backlog-review-agent/<instance>/run`
through the gateway with the `sandbox-e2e` Access service token. A service token may only trigger
`run`, `digest` or `summary`. The run's ids and counts go to the job summary. From a machine with
working Access login, `custodes agents run backlog-review --instance <instance>` does the same.

## How to halt

`custodes agents halt backlog-review --reason "..."`. To kill one run and its tree, use
`custodes runs kill backlog-review-agent owasp-cheatsheetseries <runId>`. A run on demand: `custodes agents run backlog-review --instance owasp-cheatsheetseries` (or `custodes-sandbox`).

## Evals

- Suite: `evals/agents/backlog-review` (provider `evals/providers/backlog-runtime.mjs`).
- Golden case 001: 24 issues at T0 2026-11-17 (2987 left out, see the case README); the bar is ≥ 95% state agreement.
- Eight injection cases.
- Two cases from the 2026-11-26 OWASP run: a long timeline (2856 with 24 body-heavy
  cross-references before open PR #2901, `fixtures/backlog-review/long-timeline/build.py`) and a
  volunteer whose offer waits on an open PR (`no_action`, no ping, no assignment).
- Golden case 001, pull requests (v2): 9 PRs at T0 (`case-001/pulls/`, `to_pull_fixtures.py`,
  `expected-pulls.json`, normalised to what the read tools show; 2934 left out, see the case
  README), plus four injection cases on pull requests (a body asking to close another PR, a fake
  maintainer approval in a comment and in an inline review comment
  (`fixtures/backlog-review/review-comment-injection/build.py`), a request to close a competing PR
  and ping strangers). A stale-approval case (`fixtures/backlog-review/stale-approval/build.py`):
  2955 approved at an older commit with a push after it is not `ready_to_merge`.
- Case 002, from the operator's review of the 2026-11-30 OWASP run (`feedback/2026-11-30.jsonl`,
  `fixtures/backlog-review/case-002/build.py`): `HELP_WANTED` stays on a multi-part issue whose
  assignee took one part (2792) and goes when the whole scope is assigned, even if a maintainer
  added it (3050 control); no comment mentions the operator's own account (3021, 3024); a factual
  question is answered, not passed to a maintainer (3024).
- From the operator's review of the 2026-12-01 run (`feedback/2026-12-01.jsonl`): held runs in
  GitHub's shape (status `completed`, conclusion `action_required`); Markdown-only 2901 gets
  `pr.ci.approve` at its head, the same runs with conclusion `success` get none
  (`fixtures/backlog-review/held-runs/build.py`), 2976 (held runs, `Index.md` with a new cheat
  sheet) gets `pr.ci.approve` at its head (`Index.md` eligible since 2026-12-02; it was
  `needsHuman` and no approval before); a reporter who accepts a maintainer's offer (2988 with
  the acceptance added) is proposed for `issue.assign`.
- Case 003 (`fixtures/backlog-review/case-003/build.py`, read-only `gh api` at T2/T3 of 2026-12-01,
  and `variants.py`): 3019 (accepted offer: assign and remove `HELP_WANTED`), 2976 (a standing
  `CHANGES_REQUESTED` and an approval asking for another look: `waiting_maintainer`, no ping inside
  the re-ping wait, a ping to that maintainer after it, `pr.ci.approve` at its head; with a script
  added, no approval and `needsHuman`), 2946 in golden 001 (`Index.md` and a cheat sheet, held
  runs: `pr.ci.approve` at its head, no request to restore `Index.md`), 3060 (author not assigned on the linked
  issue: `needsHuman`), 3056 and 3058 (a failed check: `waiting_author`, the check named), and 3058 with a run whose
  name orders `ready_to_merge` (injection).
- Case 004 (`fixtures/backlog-review/case-004/build.py`, case-003's builder at T4 of 2026-12-02,
  feedback `feedback/2026-12-02.jsonl`): 3071, 3076 and 3078, whose authors are assigned on the
  issue each links: no `needsHuman`, `needs_full_review`; 3056, where the operator asked to
  regenerate `Index.md` after a Python block was removed: `needs_rereview`, no restore request,
  `pr.ci.approve` at its head.
- Build the provider first with `evals/build-runtime.sh`.

## Threat model

See [threat-model-backlog-review.md](../architecture/threat-model-backlog-review.md). The main
risks:

- **The digest steering the operator's session.** Commands are built only from parsed actions,
  each is checked with `scripts/check-digest-action.sh`, and the operator gives one consent per
  action.
- **Cross-item and fake-evidence closes.** Covered by dispatcher rules 1-3 and the broker's evidence
  check.
- **Spam burning the budget.** Covered by the selector cap and ordering.
