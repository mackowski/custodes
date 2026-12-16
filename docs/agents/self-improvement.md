# self-improvement

- Tier: **T2** (ADR 0021, with the exceptions of ADR 0029) · Version: 0.1.0 · Mode: **hotl** (the draft pull request is the human gate)
- Repositories: mackowski/custodes only (`SELF_IMPROVEMENT_REPO`; the ADR 0029 exception lapses anywhere else)
- Worker: `custodes-self-improvement` (`workers/self-improvement/wrangler.jsonc`, entry `workers/agents/src/self-improvement-worker.ts`)
- Class: `workers/agents/src/agents/self-improvement.ts`, logic in `workers/agents/src/agents/self-improvement/` · Policy: `workers/github-broker/policy/policy.json#agents.self-improvement`
- Decisions: #133 (grill of 2026-12-09) · ADR 0029 · Threat model: [threat-model-self-improvement.md](../architecture/threat-model-self-improvement.md)

## Purpose

Finds where the other Custodes agents were wrong and proposes the fix as a draft pull request on
Custodes itself. A **lesson** is a mismatch between one proposal and one later outcome on the same
thread: a maintainer removed a label the agent added, reopened an issue it closed, or said in a
comment that its recommendation was wrong. An outcome that agrees produces no lesson.

When at least one lesson survives the checks below, the agent writes one draft pull request with
prompt or rule changes for the affected agents and new **lesson cases** (data-only eval cases in
`evals/agents/<suite>/cases-lessons.yaml` with fixtures under `evals/fixtures/<suite>/lessons/`).
Covered agents and suites (`suites.ts`): triage-apply → `proposal-review` (triage-apply carries out
proposal-review's answer), backlog-review → `backlog-review`. triage and proposal-review (read-only,
no broker records), pr-gate (its prompt is still code) and cheatsheet-review are not covered (ADR
0029 amendment of 2026-12-14).

The files a draft may write are one explicit list (`SUITE_FILES` and `draftPathProblem` in
`packages/schema/src/self-improvement.ts`; operator decision 2026-12-10), shared by the broker,
`agent-pr-guard` and the agent: per suite its prompt and rule files, all text
(`specialists/proposal-system.md`, backlog-review's `item-review/agent.md`,
`context/backlog-rules.md` and `context/operator-preferences.md`) and its page
(`docs/agents/proposal-review.md`, `backlog-review.md`), the suite's
`cases-lessons.yaml` and new fixtures under `evals/fixtures/<suite>/lessons/`. Nothing else: no
other agent page, this one included.

## Inputs (all untrusted)

All through the broker (invariant 1) or read-only from D1:

- **Open pull requests** of mackowski/custodes (`pulls` read), first: if one agent pull request
  (`custodes/self-improvement/*`, head in the repository itself, not a fork) is open, the run stops
  before any model call and the e-mail says `open_pr`.
- **Proposals**, 7 to 60 days old, at most 80 per run, newest first, only the latest backlog-review
  verdict per issue:
  - broker `/v1/history` for each covered agent: executed actions (audit, `allowed`) and approval
    requests that were not approved (pending, rejected, expired; an approved one is executed and its
    audit record carries it); bundle approvals count by their first action's target; a
    backlog-review approval the operator rejected as a **wrong verdict** (ADR 0033) carries
    `{operatorState, note, at}` from the approval record;
  - backlog-review's verdicts and their routed actions from D1 `custodes-backlog`, bound as
    `BACKLOG_READ`. D1 has no read-only binding: only `ReadOnlyBacklog` (`store.ts`) touches it,
    it runs one `SELECT` and nothing else, a unit test checks the file holds no write statement and
    `bindings.test` checks the binding has no migrations.
  - Proposal ids already cited in a `cases-lessons.yaml` (`source.proposal`) are skipped, so a lesson
    is taught once without state of the agent's own.
- **Threads**: the opening post (`issue` read: title, body, author) and the `timeline` of each
  proposal's issue or pull request through `/v1/read`, comments included (up to 500 events, five
  pages), at most 40 threads. Events before the thread's first proposal are context (the newest
  20, never citable); events after it are the outcome. Comments carrying another agent's
  `Custodes-Agent:` trailer (checked on the full body, before clipping), the proposal's own comment
  or review, and events on Custodes' control labels (`custodes_*`, e.g. a review removing its own
  trigger) are dropped. Any author may be cited; the
  PR body shows each cited outcome's author and association. A rejected approval as an outcome on
  its own is not in v1 (operator decision 2026-12-10): a lesson needs a GitHub event after the
  proposal; a rejection without a comment on the thread is not a lesson. The exception (ADR 0033,
  ADR 0029 amendment) is "Reject as a wrong verdict" on a backlog-review approval page: code turns
  it into an outcome event of kind `wrong_verdict` (`lessons.ts:wrongVerdictEvents`) whose event id
  is the approval id, whose state is the `BacklogState` the operator says was right and whose body
  is the operator's note (at most 300 characters, inside the thread's `untrusted()` block); the
  lesson cites the same id as proposal and event.
- **Files** of mackowski/custodes through the `contents` read: every suite's `cases-lessons.yaml`,
  each lesson suite's `cases.yaml` (counted against the suite limit, read before the draft call),
  the operator's backlog-review feedback notes (`evals/fixtures/backlog-review/feedback/<day>.jsonl`
  for each verdict's day and the next; historical, written by the retired `/backlog-digest` until
  2026-12-03: new feedback comes from "Reject as a wrong verdict"), and, only when a lesson survives, the files the model may
  rewrite for that suite (`SUITE_FILES`).

Every piece of GitHub text, action JSON, D1 model text, feedback note and file content is wrapped
with `untrusted()`; both model answers go through `parseStructured()` with zod schemas.

## Steps and checks in code

1. **Lessons step** (`LESSONS_PROMPT`): the model lists mismatches, each citing a proposal id, an
   event id and the thread, and says what the agent should have proposed. A lesson needs a
   correction the agent could have avoided with what it knew then; later developments and
   automation are not lessons.
2. **Citation filter** (`citedLessons`): a lesson is dropped unless its proposal id and its event id
   were both in the input given to the model, the event is on the proposal's thread, the event came
   after the proposal, and the proposal was not cited before; at most 3 are kept. No surviving
   lesson: no draft step.
3. **Draft step** (`DRAFT_PROMPT`): full new content of files it was given, and new cases citing
   surviving lessons: the model writes each case's description and `expect` only. Its input is
   built by code (`CASE_INPUTS`): for proposal-review, the agent's own message builder over the
   thread before the proposal (opening post, comments, labels; no cheat sheet text, so the
   description is marked `[input rebuilt from the thread]`), template syntax broken up. A
   backlog-review lesson gets no case.
4. **Draft checks** (`buildDraft`), before any broker call; any failure means no pull request:
   only files the model was given; every change and case cites a surviving lesson; **a prompt
   change of a suite with case inputs (proposal-review) comes with at least one new case of it**; a
   case for a suite without one is refused (`case_without_input`); a prompt text file must still
   build (`prompt_template`: `[[UNTRUSTED_DATA_RULES]]` once on its own line, no template syntax);
   an `agent.md` keeps
   its frontmatter byte for byte (`frontmatter_changed`); code, not the model,
   writes each case's `source`, input, fixture path and the cases-lessons.yaml lines (append-only, with the
   CI loader's `formatLessonCase`); fixture vars and template syntax checked with the loader's own
   `fixtureVarsProblem` and `templateProblem`; `draftPathProblem`, `existingFileProblem`,
   `CasesLessonsFile`, the suite case limit (`suiteCaseLimit`, cases.yaml and cases-lessons.yaml
   together; an unreadable cases.yaml means no case) and the size caps (12 files, 100 KB a file, 300 KB in all).
5. Title and body are code-built plain text (ids, agent names, `<repo> issue <n>`); model text in
   the body is made inert (no links, mentions, `#` references or character references) and the
   whole body is checked with the broker's `commentProblem` and `mentionsIn` first. Each lesson line
   names the outcome's author without `@` (`by <login> (<association>)`). If either model step set
   `injectionDetected`, one code-written warning line opens the body and the e-mail; the run is not
   refused for it.

## Actions requested (must match policy)

- `pr.draft.create` on mackowski/custodes, at most one per run, through `this.act()`. The broker
  creates branch `custodes/self-improvement/<runId>`, commits once with a `Custodes-Agent:` trailer,
  forces draft, refuses a second open agent pull request (fork pull requests not counted) and
  re-checks every path (ADR 0029).

## PAT scopes (fine-grained)

`PAT_SELF_IMPROVEMENT`, held by the broker only: fine-grained, repository mackowski/custodes only,
Contents and Pull requests read and write, **no Workflows**. Created by the operator by hand.

## Schedule / triggers

- Cron `0 6 * * 1` (Monday 06:00 UTC), one instance (`custodes`).
- On demand: `custodes agents run self-improvement --instance custodes` through the Access-protected gateway
  (`POST /agents/self-improvement-agent/custodes/run`), by a person only: the gateway refuses an
  Access service token on this agent's writes (service tokens are for sandbox scenarios, ADR 0012).

## Model and budget

GPT-6.2 Sol through OpenRouter with backlog-review's fallback (Sonnet 5.5 through AI Gateway BYOK),
one request shape for both steps (`selfImprovementRequest`, 24,000 output tokens, no sampling
parameters). `usdPerDay` 1, counted per UTC day in the Durable Object from each response's usage
(refused or cut-off answers included); the run stops before a model call once it is spent.

## Weekly e-mail

After every run, to `OPERATOR_EMAIL` only (`send_email.allowed_destination_addresses`): the pull
request link and lesson count; or "no lessons" with the number of proposals checked and the window;
or `open_pr` when an earlier agent pull request is still open; or the failure code; plus the
injection warning line when a model step flagged one. Ids, counts and code-written words only. A halted agent sends nothing.
Like every agent e-mail it ends with "Stop agents:" and the kill switch page (`KILL_SWITCH_URL`, #211).

## Supervisor (ADR 0031)

Before `pr.draft.create`, `CustodesAgent.act()` asks the supervisor: Clef (`@cf/cloudflare/clef`)
through the Worker's `AI` binding (added by #135) and the `custodes` AI Gateway judges the step
against the agent's definition (`charterOf`: manifest, policy action, read policy; it has no model
loop tools) and the run's record (earlier broker refusals and supervisor stops of the run). Both
answers must be at least 0.8 (a write is strict).

- Mode: **enforce** (`SUPERVISOR_MODE`, `workers/agents/src/agents/supervision.ts`; operator,
  2026-12-14): a stopped draft is not opened (`failed: broker_supervisor_hold`, no branch, no pull
  request); the stop is logged as `supervisor.verdict` (ids and enums) and e-mailed to the operator
  at once (`mailSupervisorStop`: run id, step, reasons and mode; one per step and run; no cap).
- The judge sees the draft as what it changes: per file the block that changes against main (moved lines included),
  and the description (ADR 0031). Its definition lists the files the agent may change
  (`SUITE_FILES`). A large draft is judged in parts (at most 8), each with every path; every part
  must pass. The run's task ("weekly lessons ... between <since> and <until>") is the first line of the record the judge sees, never clipped.
- In `enforce` (a later reviewed change): no pull request; the run ends `failed: broker_supervisor_hold`
  and the weekly e-mail says so.

## Failure modes and what happens

| Failure                                       | Result                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| Halted (kill switch)                          | Stops at the next `guard()`; no read, act or e-mail after                         |
| An agent pull request is still open           | `open_pr`, no model call                                                          |
| History grant missing for an agent            | That agent is skipped (log `history_not_granted`)                                 |
| Broker, read or D1 error                      | `failed` with a code (e.g. `read_timeline_github_error`)                          |
| Daily budget spent                            | `failed: budget`, no model call                                                   |
| Model answer fails the schema / refused / cut | `failed: model_output_lessons` etc.                                               |
| Draft refused by the checks above             | `failed: draft_<code>`, no pull request                                           |
| Broker refuses `pr.draft.create`              | `failed: broker_<code>` (the broker deletes the branch)                           |
| Supervisor stops `pr.draft.create`            | `failed: broker_supervisor_hold`, no branch, no pull request; stop e-mail at once |

Logs (`self-improvement.lessons`, `.draft`, `.run`, `cron`) carry ids, counts and codes only.

## How to halt: `custodes agents halt self-improvement --reason "..."`

**Undo**: close the pull request and delete its branch. Nothing the agent writes runs with secrets
or ships before the operator marks the draft ready and merges it (CI's `check` job runs its
TypeScript on the draft without secrets). Review the diff on GitHub before marking it
ready (ready runs the evals with eval secrets) and never check an agent branch out locally before
merge.

Its pull requests carry no "Architecture and data flow" section: `pr-architecture.yml` skips a
`custodes/self-improvement/*` branch of this repository, because `agent-pr-guard` (required) limits
it to prompt, rule, page and eval-data files: no binding, route, secret, grant or workflow. Three of
those files are Worker TypeScript (threat model T4), so read their diff.

## Known limits

- proposal-review's eval prompt is written from `proposal-system.md` before promptfoo runs
  (`evals/lib/write-prompts.ts`, never committed), so a prompt change is evaluated as written. pr-gate
  and triage are not lesson suites until their prompts are text files too.
- proposal-review case inputs are approximate: no cheat sheet text, referenced issues or linked pull
  requests, and the opening post as it is now (edits after the proposal are not undone).
- backlog-review lessons get no eval case (code cannot rebuild its input from the thread yet); the
  lesson is in the PR body and its existing suite runs on ready.
- Labels an agent sets under the operator's account other than `custodes_*` (e.g. cheatsheet-review's
  `WAITING_UPDATE`) are still shown as outcome events.
- Feedback notes are found by date (the read serves files, not directory listings): notes written
  more than a day after a verdict are missed. No new notes are written since `/backlog-digest` was
  retired (ADR 0033).

## Threat model

See [threat-model-self-improvement.md](../architecture/threat-model-self-improvement.md) and ADR 0029,
"Security considerations" (persistent prompt poisoning, reward hacking, CI secrets via eval data and
agent code, path escapes, open-PR spam, history leakage, D1 read-only, kill switch).

Supervisor (ADR 0031): the draft is judged against the agent's definition before it leaves the
agent, in `enforce` (operator, 2026-12-14). It only takes away: the broker's path allowlist,
`agent-pr-guard` and the operator's review of the draft still decide. The supervisor control is
met.
