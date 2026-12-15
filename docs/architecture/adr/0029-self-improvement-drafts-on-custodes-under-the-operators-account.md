# 0029. self-improvement: draft pull requests on Custodes under the operator's account

- Status: accepted, amended by 0033
- Date: 2026-12-10
- Deciders: Jakub Maćkowski (grill on #133, confirmed 2026-12-09)

## Context

#133 asks for an agent that improves **Custodes itself** from what happened to its proposals: an
operator rejected a triage label, a maintainer reverted a close, a backlog-review verdict was wrong.
The issue planned two stages: (a) a weekly lessons e-mail, read only, for a month, then (b) draft
pull requests that change prompts and add eval cases. (b) was blocked on the T2 controls of
ADR 0021: a bot identity (#141), output guardrails (#136), a garak baseline (#137) and the
supervisor (#135).

Three facts shape the decision:

- The target is the operator's own repository, `mackowski/custodes`, not OWASP. Every change it
  proposes is a pull request that only the operator can mark ready and merge (the `main` ruleset
  requires a PR and green checks; ADR 0022 makes the operator the code owner of the policy).
- Every agent write PAT today is a classic `public_repo` token on the operator's account (ADR 0003,
  ADR 0011), which reaches OWASP with admin rights; only the shared read token `PAT_READONLY` is
  fine-grained (public repositories, read-only). A new classic token for an agent that writes files would
  widen that risk.
- `evals/` is executable code (`evals/providers/*.mjs`, `type: javascript` assertions,
  `evals/select-suites.ts`) and `evals.yml` runs it with eval secrets when a PR is marked ready. An
  agent that may "add eval cases" as code could reach those secrets.

## Decision

We will build #133 as one agent, `self-improvement` (T2, `hotl`), that opens at most one **draft**
pull request a week on `mackowski/custodes`, under the operator's account, with a fine-grained PAT.
Stage (a) becomes the agent's first step (finding lessons); its separate month-long run is dropped
(operator decision).

**Identity.** `PAT_SELF_IMPROVEMENT` is a fine-grained token on the operator's account limited to
`mackowski/custodes`, with Contents and Pull requests write and no Workflows permission. The
operator creates it by hand and CI puts it in the Secrets Store. A leak cannot reach OWASP or edit
`.github/workflows/`.

**One broker action, `pr.draft.create`** {files: [{path, content}], title, body}, risk `high`,
granted only on `mackowski/custodes`. The broker:

1. checks every path against an explicit allowlist in code (`SUITE_FILES` and `draftPathProblem` in
   `packages/schema/src/self-improvement.ts`; operator decision 2026-12-10, review round 1): the
   named prompt and rule files of each lesson suite (triage `triage/prompt.ts`, proposal-review
   `specialists/proposal.ts`, pr-gate `pr-gate/minor.ts`, backlog-review `item-review/agent.md`,
   `context/backlog-rules.md` and `context/operator-preferences.md`, under
   `workers/agents/src/agents/`) and the suite's page (`docs/agents/<suite>.md`), a lesson suite's
   `evals/agents/<suite>/cases-lessons.yaml` and new files under `evals/fixtures/<suite>/lessons/`
   (no other agent page; CI security review of #205). Everything else is refused: `.github/`, `.claude/`, `CLAUDE.md`,
   `infra/`, `scripts/`, `packages/`, `evals/lib/`, `evals/providers/`, `promptfooconfig.yaml`,
   `cases.yaml`, the broker, every other file of the agents (their TypeScript and its `.js`
   siblings), the agent's own files and the supervisor's. Dot segments and unusual characters are
   refused before the list is consulted;
2. keeps `cases-lessons.yaml` append-only and lesson fixtures new, and refuses a change to the
   frontmatter of an `agent.md` (its tools, model and tier are not lessons);
3. caps the number of files and the bytes per file and in total;
4. refuses when one `custodes/self-improvement/*` pull request of the repository itself is already
   open (fork pull requests are not counted); the agent checks the same before any model call and
   then sends only the e-mail (`open_pr`);
5. creates branch `custodes/self-improvement/<runId>` from the head of `main`, commits all files in
   one `createCommitOnBranch` call with a `Custodes-Agent:` trailer, and opens the pull request with
   `draft: true` set by the broker (the action has no draft field). On any failure after the branch
   exists, it deletes the branch.

No follow-up commits, no ready, no merge in v1.

**A second layer in CI.** Job `agent-pr-guard` fails any pull request whose head branch starts with
`custodes/self-improvement/` and that touches a path outside the allowlist, so a broker bug or a
manual push to such a branch is caught by a check (required once the operator adds it to the
`main` ruleset after merge).

**Eval cases are data.** The agent adds cases only to a new `evals/agents/<suite>/cases-lessons.yaml`
per suite: `vars`, a fixture path under `evals/fixtures/<suite>/lessons/` and a declarative `expect`
block. One fixed JavaScript assertion in `promptfooconfig.yaml`, written by us, interprets `expect`.
A CI schema check rejects anything else (no `type: javascript`, no `python`, no unknown keys).
Existing cases are out of the agent's reach, and only the operator retires cases.

**Lessons must cite a human-linked source.** A lesson is a mismatch between a proposal (broker
`audit` and `approvals` through a new read route `/v1/history`, and backlog-review `verdicts` read
from D1 `custodes-backlog`) and its outcome (the `timeline` of the issue or pull
request through `/v1/read`; the timeline carries the comments, and comments carrying another agent's
`Custodes-Agent:` trailer are dropped). Code checks that each lesson cites a proposal id and a timeline event id
present in the agent's input; a lesson without them is dropped. Proposals are taken from 7 to 60
days ago, newest first, with only the latest backlog-review verdict per issue; ids already cited in
a `cases-lessons.yaml` are skipped. Any author's event may be cited; the pull request body names the
author and association of each cited outcome. A rejected approval as an outcome on its own is not in
v1 (operator decision 2026-12-10): a lesson needs a GitHub event after the proposal; a rejection
without a comment on the thread is not a lesson.

**Run.** Weekly cron, Monday 06:00 UTC, `usdPerDay` 1, model Sol with backlog-review's fallback. One
e-mail to `OPERATOR_EMAIL` every run: the PR link and lesson count, or "no lessons" with the number
of proposals checked and the window, or the failure code. A halted agent sends nothing: the kill
switch stops every side effect, e-mail included (operator decision 2026-12-10). Own Worker `workers/self-improvement`
(ADR 0018), kill switch `halt:self-improvement`. Undo: close the pull request and delete the branch.

**Review rule.** The operator reads the agent's diff on GitHub before marking it ready (ready runs
the eval code in `evals.yml` with eval secrets) and never checks out an agent branch locally before
merge.

### Exceptions to ADR 0021 and to invariant 3

- **T2 controls.** For writes to `mackowski/custodes` only, the agent runs without a bot identity
  (#141), a garak baseline (#137) or the supervisor (#135). Guardrails (#136, FLAG) apply because the
  agent's model calls pass the gateway. The broker content constraints ADR 0021 asks for are the
  path allowlist and size caps above, and the review gate is the operator's merge. The exception
  **lapses** if the agent is ever granted a repository other than `mackowski/custodes`; then every
  T2 control applies.
- **`hotl` from the first run.** Invariant 3 says new agents are `hitl` until evals pass. Here the
  draft pull request is the human gate: nothing the agent writes runs with secrets or ships before the
  operator marks it ready and merges it (CI's `check` job runs its TypeScript on the draft without
  secrets). An approval before opening the draft would add a second click with
  nothing more to review.

## Alternatives considered

- Stage (a) alone for a month first: the operator wants pull requests now; a draft PR shows the
  lesson and its fix together, and a wrong one is closed with one click.
- A sandbox copy of Custodes first: the merge is already the gate.
- The broad allowlist of the grill (`workers/agents/src/**` with an always-refused list): reached
  backlog-review TypeScript that `evals.yml` runs with eval secrets on ready, and `.js` siblings of
  refused `.ts` files (security review round 1). Replaced by the explicit list, which still reaches
  the TypeScript files that hold triage's, pr-gate's and proposal-review's prompts.
- `hitl` with an approval before the draft opens: a second gate with nothing new to review.
- A classic `public_repo` PAT: reaches OWASP with admin rights.
- Waiting for #141, #137 and #135: they protect third parties from model-authored content; here the
  only repository is the operator's and every change waits for the operator's merge.
- Eval cases as code (the current `cases.yaml` with JavaScript assertions): ready would run
  model-authored code with eval secrets.
- Eval artifacts and reopen detection as separate lesson sources: both are covered by "proposal
  versus timeline outcome".
- Traces as input: they need an account credential (ADR 0016); not in v1.

## Consequences

- Custodes gets a weekly, cited list of where its agents were wrong, as a reviewable diff with eval
  cases.
- A new T2 action and a new token: `pr.draft.create`, `PAT_SELF_IMPROVEMENT`, a policy and boundary
  entry, a `/v1/history` read route on the broker and a `contents` read on `mackowski/custodes`.
- `evals/` gets a second case format (`cases-lessons.yaml`) and one fixed assertion. Suite size
  limits must count both files.
- The agent can change three named TypeScript prompt files, not only markdown prompts. A bad change
  is caught by review, CI and evals on ready, not by the broker. A new prompt file for a suite needs
  a schema change (`SUITE_FILES`) by a person.
- Readiness of these PRs starts the paid CI like any other PR; the operator decides per PR.

## Security considerations

- **Authority.** The fine-grained token bounds the blast radius to `mackowski/custodes` without
  Workflows permission; the broker allowlist bounds the paths; the operator's merge bounds what ships.
  `pr.draft.create` is granted to no other agent and on no other repository (boundary.json).
- **Persistent prompt poisoning.** A planted instruction in an issue, a comment or an operator
  feedback note could become a "lesson" that weakens a prompt. Controls: `untrusted()` on every
  input, lessons cite proposal and timeline ids checked in code, every prompt change ships with
  cases, injection evals for the agent, and the operator's review of the diff.
- **Reward hacking.** The agent can add cases that encode a poisoned lesson and pass them. New cases
  are part of the reviewed diff; existing cases cannot be edited or deleted by the agent (broker and
  CI).
- **CI secrets.** Eval cases are data interpreted by our assertion; `evals/providers/`,
  `promptfooconfig.yaml`, `.github/` and scripts are refused by the broker and by `agent-pr-guard`.
  The operator never runs an agent branch locally before merge.
- **Its own controls.** The agent cannot change its own files, the supervisor's, the broker, the
  policy, `packages/` or CI.
- **Private inputs in a public pull request (accepted risk, L3).** The history the agent reads holds
  rejected, expired and pending approvals and denied audit rows, and the D1 digest holds
  backlog-review's verdict reasons; the model can copy any of it into the public draft pull request.
  Accepted by the operator 2026-12-10: rejected proposals are the lessons this ADR is about. The
  control is the operator's review of the diff before ready.
- **Auditability.** Every pull request is attributed by the broker's signed attestation, its
  `Custodes-Agent:` commit trailer and the branch prefix.

## Amendment (2026-12-14): lessons from what the agent knew, inputs from the real thread

The first draft (#217) had four weak lessons:

- two were false: cheatsheet-review removing its own trigger label, under the operator's account,
  looked like a maintainer's rejection;
- one real lesson (OWASP 3098, proposal-review accepting self-promotion) went to triage's digest
  prompt, through the user message, with a model-written caricature fixture that already held the
  new rule;
- one was not an agent error (OWASP 2972: a maintainer later finished the pull request himself),
  and its fixture carried a comment the thread never had.

The operator closed it and decided (2026-12-14, #133), after three independent reviews of the plan:

- **Control labels are no outcome.** Events on `custodes_*` labels are dropped before the model
  (`isControlLabelEvent`). Other labels an agent sets itself still pass (`shortcut:`).
- **triage-apply's lessons are proposal-review's.** triage-apply carries out proposal-review's
  labels and comment unchanged; the assignee is chosen by code, so a lesson about it is described,
  not encoded. triage has no action of its own and pr-gate's prompt is still code: both leave the
  lesson suites. The history grant drops them and proposal-review (read-only, no broker records).
- **Judged on what the agent knew.** The lessons step sees the opening post and the events before
  the first proposal (context, never citable) through a new `issue` read (public data). A lesson
  needs a correction the agent could have avoided then; later developments and Custodes' own
  automation are not lessons. At most 3 lessons a run.
- **Case inputs come from the real thread, built by code.** proposal-review's input is rebuilt with
  its own message builder from the thread before the proposal (no cheat sheet text: approximate,
  marked in the description); template syntax is broken up, not refused. The model writes only the
  description and `expect`. backlog-review lessons get no case (code cannot rebuild its input yet);
  its markdown rules may change without one, and its suite still runs on ready.
- **The agent writes no TypeScript.** proposal-review's system prompt moves to
  `specialists/proposal-system.md` (imported as text) with a placeholder line
  `[[UNTRUSTED_DATA_RULES]]` that `withUntrustedRules` fills; `SUITE_FILES` lists the text file. The
  committed `evals/agents/proposal-review/system.txt` is gone: `evals.yml` writes it with
  `evals/lib/write-prompts.ts`, which reads the file as text and refuses template syntax in the
  built prompt, so no agent-written file is imported or run in the job that holds eval secrets
  (security review of the plan: importing the TypeScript there would have been a new execution
  path). This replaces the 2026-12-10 decision to keep prompt copies out of the agent's reach.

Consequences: the T4 "code in CI" risk is closed in code for every writable file; a real third-party
thread now lands in committed fixtures (data, templates broken up; it can steer the Claude review on
ready, the operator's diff review is the control); a lesson about pr-gate or triage is not drafted
until their prompts are text files too.

## Amendment (2026-12-14): a "Wrong verdict" rejection is a lesson (ADR 0033)

Operator decision on #214: the backlog-review approval page gets a third button, "Wrong verdict". It
rejects the approval through the broker and stores `{operatorState, note}` on the approval record:
the state the operator says was right (a `BacklogState` enum) and a note of at most 300 characters.
`/v1/history` returns both, and self-improvement treats such a rejection as a lesson. This reverses
the v1 rule above that a rejection without a GitHub event is not a lesson, for this one kind of
rejection: the operator stated the correction explicitly. A plain Reject, an expiry or a supersede
is still no lesson. The note is the operator's own text behind Access, but it reaches the lessons
model as untrusted data like every other history field (`untrusted()`, ADR 0016); the citation rule
cites the approval id instead of a timeline event. It replaces the hand-written feedback JSONL of
`/backlog-digest`, which is retired.
