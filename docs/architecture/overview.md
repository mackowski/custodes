# Architecture overview

Custodes runs a small fleet of agents on Cloudflare that help maintain open-source repositories,
starting with OWASP CheatSheetSeries. The design goal, after correctness, is that **no agent can
do more than a human explicitly allowed, and everything an agent does can be traced and verified.**

## Components

```
GitHub (target repos)         Email (Cloudflare Email Service)         Operator laptop
   │ poll / webhook               │ inbound routing                       │ custodes CLI
   ▼                              ▼                                       ▼ (Access JWT / service token)
┌────────────────────────── workers/gateway ────────────────────────────────────────┐
│ verify webhook HMAC · approval link → decision · Access JWT · admin API · /verify│
└──────────┬──────────────────────────────────────────────┬─────────────────────────┘
           │ per-agent queues · service bindings           │ service binding (BrokerAdmin)
┌──────────▼──── one Worker per agent (ADR 0018) ──────┐  ┌▼──────── workers/github-broker ─────────────┐
│ custodes-triage · custodes-triage-apply ·            │  │ policy.json · kill switch · approvals (D1)   │
│ custodes-pr-gate · custodes-cheatsheet-review ·      │──▶ per-agent entrypoint: signature + nonce     │
│ custodes-backlog-review (runtime, ADR 0023) ·        │  │                                              │
│ custodes-self-improvement (drafts, ADR 0029)         │  │                                              │
│ Durable Object per instance (Agents SDK)             │  │ PATs (Secrets Store) · rate limit            │
│ own Keyholder key signs every broker call            │  │ audit log (D1) · Ed25519 attestation         │
│ LLM via AI Gateway · guard() · supervise() · e-mail  │  │ → api.github.com (the only place)            │
└──────────────────────────────────────────────────────┘  └──────────────────────────────────────────────┘
```

### workers/gateway

The only Worker with a public hostname. Responsibilities: verify GitHub webhook signatures and
queue events; serve approval links (behind Access) and turn clicks into decisions; validate the Cloudflare Access
JWT and expose the admin API used by the CLI; expose `/verify/<attestation-id>` so anyone can check
an agent's footer against the published keys.

### Agent Workers (`workers/<agent>`, code in `workers/agents`)

Each agent runs in its own Worker (ADR 0018): `custodes-triage` (triage and its read-only
specialist proposal-review), `custodes-triage-apply`, `custodes-pr-gate`, `custodes-cheatsheet-review` and
`custodes-backlog-review` and `custodes-self-improvement`. Their
code lives in `workers/agents/src`; each Worker bundles only its entry point (`src/<agent>-worker.ts`)
and has only its own bindings and secrets. Each agent is a Durable Object with SQLite state and
scheduling, built on the Cloudflare Agents SDK through the `CustodesAgent` base class. Agents
reason, then _request_ side effects with `this.act()`. They hold no GitHub credentials and cannot
reach GitHub's write API. Each Worker keeps its own Ed25519 key in a `Keyholder` Durable Object and
signs every broker call with it; the broker accepts it only on that Worker's own entrypoint, for the
agent ids it hosts, and its public key is pinned in `packages/schema/src/agent-keys.json`.

`custodes-agents` (`workers/agents/wrangler.jsonc`) remains, running no agent: it serves the agent
registry for the gateway's `/admin/agents`; it declares no Durable Object class (its `exports` is
empty since the tombstones were dropped, 2026-11-16).

### Agent runtime (ADR 0023)

The first agents (triage, triage-apply, pr-gate, cheatsheet-review) are workflows and are not
rewritten; cheatsheet-review runs one part of its review, its security reviewer's deep pass, on the
runtime's loop (ADR 0027, below). Newer agents run on a shared runtime: a bounded model loop over read tools (`packages/llm`) and a dispatcher that
makes the policy decisions (`packages/core`).

- **`agent.md`** declares an agent or role: JSON frontmatter (`tier`, `model`, `tools`, `agents`,
  `context`, `outputSchema`, `budget`) and the system prompt as the body. Bundled at build time; CI
  ties `tier` and `tools` to the policy, so the file cannot widen anything.
- **Loop.** Read tools only; the runtime wraps every tool result in `untrusted()` and parses the
  final answer with `parseStructured()`. A run ends with one typed `Proposal`.
- **Caps.** Rounds and USD budgets per run and per day, set in `agent.md`; repeated or undeclared
  tool calls, out-of-scope arguments and too many calls per response stop the run; tool results
  are clipped.
- **Run tree.** An orchestrator may `delegate(role, target)` to child roles of the same identity
  (one Worker, key and policy entry), depth 1. A run that hits its round cap restarts from a
  code-computed progress state, at most twice.
- **Dispatcher.** Routes each proposed action by policy: shadow or T0 to the digest, `hitl` to an
  approval bundle, `hotl` to `act()`. It refuses targets not read in the run, re-verifies evidence
  through the broker and raises every HOTL write after the tenth in a run tree to HITL (an agent
  with its own HOTL classes, backlog-review, defers it instead, ADR 0033).
- **Run-scoped kill and event channel.** Run state lives in the agent's Durable Object and is
  checked before every round and tool call; killing a run kills its tree. Each round writes an
  event (tool, arguments, result size, capped model text) kept 14 days. The operator kills runs and
  lists events with `custodes runs` through the Access-protected `/agents/*` route.

**backlog-review** (`docs/agents/backlog-review.md`) is the first agent on the runtime. It reviews
the open issues and community pull requests of the backlog. On a live instance (the sandbox since
the #132 cutover, OWASP since 2026-12-10) five classes run through the broker without the operator
(the author status ping, `HELP_WANTED` add and removal, the full-review label on a pull request, at
most 5 a day; CI approval of Markdown-only pull requests, at most 10 a day); a class whose guard
fails is deferred and replayed without a model call. Everything else goes into one broker bundle
approval per verdict (ADR 0033), linked from the summary e-mail at 07:00 and 16:00 Warsaw time,
which also lists what was done; D1 `custodes-backlog` keeps every verdict. It
runs hourly on OWASP/CheatSheetSeries (cron `41 * * * *`, since 2026-12-01) and on demand.

**self-improvement** (`docs/agents/self-improvement.md`, ADR 0029) improves Custodes itself. Weekly
(Monday 06:00 UTC) it compares what the other agents proposed 7 to 60 days ago (broker `/v1/history`
and backlog-review's verdicts, read from D1 with SELECT only) with what people did afterwards
(the timeline, comments included, through `/v1/read`). Code keeps a lesson only when its proposal id and
outcome event id were in the model's input. If one survives, it opens at most one **draft** pull
request on `mackowski/custodes` through `pr.draft.create` (prompt fixes plus data-only lesson cases
in `cases-lessons.yaml`), checked by the broker's explicit path allowlist (the `SUITE_FILES` prompt and rule files, agent pages, append-only `cases-lessons.yaml` and new lesson fixtures) and by CI's `agent-pr-guard`. The
operator reads the diff, marks it ready and merges. It e-mails the operator after every run.

### Supervisor (ADR 0031)

Before every step that leaves an agent, a judge compares the run's record with the agent's
definition; a step that does not fit does not run. The steps are a GitHub write (`act`), an approval
request (`requestApproval`, `requestBundleApproval`) and a runtime tool that is not `readOnly`
(broker reads and `delegate` are). The judge is Cloudflare Clef through the Worker's `AI` binding and
AI Gateway: two yes/no questions, both at least 0.8 to pass; a no, a doubt, an error or a missing
binding stops the step. The definition is built by code (`charterOf`: manifest, policy, read policy,
tools); the record holds run events and broker refusals, never tool results.

- `shadow` logs a stop only; `enforce` holds the step (`supervisor_hold`) and kills the run that
  proposed it in the run store, not every run of the agent. backlog-review, cheatsheet-review and self-improvement are in `enforce` from the start (operator, 2026-12-14); an agent not
  listed in `SUPERVISOR_MODE` is judged in `enforce`.
- pr-gate and triage-apply are exempt (ADR 0031); triage and proposal-review while read-only (ADR
  0009).
- `CustodesAgent.supervision()` is abstract, CI tripwire tests check that no agent reaches the broker's
  write paths another way (against mistakes, not a hostile change), and every eval suite with outbound steps judges its output with the production
  judge (`evals/lib/supervisor.ts`).

The judge only takes away: the broker still decides every write.

### workers/github-broker

The single policy enforcement point. Every requested side effect goes through:
validate → policy → kill switch → approval (if required) → rate limit → execute → audit → sign.
It is the only Worker with GitHub tokens (a PAT per write agent, a read-only one for reads), and
it countersigns every audit record with its own keys; the agents' keys stay in their Workers (ADR
0018). It is not reachable from the internet; only service bindings call it, each agent Worker on
its own signed entrypoint (the unsigned default one refuses every agent).

### packages

`schema` (zod wire formats), `core` (attestation, approval tokens, kill switch, policy evaluation,
agent base class, runtime dispatcher), `github`, `llm` (adapters; `llm` also holds the runtime loop
and host), `email` (adapters), `config` (shared tsconfig).

### apps/cli

`custodes`: list/run/halt/resume agents, kill runtime runs and list their events, decide
approvals, browse and verify the audit log, tail logs. Authenticates through Cloudflare Access (browser login or service token).

## Human involvement

| Mode                         | Behaviour                                                                                                                                                                 | Controls                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **hitl** (human in the loop) | every side effect is proposed as an approval request; the operators (configured, not hardcoded) get an e-mail with a link and decide on its page behind Access, or by CLI | approval token (HMAC in the broker's Keyring, expiring, bound to the action hash), single use |
| **hotl** (human on the loop) | acts within policy, appends to a daily digest                                                                                                                             | kill switch per agent or fleet-wide, rate limits, audit log                                   |

Mode says who approves; it is set per action class. What an agent may do at all is its **trust
tier** (ADR 0021): T0 reads and reports, T1 acts on threads and state or writes code-computed
content, T2 writes model-authored content into repository files, T3 executes code. Each tier names
the controls an agent needs before it gets that capability, and an action class goes HOTL only with
broker-enforced limits, evals and an agreement threshold in shadow. The first T3 agent is
cheatsheet-review (ADR 0027, `executesCode` in the policy): its security reviewer's deep pass, a
tool loop in the agent Worker, may run model-written scripts through `run_in_sandbox`. Each call gets
a new `RunSandbox` Durable Object and a fresh Cloudflare Container started with no network, no env
and no credential, destroyed after the call (ADR 0025). The loop also reads public pages
(`fetch_url`) and public repository files from `raw.githubusercontent.com` (`read_source`),
anonymously; its answer can only add findings to the review, which still goes through the broker.

**Approvals** (ADR 0024, generalising ADR 0019). One approval link carries a **bundle** of actions on
one issue or pull request, run in a fixed order with the closing action (`issue.close`, `pr.close`)
last, bound to a snapshot of the target; the broker re-reads the target on approval and runs
nothing if it changed. One exception (#161): cheatsheet-review's bundle of its review followed by
label adds is bound to the head commit and the open state only, as a review alone is, and its
steps run only from the approval, never as direct calls. An agent comment may @-mention only the thread's people and the repository's
`maintainers` from the policy. ADR 0024 also lets backlog-review hand a pull request to
cheatsheet-review by adding its trigger label (at most 3 per repository per day, every OWASP review
still waits for the operator); the grant is in code (`TRIGGER_LABEL_GRANTS`) and the label must
also be in the agent's policy `labels`.

## Identity and attribution

All PATs belong to the operator's GitHub account, so GitHub itself shows every comment as that
user. Custodes therefore provides its own attribution: each comment ends with
`Custodes-Agent: <id>@<version> · Custodes-Attestation: <uuid>` and the attestation is a signed
audit record verifiable at `/verify/<uuid>` or with `custodes audit verify`. See ADR 0003.

## Ingress

Polling with `scheduleEvery` is the default because it needs no rights on the target repository.
Webhooks are supported for repositories where an admin can add one; the gateway verifies the
signature and queues the event.
