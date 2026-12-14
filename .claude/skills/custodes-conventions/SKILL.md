---
name: custodes-conventions
description: Layering rules, naming, error and audit patterns for the Custodes monorepo. Background knowledge loaded by other skills and agents.
user-invocable: false
---

# Custodes conventions

## Layering (imports only point downwards)

```
apps/cli ─┐
workers/* ─┼─> packages/{github,llm} ─> packages/core ─> packages/schema
           └────────────────────────────────────────────────────┘
```

- `packages/schema`: zod only. Every wire format (broker, admin API, queue, audit) is defined here
  and inferred as types. Never hand-write an interface for something that crosses a boundary.
- `packages/core`: pure logic runnable in node and workerd: canonical JSON, attestations,
  approval tokens, kill switch, policy evaluation, `CustodesAgent` base class (`@custodes/core/agent`).
- `packages/github|llm`: adapters. No policy decisions live here.
- `workers/github-broker`: the only code allowed to hold a GitHub token or call api.github.com.
- `workers/agents`: agents reason and _request_ actions with `this.act()`. They never execute them.
- `workers/gateway`: the only internet-facing Worker. Access on `/admin` and `/agents`.

## Security patterns

- Untrusted text goes through `untrusted(source, text)` from `@custodes/llm` before any prompt.
  The system prompt includes `UNTRUSTED_DATA_RULES`.
- Model output is parsed with `parseStructured(schema, text)`. Never `JSON.parse` model output directly.
- Before any side effect: `await this.guard()` (kill switch), then `this.act()`.
- Every outbound step goes through the supervisor (#135, ADR 0031): writes and approval requests only
  through `act`, `requestApproval` and `requestBundleApproval` (never `this.broker` for them), runtime
  tools through `runLoop` (only broker reads and `delegate` are `readOnly`). A new agent implements
  `supervision()` with `supervisionOf()`; an exemption names its ADR in `SUPERVISION_EXEMPT`.
- New GitHub side effect = new variant in `BrokerAction` + new `case` in `executeAction` + policy
  entry + test for the denial path. In that order.
- Errors never include request bodies, tokens, or raw model output. Log structured JSON:
  `console.log(JSON.stringify({ event: 'domain.verb', ...ids }))`.
- Secrets: Secrets Store bindings in the broker (`PAT_<AGENT>`, synced by CI from GitHub secrets), signing keys inside the broker Keyring, Worker secrets
  elsewhere (`wrangler secret put`). Never `vars`, never in code, never in tests as real values.

## Decision ladder (ADR 0011)

- Decide with the cheapest thing that can: **deterministic code → Jev → Claude → human**
  (`climb()` and `verdict()` in `@custodes/core`). Use only the rungs a task needs. A
  yes/no or a pick from a fixed list is Jev's job. Claude is for questions whose answer is text,
  or for reasoning over long context.
- Jev (`JevClient`, `MODELS.decision`): the state is built only with `jevState()` (envelope plus clip
  under 32 KB). Every question has explicit `criteria`, and the caller maps probabilities with an
  explicit `Band`. Jev answers carry no text, so nothing from them is ever shown or posted except
  numbers and enum labels.
- Only `rule` and high-confidence model decisions may lead to side effects. "Unsure", a thrown
  rung or `human` means flag for the operator, never act.

## Model calls

- Never send `temperature`, `top_p`, `top_k` or `budget_tokens` to current Claude models (Sonnet 5,
  Opus 5.x, Fable): they return HTTP 400 and every call fails. `MessagesRequest` has no such fields
  on purpose. Determinism comes from a strict output shape plus validation.
- Short classification calls set `thinking: { type: 'disabled' }`; adaptive thinking counts against
  `max_tokens`. Check the `claude-api` skill for the target model before adding any request field.
- Build each agent's model request in one function and add it to a smoke test
  (`workers/agents/scripts/model-smoke.ts`) that runs before every deploy. Unit tests inject their
  own `fetch` and can never catch a request the real API rejects.
- Report failures as class + HTTP status + provider error type (`describeError`), never message text.

## Code style

- TypeScript strict, `verbatimModuleSyntax`, `exactOptionalPropertyTypes`: spread optional fields
  conditionally (`...(x !== undefined ? { x } : {})`).
- Exact dependency versions. New dependency = justify in the PR, check `pnpm licenses`.
- Tests: `test/**/*.test.ts`, deterministic, inject `now`, keys and `fetchImpl`.
- Agent ids are kebab-case (`triage`); Durable Object classes are `PascalCase` + `Agent`
  (`TriageAgent`); SDK routes are `/agents/triage-agent/<instance>`.

## Smallest complete change

Ranks below the `CLAUDE.md` invariants and every section above: a security control is never the
code to save (`/lean-review` lists what is never cut).

- Before writing, take the first that fully works: it does not need to exist → the repo already
  has it → the platform (standard library, Workers runtime, Agents SDK) has it → an installed
  dependency has it → the minimum new code.
- Finish the whole change: every caller, test, fixture, config and doc it reaches. Before fixing a
  bug, grep every caller and fix the root cause once in shared code.
- No options, abstractions, wrappers or config that nobody asked for. Deletion beats addition.
- Moved or merged code keeps its validation and error handling.
- A known limit gets a comment: `shortcut: <the limit>, <when to upgrade>`.

## Docs that must change with code

| Change                | Update                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------- |
| new agent             | `docs/agents/<id>.md`, `workers/agents/src/registry.ts`, policy, wrangler bindings, evals |
| new action type       | `docs/architecture/security-controls.md` table                                            |
| architecture decision | `docs/architecture/adr/NNNN-*.md` via `/adr`                                              |
| new secret            | `docs/runbooks/rotate-pat.md` or a new runbook                                            |
