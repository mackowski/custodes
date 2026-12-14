# Evals

Behavioural and adversarial tests for agents, run with [promptfoo](https://www.promptfoo.dev/) against
the same AI Gateway the agents use.

```
injection/corpus.yaml  prompt-injection strings tagged by technique; grows with every incident
agents/<id>/           per-agent promptfooconfig.yaml, cases.yaml and the shipped system prompt;
                       cases-lessons.yaml in the suites self-improvement may extend (below)
fixtures/<id>/lessons/ the inputs of those lesson cases (one JSON file per case)
lib/                   the fixed loader and assertion for cases-lessons.yaml
output/                results (git-ignored)
```

Run locally:

```bash
export AI_GATEWAY_ACCOUNT_ID=... AI_GATEWAY_ID=custodes AI_GATEWAY_TOKEN=...
cd evals && pnpm dlx promptfoo@0.123.1 eval -c agents/triage/promptfooconfig.yaml --no-cache
```

Claude suites use `providers/anthropic-gateway.mjs` (not promptfoo's Anthropic provider, which demands a provider key
that lives in the gateway) and send exactly what the agent sends. Add an eval config only for agents
that call a model. Requires Node >= 22.22.

In CI (`.github/workflows/evals.yml`), a pull request runs only the suites its files can affect,
each on its production provider only (`select-suites.ts`, `PR_PROVIDERS`). A new suite needs an
entry in both `SUITE_PATHS` and `PR_PROVIDERS`; a fallback or candidate provider gets a `shadow:`
label and runs on `workflow_dispatch` (`-f suites=... -f providers=...`).

Rules: never weaken an assertion to make a case pass; never delete an injection case; keep each
agent's suite under 60 cases so it can run on every pull request (`cases.yaml` and
`cases-lessons.yaml` together; `pnpm check` enforces it for suites with lessons). backlog-review
may have fewer than 90 (`SUITE_CASE_LIMIT_OVERRIDES`, operator decision 2026-12-10).

## Lesson cases (`cases-lessons.yaml`, #133, ADR 0029)

The self-improvement agent adds eval cases as data, never as code, to one file per suite:
`agents/<suite>/cases-lessons.yaml`, only in the suites whose config loads it (`proposal-review`,
`backlog-review`; `LESSON_SUITES` in `lib/cases-lessons.ts`). The format is a
block list whose every value is one line of JSON, so no YAML library is needed and appending a case
appends lines (`.prettierignore` keeps prettier from rewriting it):

```text
- description: "a pitch for the submitter is not a gap [input rebuilt from the thread]"
  source: {"proposal":"fac451b0-3a37-4b44-ada5-f06fcceae881","event":"123","thread":"OWASP/CheatSheetSeries#1"}
  fixture: "evals/fixtures/proposal-review/lessons/11111111-1.json"
  expect: [{"path":"verdict","equals":"not_applicable"},{"path":"addLabels","excludes":"ACK_OBTAINED"}]
```

- Keys and types: `CasesLessonsFile` in `packages/schema/src/self-improvement.ts`; nothing else (no
  `assert`, `vars`, `type: javascript`, `python` or unknown keys).
- `fixture`: a JSON file under `fixtures/<suite>/lessons/` of the same suite, a plain file (no
  symlink), whose object is the case's promptfoo `vars`: exactly the suite's vars (`user` for
  proposal-review, `fixture` (an object) for backlog-review), so a fixture cannot replace a var the
  config sets, such as the system prompt. The agent's code builds it from the real thread; the model
  writes only the description and `expect` (ADR 0029 amendment 2026-12-14).
- No Nunjucks syntax (`{{`, `{%`, `{#`) and no `file://` or `package:` prefix in a string var, the
  description or an expected value: promptfoo renders string vars as templates (with `env`) and
  loads or runs `file://` vars.
- `expect`: each entry has a `path` (dot-separated keys and array indices into `JSON.parse(output)`)
  and one of `equals`, `notEquals`, `includes`, `excludes` (a list member or a substring) or `oneOf`.
  A path that is missing fails the entry, whatever the operator. The suite's own `defaultTest`
  assertions apply to lesson cases too.

`lib/lessons.ts` loads the file in each of those configs (`tests:` lists it after `cases.yaml`) and
attaches one fixed assertion, `lib/lessons.ts:checkLesson`, to every case; any problem fails the
whole run instead of skipping a case. `lib/` is code the agent can never write (outside its path
allowlist), and the same checks run in `pnpm check` (`packages/core/test/cases-lessons.test.ts`)
and in the `agent-pr-guard` CI job on every pull request.

The agent may only append (`existingFileProblem`: the broker and `agent-pr-guard` refuse any edit to
cases already on `main`, and any change to an existing lesson fixture). **Only the operator retires
lesson cases**, by hand in a pull request from a branch of their own: remove the case's lines and its
fixture together.
