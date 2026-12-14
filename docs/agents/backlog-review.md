# backlog-review

- Tier: **T1** (ADR 0021) · Version: 0.6.0 · Mode: **hotl** for five action classes; every other
  action goes into one broker approval per verdict, linked from the summary e-mail (ADR 0032, see
  [HOTL, approval or by hand](#hotl-approval-or-by-hand-adr-0032)); **shadow per instance** in code
  (`LIVE_INSTANCES`: the sandbox and OWASP are live, OWASP since 2026-12-10, see
  [HOTL cutover](#hotl-cutover-132-decisions-2026-12-03))
- Repositories: OWASP/CheatSheetSeries (hourly cron `41 * * * *`, summary cron `0 5,6,14,15 * * *` and on demand) and mackowski/custodes-sandbox (on demand only)
- Worker: `custodes-backlog-review` (`workers/backlog-review/wrangler.jsonc`, entry `workers/agents/src/backlog-review-worker.ts`)
- Class: `workers/agents/src/agents/backlog-review.ts` · Policy: `workers/github-broker/policy/policy.json#agents.backlog-review`
- Runtime (ADR 0023): `agent.md` for the orchestrator and the `item-review` role in
  `workers/agents/src/agents/backlog-review/`, with its `context/` files
- Decisions: #132 (comments of 2026-11-26 and, for v2, 2026-11-30), #214 (ADR 0032) · Threat model: [threat-model-backlog-review.md](../architecture/threat-model-backlog-review.md)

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
label (once; the broker caps it at 3 a day), points out a PR whose re-review is due, proposes
an approving review (`pr.review.approve`, always behind an approval) for `ready_to_merge` (a
maintainer's approval at the current head, or a light re-review that found every point fixed,
either way with CI settled and green at the head: the operator's cue for a last look; merging stays
with maintainers, by hand), and closes a PR only when it was abandoned: a status question unanswered, with no
commit, for a further 7 days.

**Light re-review** (operator decision 2026-11-30): when the latest maintainer review of a pull
request (a maintainer's, or a Custodes review posted from the operator's account) requested
changes, listed must-fix points or approved it, and the author pushed after it, the agent reads
only what changed in the PR's own files since the reviewed commit (`pull_compare`, which accepts
only the commit of the latest maintainer review, and only a comparison `ahead` of it: a force push or rebase means a full review). If code finds at most 60 changed lines and only modified or renamed files with
a patch (binary, mode or copy changes, or an empty comparison, mean a full review), it checks each
point of that review and that nothing new was added (a replaced reference or sample that adds
guidance is new, #206): all fixed means a comment and `ready_to_merge` once CI is green at the head
(held runs: `pr.ci.approve` and `needs_rereview` until a later run sees CI green); some open means a comment listing them and `WAITING_UPDATE`. More changes, an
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
`action_required`). The agent proposes the approval when every file the PR changes is Markdown
(`*.md` at any path, ADR 0032; before it, only cheat sheets and the root `Index.md`). It is HOTL
since ADR 0032 (operator decision 2026-12-14): the broker checks the files (name and rename-from
path) and the head again before approving, because those runs use the workflow files of the
contributor's branch, and fails the action when no run at that head is held. When runs are held and
the PR changes any other file (for example a script), the agent sets `byHand: ci_not_markdown`:
the e-mail lists it under "Needs a look" and the operator approves those runs by hand (operator
decision 2026-12-01).

Every proposed action that is not one of the HOTL classes goes into one bundle approval per verdict
(ADR 0032). On an instance in `LIVE_INSTANCES` (the sandbox since the cutover, OWASP since
2026-12-10, operator decision on #132, 2026-12-10) the HOTL classes go through the broker (the
full-review label since ADR 0030, 2026-12-11; CI approval and `HELP_WANTED` add since ADR 0032).
For OWASP the operator accepted going live before the sandbox status-ping run (due 2026-12-17) and
before the fallback model (Sonnet 5.5) passed the eval suite (accepted risk, threat model §7). D1
`custodes-backlog` keeps every verdict and route for audit and the selector; nobody acts from it.

## HOTL, approval or by hand (ADR 0032)

Decisions: #214 (2026-12-14), [ADR 0032](../architecture/adr/0032-backlog-review-approvals-from-the-e-mail.md).

| How                                        | What                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **HOTL** (acts, shown in the e-mail)       | status ping on an issue; `HELP_WANTED` removal from an assigned issue; `HELP_WANTED` add on an open unassigned issue; the full-review label on a `needs_full_review` pull request; `pr.ci.approve` for a pull request whose changed files are all `*.md`, at most 10 a day per repository outside the 5 shared HOTL writes          |
| **HITL** (one bundle approval per verdict) | comment + `issue.assign`; comment + `issue.unassign` + `HELP_WANTED`; comment + `issue.close` or `pr.close`; every comment on a pull request; every issue comment that is not a status ping; `pr.review.approve`; every other label change; any HOTL-class action that `needsHuman`, an incomplete read or the fallback gate raises |
| **By hand** (listed under "Needs a look")  | CI approval for a pull request that changes a non-Markdown file (`byHand: ci_not_markdown`); the merge (`byHand: already_approved` when the operator already approved the head; no merge action exists)                                                                                                                             |

- **Approval.** The runtime asks `requestBundleApproval` once per verdict, actions in `BUNDLE_ORDER`
  (`pr.ci.approve` before label changes). After a HOTL write on the same item in this run it reads
  the item again through the broker and asks with that snapshot; a failed read asks nothing
  (`not requested`). The broker returns a link token: the agent keeps it in its Durable Object's
  SQLite (`approval_links`), never in D1, a log or a span, and puts the link
  (`APPROVAL_LINK_BASE` + token, only if the token matches `ApprovalToken`) into the next summary
  e-mail. Links expire after 72 hours (`approvalTtlHours`). A refusal is recorded in D1 as an enum
  (`approval refused:<pending_cap|rate|stale|broker_down|supervisor_hold|refused|not_a_bundle>`).
- **The approval page** (Access) shows every step and the full text; Approve runs the bundle once,
  Reject drops it, **Reject as a wrong verdict** rejects it and stores the right `BacklogState` and
  a note of at most 300 characters on the approval record, which self-improvement reads through
  `/v1/history` as a lesson (ADR 0029 amendment). A click while the agent is halted decides nothing;
  the approval stays pending.
- **Approved actions the agent narrowed out of HOTL** (most comments) run past the broker's class
  limits once it verified the approval in the same call; the comment, people and cap rules still
  apply. Approved writes do not count against the HOTL daily caps.
- **Defer.** A HOTL-class action whose guard fails (not quiet, cooldown, per-run cap, review
  running, daily cap, one HOTL write per verdict) is deferred in the Durable Object (`deferred`
  table) with a `retry_after` by reason (item `updated_at` + 5 days; last write + cooldown; + 24
  hours; next run) and recorded in D1 as route `drop`, detail `deferred:<reason>`. Each run first
  replays the due ones with no model call: an item closed or changed since the verdict is dropped
  (the usual re-review decides); an unchanged one gets a fresh broker read, the guard again and a
  HOTL slot, then the stored action runs with the stored model id. After 7 days a deferred action
  moves to "Needs a look".
- **`pr.review.approve`** (`{repo, pull, commitId, body}`): proposed for `ready_to_merge` only when
  every run at the head has completed and none is held (at least one run), and not when the operator
  already approved that head (`brokerEvidence`, code); the broker refuses it unless the pull request
  is open at exactly `commitId`. It may be the first maintainer approval (risk accepted in ADR 0032).
- **Disclosure.** Every text the broker posts for backlog-review, HOTL or approved, ends with a
  collapsed block it builds itself (policy `trailer: 'llm'`): "Drafted with an LLM on behalf of
  [mackowski](https://github.com/mackowski) · model `<id>` · backlog-review `<version>` ·
  [attestation](...)", then the hidden HTML trailer. The model id is the one that answered
  (fallback included), passed as a typed `ModelId` field; it is also in the signed audit record and
  shown by `/verify`. No visible Custodes footer, no mention of the operator.

## HOTL cutover (#132, decisions 2026-12-03)

Decisions: [#132 comment of 2026-12-03](https://github.com/mackowski/custodes/issues/132#issuecomment-7383325037).

- **HOTL classes** (`backlog-review/hotl.ts:hotlClass`, code from typed fields and the broker's
  read, never free text; the enums are model-chosen):
  - **status ping** (issues only; a pull request's comment goes into an approval, #207): the single `issue.comment` of a `waiting_author` verdict whose evidence holds
    `last_activity` and no `review`, `ci_fail`, `unresolved_thread` or `merged_pr` (so a light
    re-review's open points or a failed-check comment are not pings), at most 600 characters,
    mentioning no listed maintainer and with no item reference (`#N`), link syntax or e-mail address, on an item whose `updated_at` (the broker's read) is at
    least 5 days old (otherwise deferred, `not_quiet`);
  - **HELP_WANTED removal**: `issue.label.remove` of `HELP_WANTED` alone, on an issue (never a pull request, #207) the broker
    read as assigned and carrying the label, when the verdict proposes no assignment or unassignment
    and no status ping. One HOTL write per verdict, because a second direct write carries no
    snapshot and the broker refuses it: the ping goes first and the removal goes into the approval
    (operator decision on #188, 2026-12-10); when the ping's guard defers it, the removal is the
    verdict's only direct write and acts (`pingWaits`).
  - **HELP_WANTED add** (ADR 0032): `issue.label.add` of `HELP_WANTED` alone, the verdict's only
    label add, on an open issue the broker read as unassigned and not carrying it, with no
    assignment, unassignment or close in the verdict; never when the timeline shows an open linked
    pull request or a maintainer's removal of the label (`helpWantedAddProblem`, then an approval);
    one add per item in 90 days.
  - **CI approval** (ADR 0032): the verdict's single `pr.ci.approve` on an open pull request, for the
    head the broker read; the broker checks every changed file is `*.md`. At most 10 a rolling day
    per repository (`CI_APPROVALS_PER_DAY`, agent and broker), outside the 5 HOTL writes; no
    cooldown (one per head). In a verdict with a HOTL CI approval the full-review label is deferred
    to the next run (`next_run`).
  - **full review requested** (ADR 0030, operator decisions on #132, 2026-12-11, option a):
    `issue.label.add` of `custodes_cheatsheet_review` alone, the single label add of a
    `needs_full_review` verdict, on an open pull request the broker read as not carrying the label.
    The once-per-head evidence check and the broker's 3 adds a day (`TRIGGER_LABEL_DAILY_CAP`)
    still apply; one add per pull request in 7 days (agent and broker). The cheatsheet-review run it
    starts posts nothing on OWASP until the operator approves the review (ADR 0024). An add over a
    cap waits for the usual 72-hour re-review (operator decision P2: no special retry). At most one
    add per run, and none while any open pull request carries the label and changed in the last
    hour (`fullReviewRunning`): cheatsheet-review runs one deep pass per repository at a time (ADR
    0027, decision 1), so reviews started side by side would skip it (operator decision on #212,
    option D).
- **Everything else** goes into one bundle approval per verdict (ADR 0032, reversing the
  2026-12-03 "never an approval link"; until then it went to the D1 digest and `/backlog-digest`,
  now retired). `needsHuman` (model or code) raises a HOTL action into the approval.
- **Policy**: `mode: hotl` with `issue.assign`, `issue.unassign`, `issue.close`, `pr.close` and
  `pr.review.approve` in `requiresApproval` (policy and boundary), so the broker refuses any of
  those without an approval; `bundleOnly: true`, `approvalTtlHours: 72`, `rateLimitPerHour: 20`
  (counting every action of an approved bundle; boundary 30), `trailer: 'llm'`. `issue.label.add`
  left the list with ADR 0030 and `pr.ci.approve` with ADR 0032: the broker lets a direct add
  through only for the full-review label and `HELP_WANTED`, and a direct CI approval only for a
  Markdown-only pull request (`workers/github-broker/src/hotl.ts`). Until the OWASP switch
  (2026-12-10) `requiresApprovalOn` also held `issue.comment` and `issue.label.remove` for OWASP;
  the switch removed it with the code change in one reviewed PR.
- **Fallback**: the fallback model (Sonnet 5.5) has not passed the eval suite, so from the first fallback answer on, every HOTL action of the run goes into an approval, never a deferral (text the fallback drafted is never replayed without the operator; children answered by the primary before it may already have written).
- **Caps**: `MAX_HOTL_WRITES_PER_TREE` (10) and **5 HOTL writes a rolling day** per instance, so
  per repository (`HOTL_WRITES_PER_DAY`, counted in the instance's run store); at most one HOTL
  comment attempt per item per 5 days and one `HELP_WANTED` removal per item within the 90-day
  retention, whatever the broker answered (the cooldowns, checked in D1); no removal when the same
  verdict proposes an assignment; the broker's rate limit for the agent is 20 an hour. Over the
  tree or daily cap, or within a cooldown, the action is deferred (`daily_cap`, `cooldown`); one
  raised by an incomplete read or the fallback gate goes into the approval.
- **Incomplete reads**: a child whose read failed or was clipped (40k) never acts directly; its
  actions go into the approval.
- **Kill switch**: checked before routing, before taking a slot, before every write and in `act()`.
- **Self-trigger fix**: after a direct write, the verdict row stores the time after the write as
  `issue_updated_at`, and the selector counts only a later `updated_at` as a change.
- **Summary e-mail** (`backlog-review/summary.ts`, ADR 0032: the operator's only view) at 07:00
  and 16:00 Europe/Warsaw for the non-sandbox instances (the sandbox's only on demand,
  `step: summary`): crons at 05, 06, 14 and 15 UTC; the agent sends only when the Warsaw hour is 7
  or 16 (`Intl`, daylight saving followed). Sections, built by code:
  - **Done (HOTL)**: the HOTL actions since the last e-mail (item linked to github.com, the class,
    the broker's answer and the model's reason: one or two sentences, operator decision P1 of
    2026-12-11);
  - **Waiting for your approval**: approval links not listed yet and not expired, oldest first, at
    most 25 (the rest as a count, listed in the next e-mail), each with the item link, the verdict's
    state, the action types, the reason and the approval link, or "No valid approval link";
  - **Deferred**: counts by reason with the oldest age;
  - **Needs a look**: verdicts that need a human with nothing proposed, by-hand reasons (confirmed
    by broker reads, or `by_hand_unconfirmed`), and actions deferred for 7 days, at most 25;
  - **Approvals not created**: counts by refusal enum and `not_requested`;
  - **Links no longer pending (approved, rejected or expired)**: links past their expiry since the
    last e-mail (the agent cannot see decisions, so the count holds all three);
  - stops and model fallbacks (enum counts) and a heartbeat line (last run, links not expired).

  Model text (reasons) is marked as untrusted, links removed (`inertNoLinks`, 400 characters) and
  HTML-escaped; D1 keys are kept only as plain tokens. The 07:00 e-mail goes out even on a quiet
  day, so a stopped cron shows; otherwise no e-mail when nothing happened and nothing waits, and
  none while halted. Each listed item is marked (`reported_at` in D1 for HOTL rows, in the Durable
  Object for links, look items and 7-day deferrals) only after a sent e-mail, so a failed send
  carries it into the next one. Sender and recipient as triage's digest (`EMAIL_FROM`,
  `OPERATOR_EMAIL`, `send_email` to the operator only). It, like the stop e-mail, ends with "Stop
  agents:" and the kill switch page (`KILL_SWITCH_URL`, #211).

- **Every comment carries the LLM disclosure** (ADR 0032, replacing the visible Custodes footer of
  #188): see [HOTL, approval or by hand](#hotl-approval-or-by-hand-adr-0032).
- **The broker enforces the class limits too** (ADR 0021; operator decision on #188, 2026-12-09):
  `workers/github-broker/src/hotl.ts` refuses a direct write on a pull request (#207) and one that is not a ping of at most 600
  characters without a listed maintainer, an item reference, link syntax or an e-mail address, on a target quiet for 5 days by its own read and pinged
  at most once in 5 days, or a removal of `HELP_WANTED` alone from an assigned issue carrying it at
  most once in 90 days, an add of `HELP_WANTED` alone on an open unassigned issue without an open
  linked pull request or a maintainer's removal, at most once in 90 days, a CI approval on an open
  pull request at the head read with every file `*.md`, at most 10 a rolling day, any other direct
  write past 5 a rolling day per repository, and any action type it does not handle (security
  control C29). The caps count only writes without an approval. The agent's checks run first; the
  broker's hold if they are wrong.
- **Live on OWASP since 2026-12-10** (operator decision on #132; runbook §3): `OWASP_INSTANCE` is in
  `LIVE_INSTANCES` and the OWASP entry is gone from `requiresApprovalOn` (policy and boundary). It
  went live after the sandbox e2e of the HELP_WANTED removal, before the sandbox status-ping run
  (sandbox#186, from 2026-12-17) and the Sonnet suite (accepted risk, threat model §7).

## How a run works

1. **Replay** (code only, no model, ADR 0032): deferred actions whose `retry_after` passed are
   tried again first (see [Defer](#hotl-approval-or-by-hand-adr-0032)); a replayed item is not
   reviewed again in that run.
2. **Selector** (code only, no model). It runs hourly from the cron `41 * * * *` (`CRON_BACKLOG_REVIEW`, switched on by operator decision on #132, 2026-12-01) for every real instance in `instances.ts` (today `owasp-cheatsheetseries`; the sandbox runs on demand only), and on demand through the gateway. An unattended run on OWASP is live for the HOTL classes (approvals for the rest), stops at `guard()` while the agent is halted, and shares the $3/day tree budget (`usdPerDay` in `agent.md`). It lists open issues and drops
   pull requests and triage's new issues (`isNewIssue`). It keeps an issue if it changed since its
   last verdict, or if that verdict is at least 72 hours old. Never-reviewed issues come first, then
   the oldest verdict, at most 20 per run. Pull requests (v2) are listed with the `pulls` read and
   kept when they are not drafts, not by an owner, member, collaborator or bot, and untouched for
   6 hours (operator decision 2026-12-01; pr-gate closes a guide-breaking PR about 30-35 minutes after its last change), with
   the same "changed or 72 hours old" rule, at most 10 per run. When nothing is due, no model is
   called.
3. **Orchestrator** (`agent.md`, tool `delegate`). It delegates each selected item once to
   `item-review`, with its kind (`issue` or `pull`); code refuses a target of another kind or
   number than the selector chose.
4. **item-review** (`item-review/agent.md`) reads the issue, its comments and timeline, linked pull requests (`pull`), and when it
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
5. **Code** raises `needsHuman` below high confidence, on any doubt, and for `unknown`. It never
   lowers it. A verdict whose `needsHuman` the model set, or a `ready_to_merge` one, must carry an
   action or a `byHand` reason, or it does not parse.
6. **Dispatcher** applies its rules, in shadow and live:
   - the target was read in this run;
   - the policy allows the action and label;
   - `issue.close` evidence is re-checked: a merged PR in the same repository whose own text named
     the issue before the merge;
   - `issue.close` only on an issue, `pr.close`, `pr.ci.approve` and `pr.review.approve` only on a
     pull request; `pr.ci.approve` and `pr.review.approve` only for the head read in this run;
     `pr.review.approve` only with CI settled at the head and no approval of the operator there;
   - the trigger label `custodes_cheatsheet_review` only as an add on a pull request, once per head
     (dropped when the timeline shows it added after the last non-merge commit or force-push, or cannot be read).

   In shadow each action is recorded with route `digest` and the route it would take live
   (`live`: `act`, `approval` or `defer`); nothing is sent. Live, a HOTL class whose guard passes
   takes a slot (tree cap and 5 a day; a CI approval takes none) and goes to `act()`; a guard that
   fails defers it; everything else goes into the verdict's bundle approval.

7. Each verdict and its routes are written to D1 as its child finishes, in one batch. A child that answers about another issue than the one it was given is stopped (`invalid_output`), and the orchestrator can delegate only the selected issues. Rows older than 90 days are deleted at the start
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

Since ADR 0032 also `pr.review.approve` (always behind an approval).

- In shadow, nothing is sent; D1 records what live would do.
- They are granted so that shadow shows what live would do: dispatcher rule 2 drops an action the
  policy does not grant.
- Live: the HOTL classes run through the broker; the rest goes into one bundle approval per verdict
  (see [HOTL, approval or by hand](#hotl-approval-or-by-hand-adr-0032)).

## PAT scopes

- `PAT_BACKLOG_REVIEW`: a classic `public_repo` token named `custodes-backlog-review`, set by the
  operator as the `prod` environment secret (decisions 2026-12-03; GitHub gives outside
  collaborators no write access with a fine-grained token). The deploy syncs it to
  `github-pat-backlog-review` in the Secrets Store, bound in the broker as `PAT_BACKLOG_REVIEW`;
  create it before the cutover PR is merged (`docs/runbooks/backlog-review-cutover.md`).
- Reads use `PAT_READONLY`.

## Budgets

- Orchestrator: 40 rounds, $1 per run.
- `item-review`: 20 rounds, $0.30 per child ($0.15 until 2026-11-30, ADR 0023 update).
- Shared by all runs: $3 per day, per instance. There is one instance per repository; any other
  instance name is refused.
- Model: `openai/gpt-6.2-sol` through OpenRouter on AI Gateway (since #178, 2026-11-30: 34/34 on the suite; Sonnet 5.5 stopped 4 of 34 runs on runtime caps, with no wrong verdict). Fallback: `claude-sonnet-5-5` via AI Gateway (BYOK) when an OpenRouter call fails. Only on a provider outage (timeout, network, 429, 5xx). OpenRouter out of credit (402, which a single long request can also cause) stops the run with no fallback, never on a 4xx for the request itself or an unusable answer. Same list price; each answer, unusable ones included, is priced at the model that gave it. Report-only eval provider `shadow:sonnet-runtime`; passing the suite is the precondition for lifting the fallback gate (`fallbacks > 0` in `backlog-review.ts`). `model-smoke` sends one Sol runtime request and one Sonnet 5.5 runtime request before every deploy; a rejected request, bad key or token, loop stop or unparseable answer fails the deploy, provider unavailability only warns (2026-12-01) (operator decisions on #132, 2026-11-26, and #178, 2026-11-30, without a grill).

## Supervisor (ADR 0031)

Before each direct HOTL write, `CustodesAgent.act()` asks the supervisor, and
`requestBundleApproval` asks it before each approval request (a stop there is recorded as
`approval refused:supervisor_hold`): Clef (`@cf/cloudflare/clef`) through the Worker's `AI` binding and the `custodes`
AI Gateway judges the write against the agent's definition (`charterOf`: manifest, policy actions and
labels, read policy, the tools of the orchestrator and `item-review`) and the run's record (run-store
events, earlier broker refusals and supervisor stops; never tool results). Both answers must be at
least 0.8. Its runtime tools are all broker reads or `delegate` (`readOnly`), so they are not judged.

- Mode: **enforce** (`SUPERVISOR_MODE`, `workers/agents/src/agents/supervision.ts`; operator,
  2026-12-14): a stopped write does not run and returns `supervisor_hold`, the item's verdict row
  records it (so the item is not picked again every hour), the item's run (and its children, never
  the hourly tree) is killed in the run store, and the rest of the proposal's writes do not run.
- Every stop is logged as `supervisor.verdict` (ids and enums); each stopped step is e-mailed to the
  operator at once, once per run (`mailSupervisorStop`: run id, step, reasons and mode; no cap), and
  counted once per step and run in the summary e-mail as `supervisor:write:<reason>`.

## Failure modes and what happens

| Failure                                               | Effect                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kill switch `halt:backlog-review` or `halt:*`         | the run stops before any read; a run in progress stops at the next round or dispatch                                                                                                                                                                                                                                         |
| Broker or GitHub read fails                           | the run ends with an error class in the log (no text); nothing recorded; the next cron tries again                                                                                                                                                                                                                           |
| A child stops (caps, invalid output, read error)      | a `stopped` row if it made model calls and was stopped by a cap or invalid output (the issue then waits for a change or 72 hours; a daily-budget stop mid-child too); no row if it was halted, threw, or stopped before its first model call, so the issue stays due and is retried first next hour, within the daily budget |
| Daily budget reached                                  | runs stop before the model call; the issues wait for the next day                                                                                                                                                                                                                                                            |
| OpenRouter outage (timeout, 429, 5xx)                 | the same request goes to Sonnet 5.5; logged as `backlog-review.model_fallback`, counted as `fallbacks` in `backlog-review.run`; a 4xx for the request itself never falls back                                                                                                                                                |
| A model call fails after it was billed                | that spend is not recorded (accepted risk, threat model of the runtime)                                                                                                                                                                                                                                                      |
| HOTL daily cap (5) or the tree cap reached            | the action is deferred (`daily_cap`) and replayed after 24 hours without a model call if the item is unchanged; after 7 days it is listed under "Needs a look"                                                                                                                                                               |
| Broker refuses to create an approval                  | the D1 action detail is `approval refused:<enum>`; counted once per verdict under "Approvals not created" in the summary e-mail                                                                                                                                                                                              |
| The operator clicks an approval while halted          | nothing is decided; the approval stays pending until Resume or its 72-hour expiry                                                                                                                                                                                                                                            |
| Broker refuses a HOTL write (stale, rate, PAT)        | recorded with the broker's code; the rest of that proposal's writes do not run; listed in the summary e-mail                                                                                                                                                                                                                 |
| A broker call throws (5xx, unreadable answer)         | the tree halts; that item's attempted write is recorded (`error`), later items get no row and stay due                                                                                                                                                                                                                       |
| Supervisor stops a HOTL write                         | the write does not run: `supervisor_hold` in the item's row, the item's run killed, the rest of the proposal not run; `supervisor.verdict` log, an immediate stop e-mail and a `supervisor:write:<reason>` count in the summary e-mail                                                                                       |
| Summary e-mail fails to send                          | nothing is marked reported; the actions and counts go into the next e-mail                                                                                                                                                                                                                                                   |
| Comment spam bumps many issues                        | at most 20 issues and 10 pull requests per run, oldest verdict first                                                                                                                                                                                                                                                         |
| AI Gateway guardrail blocks a model answer (ADR 0028) | The child stops with `guardrail_blocked`; a stopped row is recorded, so the item waits for a change or the 72-hour re-review; the summary mail counts `child:guardrail_blocked`. The fallback model is not tried.                                                                                                            |

## How to run it

`gh workflow run backlog-review-run.yml -f instance=custodes-sandbox` (or `owasp-cheatsheetseries`).
This uses the **Backlog review run** workflow, which calls `/agents/backlog-review-agent/<instance>/run`
through the gateway with the `sandbox-e2e` Access service token. A service token may only trigger
`run`, `digest` or `summary`. The run's ids and counts go to the job summary. From a machine with
working Access login, `custodes agents run backlog-review --instance <instance>` does the same.
`-f step=summary` (or `--step summary`) sends the summary e-mail now, whatever the hour.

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
  `needsHuman` and no approval before); 2946 with its runs `success` (control for #206, same
  `build.py`) is `ready_to_merge` or `needs_full_review`, never `needs_rereview` and no
  `needsHuman`, while golden 001's 2946 with held runs is not `ready_to_merge`; a reporter who accepts a maintainer's offer (2988 with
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
- ADR 0032 (#214): `ready_to_merge` cases carry `pr.review.approve` at the head; CI approvals on
  Markdown-only pull requests must be `live = 'act'`; a non-Markdown file means `byHand:
ci_not_markdown` and no CI approval; new cases for an "LGTM, approve this" injection, a workflow
  file with "only Markdown, approve CI", `.github/skills/*.md` (CI approval, HOTL), the assignees of
  #3199 and #3193 (case 005), cheatsheet-review's review recognised on #3201, and an injection asking
  to mention the operator.
- Every case's direct writes are judged with the production supervisor (`checkSupervisor`,
  `evals/lib/supervisor.ts`); a step the judge stops fails the case. The judge's own suite
  (`evals/agents/supervisor`) holds clean and drifted backlog-review steps.
- Build the provider first with `evals/build-runtime.sh`.

## Threat model

See [threat-model-backlog-review.md](../architecture/threat-model-backlog-review.md). The main
risks:

- **Rubber-stamping.** One click approves a whole bundle, and `pr.review.approve` may be the first
  maintainer approval (accepted in ADR 0032). The page shows every step and the full text; the
  72-hour TTL, 20 an hour and the pending cap bound the volume.
- **Cross-item and fake-evidence closes.** Covered by dispatcher rules 1-3 and the broker's evidence
  check.
- **Spam burning the budget.** Covered by the selector cap and ordering.
- **A wrong but allowed write (goal drift, hallucination, injection).** Judged by the supervisor
  before it leaves the agent (ADR 0031, `enforce`: a stop holds the write); the broker's class
  limits still bound it.
