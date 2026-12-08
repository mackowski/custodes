# 0026. cheatsheet-review runs its review in a Cloudflare Workflow

- Status: accepted
- Date: 2026-12-07
- Deciders: Jakub Maćkowski (decisions on #161, 2026-12-07)

## Context

cheatsheet-review (ADR 0017) runs a review from a Durable Object alarm: `notify` schedules
`review`, and `review` calls `runReview`. A Durable Object alarm handler has a 15-minute
wall-time limit. When the handler goes over it, the runtime kills it and retries the alarm.

Deep mode (#161 item 6, PR B2) adds a tool loop with a cap of 20 minutes. The A/B data
(`~/custodes-ab/ab2`) show the OWASP review command took 22 minutes of wall time on PR 3022.
Shallow reviews take about 1.5 minutes. So the alarm cannot carry deep mode.

A local proof of concept (agents 0.34.0, wrangler 4.166.0) checked three things. Its results are
on #161 (issuecomment-7483949286):

1. A Workflow step that calls the agent's Durable Object by RPC ran 1000 s and finished. The
   same task run from an alarm was killed at 900 s ("Alarm exceeded its allowed execution time")
   and retried.
2. The step timeout is enforced (`WorkflowTimeoutError`) and `onWorkflowError` fires. The
   timeout does **not** stop the work running in the Durable Object.
3. When an alarm in the same Durable Object was reset, the Workflow's in-flight RPC to that
   object died with it.

The same test on production (a throwaway Worker, 2026-12-07, each run in its own Durable
Object, 1080 s each) confirmed results 1 and 3: the Workflow step ran 1080 s and finished; the
alarm was killed after 900 s and the runtime started it again from the beginning.

## Decision

We will run each review as a Cloudflare Workflow instance (`AgentWorkflow` from
`agents/workflows`):

- **Start.** `notify` starts the Workflow with `this.runWorkflow(...)` instead of scheduling an
  alarm.
- **One step.** The Workflow has a single step:
  `step.do('review', { retries: { limit: 0 }, timeout: STEP_TIMEOUT_MS }, () => this.agent.review({ pull }))`,
  with a step timeout of 35 minutes. Every error is wrapped in `NonRetryableError` with its name
  only, so the Workflow never retries a review on its own and stores no error text. The step's
  output is `ok` and `status` only.
- **What stays in the Durable Object.** Keys, the broker binding, `guard()`, state and the
  `reviews` table all stay there. The Workflow shares the Worker's `env`, but its code uses no binding
  except the agent's Durable Object: it reads no credential and makes no decision.
- **Idempotency.** It is unchanged. The `reviews` row (`running`, primary key pull plus label
  event) is the lock, and a second run for the same label event answers `already_reviewed`.
- **Errors.** The `reviews` row stores the id of the Workflow instance that runs it.
  `onWorkflowError` marks that Workflow's own row `interrupted` if it is `running` or `posting`, as
  `checkInterrupted` does, and e-mails the operator with the pull request number only. A review
  of another label event, or the real review next to a failed duplicate start, goes on. The run may
  still be going in the Durable Object, but the check before posting refuses a row that is no
  longer `running`: the guarantee rests on the stored row, not on timers. If a row is `posting`,
  the e-mail says to check the pull request for a review first. If no row was open (the run had
  already ended, or never wrote one), the e-mail is neutral: "if no review or approval e-mail
  follows, add the label again". A run that ends with an error, or whose row was taken before it
  could e-mail a partial review, does not e-mail twice; a run that ends with an error e-mails
  itself, since its step completes normally. That e-mail does not claim nothing was posted (the
  error can come after a post, or a broker answer can be lost), and it can follow the step-timeout
  e-mail when the run errs after the timeout: both tell the operator to check the pull request first. A run
  that finds itself past the cap before it writes its row e-mails the operator itself, since no
  backstop covers a run without a row.
- **Concurrency.** Reviews in one repository can now run side by side in one Durable Object
  (an alarm ran them one after another). The limit of 4 concurrent model calls is therefore kept
  per Durable Object, not per run. If the label is added again while a review runs, only the
  review of the newest label event posts (a newer one still running, posted or awaiting
  approval wins; a newer one that failed does not); the older one ends `superseded`.

The Durable Object enforces its own deadline, because the step timeout does not stop the work
in the object (result 2):

- **No post after the deadline.** The Workflow passes the time it was created, at or before its step's start (`since`), and
  the 30-minute cap counts from it, so it always ends before the step's 35-minute timeout. A run
  already past the cap when it would write its row does not start. Just before the run claims its
  row for posting, it checks the cap again: past it, it records `timed_out`, does not post and
  e-mails the operator. The step timeout only reports a run that never reached a check.
- **Pre-post check stays.** The existing check that the row is still `running` stays too.
- **Backstop.** The `checkInterrupted` backstop alarm moves from 30 to 60 minutes. It stays
  short: it reads a row and sends at most one e-mail.

Rule: **no alarm in the review Durable Object may run long**. An alarm handler that outlives its
limit resets the object and kills the Workflow's in-flight RPC (result 3). Scheduled callbacks
in this object stay short, and a test checks that `review` is no longer an alarm callback.

## Alternatives considered

- **Keep the alarm and split the review into several alarms of under 15 minutes.** Rejected:
  one deep loop of 20 minutes cannot be split without storing the loop mid-way.
- **A Workflow of five stages with stored stage results and a 45-minute cap** (first plan on
  #161, issuecomment-7482792395). Rejected for now as more than we need: one step covers the time
  limit, and resuming mid-review is not needed for a review of a few minutes. It can be added
  when a stage becomes expensive enough to keep.
- **Run the review in the Workflow itself, with the agent as a thin store.** Rejected: keys,
  broker calls and the kill switch would leave the Durable Object. The `guard()` and keyholder
  model (ADR 0018) assumes they are there.
- **Queue consumer.** Rejected: it has the same 15-minute wall limit.
- **Retries on the step.** Rejected: a retried review calls paid models again and may post twice.
  A failed review is reported, and the maintainer adds the label again.

## Consequences

- Reviews can run up to 30 minutes (the step up to 35), enough for deep mode (ADR 0027, PR B2).
- After the step times out, a run keeps calling models until its check before posting (accepted,
  model spend only, never a post). Today a fixed number of calls, each with its own timeout,
  bounds that spend. The deep-mode loop (B2) must stop on a taken row or the cap between rounds;
  a plain throw from the pipeline's `guard` is not enough, since the pipeline turns it into a
  failed role and a partial review e-mail.
- New moving parts: a `workflows` binding and a Workflow export in the cheatsheet-review Worker,
  plus `onWorkflowError`. The Workflow instance list in the dashboard becomes a second place to
  see runs. The `reviews` table stays the record.
- A run cut by the step timeout may keep working in the Durable Object until its deadline check
  stops it. The worst case is wasted model spend for the rest of that run, never a late post.
- One e-mail per failed run: `onWorkflowError` takes the row, so `checkInterrupted` at 60 minutes
  stays silent unless the Workflow never reported (its call back failed).
- `runWorkflow` does not merge duplicate starts the way `schedule(..., { idempotent: true })` did:
  a redelivered webhook starts a second Workflow, which answers `already_reviewed`. Its failure
  takes no row, since the row belongs to the first Workflow.
- Reviews running side by side share the 4 model-call slots, and waiting for a slot counts against
  each review's 30-minute cap. Harmless for today's reviews of a few minutes; deep mode (B2) must
  size the cap and the limiter for this, or run one deep review at a time per Durable Object.
- The kill switch is checked after a model call or a page fetch gets its limiter slot, so calls
  and fetches queued behind another review stop once the agent is halted.
- Two labelled pull requests in one repository now share one Durable Object's memory and its 4
  model calls at once. An out-of-memory kill (large PDFs) ends both runs, and both are reported.
- Local tests need the `cloudflare:test` Workflow helpers (`introspectWorkflow`).

## Security considerations

- **Trust boundaries are unchanged.** The Workflow runs in the same Worker as the agent and talks
  to it only by RPC through the Durable Object binding. Its parameters are the pull request number
  (checked to be a positive integer) and what the SDK adds to find the agent (instance name,
  binding and Workflow name; for instances the agent starts, the SDK sets them after the caller's
  parameters, so a parameter cannot redirect the call): no untrusted text, no model output, no
  credential. An instance created from outside the Worker (by someone with account access) sets
  those fields itself, but the Worker binds only the agent and its keyholder (which has no review
  method), an unknown instance name throws, and the review still needs the label and actor check
  on GitHub; account access is full access anyway.
- **Authority is unchanged.** Every GitHub read and write still goes through the broker from the
  Durable Object, after `guard()`. No policy or tier changes.
- **The kill switch works as before.** `runReview` calls `guard()` first, and every broker
  request calls it again. A halted agent ends the step quickly with `halted`.
- **No late side effects.** A run cannot post after the operator was told it failed: the failure
  takes its row, and the check before posting refuses any row that is not `running`. The
  Durable Object deadline counts from the Workflow's creation, at or before the step's start, so it ends before the step timeout, and
  a run past it never writes a row (a slow first read). A run cut off while posting is
  reported with "check the pull request for a review first". An approval request already in flight at that
  moment can still complete and e-mail its link (accepted: nothing posts without the operator's
  click, and that e-mail says to wait for a possible approval e-mail before labelling again). Labelling again while a review runs
  normally posts one review, for the newest label event: the older run ends `superseded` at its
  check before posting.
- **Auditability.** The `reviews` row and the structured logs (ids only) are unchanged. Workflow
  instance ids add a correlation id; they carry the pull request number only.

Links: #161, ADR 0017, ADR 0018, ADR 0023, ADR 0027 (deep mode, to be written).
