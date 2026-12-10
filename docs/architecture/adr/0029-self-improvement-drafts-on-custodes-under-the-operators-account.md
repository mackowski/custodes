# 0029. self-improvement: draft pull requests on Custodes under the operator's account

- Status: accepted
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
- Every PAT today is a classic `public_repo` token on the operator's account (ADR 0003, ADR 0011),
  which reaches OWASP with admin rights. A new classic token for an agent that writes files would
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

1. checks every path against a code allowlist: `workers/agents/src/**`,
   `evals/agents/*/cases-lessons.yaml`, `evals/fixtures/**`, `docs/agents/**`;
2. always refuses, whatever the allowlist says: `.github/`, `.claude/`, `CLAUDE.md`, `infra/`,
   `scripts/`, `packages/`, `workers/github-broker/`, any `wrangler.jsonc`, any `package.json`, lock
   files, `.npmrc`, `evals/providers/`, `promptfooconfig.yaml`, an existing `cases.yaml`, the agent's
   own files and the supervisor's (#135);
3. caps the number of files and the bytes per file and in total;
4. refuses when two `custodes/self-improvement/*` pull requests are already open;
5. creates branch `custodes/self-improvement/<runId>` from the head of `main`, commits all files in
   one `createCommitOnBranch` call with a `Custodes-Agent:` trailer, and opens the pull request with
   `draft: true` set by the broker (the action has no draft field). On any failure after the branch
   exists, it deletes the branch.

No follow-up commits, no ready, no merge in v1.

**A second layer in CI.** Job `agent-pr-guard` fails any pull request whose head branch starts with
`custodes/self-improvement/` and that touches a path outside the allowlist, so a broker bug or a
manual push to such a branch is caught by a required check.

**Eval cases are data.** The agent adds cases only to a new `evals/agents/<suite>/cases-lessons.yaml`
per suite: `vars`, a fixture path under `evals/fixtures/<suite>/lessons/` and a declarative `expect`
block. One fixed JavaScript assertion in `promptfooconfig.yaml`, written by us, interprets `expect`.
A CI schema check rejects anything else (no `type: javascript`, no `python`, no unknown keys).
Existing cases are out of the agent's reach, and only the operator retires cases.

**Lessons must cite a human-linked source.** A lesson is a mismatch between a proposal (broker
`audit` and `approvals` through a new read route `/v1/history`, and backlog-review `verdicts` read
from D1 `custodes-backlog`) and its outcome (the `timeline` and `comments` of the issue or pull
request through `/v1/read`). Code checks that each lesson cites a proposal id and a timeline event id
present in the agent's input; a lesson without them is dropped. Proposals are taken from 7 to 60
days ago; ids already cited in a `cases-lessons.yaml` are skipped.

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
  draft pull request is the human gate: nothing the agent writes runs or ships before the operator
  marks it ready and merges it. An approval before opening the draft would add a second click with
  nothing more to review.

## Alternatives considered

- Stage (a) alone for a month first: the operator wants pull requests now; a draft PR shows the
  lesson and its fix together, and a wrong one is closed with one click.
- A sandbox copy of Custodes first: the merge is already the gate.
- The narrow allowlist from the issue (prompt files only): leaves triage, pr-gate and proposal-review
  out of reach, whose rules live in TypeScript. The broad allowlist, the always-refused list, the CI
  guard and the diff review before ready cover the code paths.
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
- The agent can change agent TypeScript under `workers/agents/src/`, not only prompts. A bad change
  is caught by review, CI and evals on ready, not by the broker.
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
- **Auditability.** Every pull request is attributed by the broker's signed attestation, its
  `Custodes-Agent:` commit trailer and the branch prefix.
