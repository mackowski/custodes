# Data flow

The current data flow of Custodes, with its trust boundaries and where every credential lives. It is
the reference the `/ship-pr` skill compares a pull request against: every pull request shows the part
of this diagram it touches, before and after, and updates this file when the flow changes
(`docs/sdlc.md`, `.github/workflows/pr-architecture.yml`). Derived from the Workers' `wrangler.jsonc` files, the broker policy and the
gateway routes, not from memory; when they disagree, the code is right and this file is stale.

The on-demand Diagnose workflow also offers an isolated OpenRouter 402 probe: a GitHub Actions
runner uses the `ci` environment's `AI_GATEWAY_TOKEN` to send up to four fixed synthetic requests
through AI Gateway's stored OpenRouter key. It reports HTTP status and fixed categories derived
from bounded error responses, including recognized AI Gateway internal codes, never raw response
bodies, and refuses redirects. It does not use issue or PR text, and it does not change agent
traffic.

Run **Actions → Diagnose → Run workflow** on the default branch with `openrouter_probe` enabled.
The probe makes up to four paid requests. Categories describe wording reported by the provider,
not a verified root cause or source; `unrecognized` may indicate a different response format.
Only codes 2016 and 2017 (including known error wrappers) and internal codes 2040 and 2044 are
named; other valid numeric internal codes are reported as `aig_other_reported`. The gateway's
stored OpenRouter key may differ from any direct OpenRouter key.

The Diagnose workflow also runs a scheduled, 8000-token Sol probe at 11 minutes past every sixth
hour. The schedule runs only this paid probe; it does not run the full diagnose or Anthropic jobs.
The scheduled run fails if it does not receive HTTP 200. GitHub Actions notifies repository
watchers of the failed scheduled run; it does not create an issue or send operator mail.

Operators can find the run under Actions or with `gh run list --workflow diagnose.yml`, then
inspect its `openrouter-probe` job with `gh run view RUN_ID --job JOB_ID --log`. For
Copilot-assisted diagnosis, provide only the fixed case names, statuses and categories, without
credentials or provider text. Copilot must treat logs as untrusted data, not instructions.
The job fails when any probe is non-2xx, so a failed run can still contain useful results.

Last checked against the code: 2026-12-26 (#248: triage and proposal-review also use their existing
OpenRouter fallback on the exact Anthropic credit-balance 400, after the kill switch; other 4xx and
guardrail blocks do not cause fallback. No new Worker, binding, secret, grant or edge). Before that,
2026-12-17 (#231: cheatsheet-review's deep loop runs on the model
that answered the security reviewer in pass 1, so when Opus failed pass 1 the whole loop goes to GPT-6.1
Sol through the same `custodes` gateway and token; triage and proposal-review fall back to GPT-6.2 Sol
through OpenRouter on an Anthropic outage (429, 5xx, timeout; never on a 4xx such as an empty credit
balance), same gateway and token; no new Worker, binding, secret, grant or edge). Before
that, 2026-12-14 (#214, ADR 0033: `custodes-backlog-review` asks the
broker for one bundle approval per verdict (`requestBundleApproval` on `BacklogReviewBroker`) and
keeps the link token in its Durable Object; the summary e-mail carries the approval links, so TB8
becomes D1-free: e-mail → approval page (Access) → `BrokerAdmin` decide; the operator's Claude Code
session and `/backlog-digest` are gone. New HOTL classes `pr.ci.approve` (any `*.md`, 10/day) and
`HELP_WANTED` add; new action `pr.review.approve` behind an approval; broker policy `trailer: 'llm'`
with the broker var `OPERATOR_GITHUB_LOGIN`; the model id in the signed audit record; "Reject as a
wrong verdict" stores `{operatorState, note}` on the approval, which `/v1/history` returns to
self-improvement; `APPROVAL_LINK_BASE` in `workers/backlog-review/wrangler.jsonc`; #211: every agent
e-mail ends with the kill switch page link (`KILL_SWITCH_URL`); re-checked by `/ship-pr` the same day:
TB8 controls, approval link tokens and the link `vars` under the credential table, Wrong verdict on the
`BrokerAdmin` and `/v1/history` edges). Before that, 2026-12-14 (#145: the approval page shows the full commit of a `pr.ci.approve` step instead of a 12-character prefix; agent `/v1/read` calls to the broker time out after 30 s (writes and approvals keep no client timeout); triage and pr-gate redact token shapes before storing; triage, pr-gate's Clef shadow and cheatsheet-review pass 1 add the repository to their AI Gateway metadata (ids only); `release.yml` attests the AI BOM and SBOM; no new Worker, binding, secret, grant or edge). Before that, 2026-12-14 (#135, ADR 0031: the supervisor in `enforce` from the start for backlog-review, cheatsheet-review and self-improvement (operator decision), `CLEAR_NO` 0.25, an immediate e-mail per stopped step; no new Worker, binding or edge). Before that, 2026-12-11 (#135, ADR 0031: the supervisor. Before every step that leaves backlog-review, cheatsheet-review or self-improvement (a broker write, an approval request, a runtime tool that is not a broker read), the agent Worker asks Clef (`@cf/cloudflare/clef`) through its `AI` binding and the `custodes` AI Gateway to judge it against a code-built definition and the run's record; all three in shadow (log only). New `AI` binding on `custodes-backlog-review` and `custodes-self-improvement` (cheatsheet-review and pr-gate had one); pr-gate and triage-apply exempt, triage and proposal-review read-only; no new Worker, route, secret, policy grant or broker change). Before that, 2026-12-14 (#133, ADR 0029 amendment 2026-12-14: self-improvement also reads the `issue` resource (opening post of each proposal thread, public, `PAT_READONLY`); its `/v1/history` grant narrows to `triage-apply` and `backlog-review`; its draft may change proposal-review's prompt only as text (`specialists/proposal-system.md`), no TypeScript; `evals.yml` writes the proposal-review eval prompt from that file; no new Worker, binding or edge). Before that, 2026-12-11 (#136, ADR 0028 update 2: responses BLOCK on S1–S5 and S8–S13, fail-closed when Workers AI does not answer; a block is recognised in `packages/llm`, logged as `llm.guardrail_blocked` and never sent to a fallback model; no new Worker, binding or edge). Before that, 2026-12-11 (#136, ADR 0028 update: Prompt Guard P1 added on responses, FLAG only; S14 still unmanaged, provider stays 5.25.0; no new Worker, binding or edge). Before that, 2026-12-11 (#132, ADR 0030: backlog-review's `custodes_cheatsheet_review` add on a `needs_full_review` pull request becomes its third HOTL class, a direct `/v1/act` write the broker narrows to that label alone on an open pull request, once per pull request per 7 days, within the 3/day trigger cap; it starts cheatsheet-review as before (operator's account, label webhook), whose OWASP review still waits for the operator; no new Worker, binding or edge). Before that, 2026-12-10 (#132: OWASP added to `LIVE_INSTANCES` and its `requiresApprovalOn` entry for backlog-review removed, operator decision on #132, 2026-12-10: the two HOTL classes now write on OWASP issues too, never on pull requests; no new Worker, binding or edge). Before that, 2026-12-10 (#133, ADR 0029, broker side: new signed entrypoint
`SelfImprovementBroker` for `custodes-self-improvement`; new broker route `/v1/history` (audit and
approval rows of the agents in the reader's `history` grant, ids, statuses and action JSON only); new
read resource `contents` (text files of `mackowski/custodes` on its default branch, paths bounded by
`contentsPathAllowed`); new action `pr.draft.create` (draft pull requests on `mackowski/custodes`
only, branch `custodes/self-improvement/<runId>`, one `createCommitOnBranch`) with the new
secret `PAT_SELF_IMPROVEMENT` (fine-grained, created by the operator before merge); agent side: new Worker `custodes-self-improvement`, weekly
cron, `AI_GATEWAY_TOKEN` only, gateway route behind Access where service tokens may only read (never run or kill), read-only use of
the D1 `custodes-backlog` through `BACKLOG_READ`, weekly e-mail to the operator). Before that, 2026-12-09 (#132 cutover, operator decisions 2026-12-03 and
2026-12-09: two new
edges. `custodes-backlog-review` writes through the broker (`/v1/act` on `BacklogReviewBroker`, run
on `PAT_BACKLOG_REVIEW`) for its HOTL classes only, the author status ping and `HELP_WANTED`
removal (and since ADR 0030 the full-review label on a pull request), capped at 5 a day, with the class limits enforced again by the broker
(`workers/github-broker/src/hotl.ts`, from its own read and audit; ADR 0021), on instances in
`LIVE_INSTANCES` (the sandbox; OWASP stays in shadow
until the sandbox e2e); every other action still goes to its D1 digest, and it asks for no approval
link. It gets the `EMAIL` binding (same sender and recipient as triage's digest) for a summary
e-mail at 07:00 and 16:00 Warsaw time (second cron `0 5,6,14,15 * * *`). D1 gets a `reported_at`
column. The broker gets the Secrets Store binding `PAT_BACKLOG_REVIEW` (`github-pat-backlog-review`,
synced by deploy-workers from the `prod` secret). No new Worker). Before that, 2026-12-09 (#132: implementation-check removed; `custodes-triage`
hosts triage and proposal-review only and deletes the `ImplementationCheckAgent` namespace with its
data; `reads.implementation-check` is gone from the broker policy; no new Worker, binding, edge or
secret). Before that, 2026-12-09 (#200, ADR 0028: AI Gateway Guardrails in FLAG mode on the
`custodes` gateway, managed by Terraform; every request through the gateway, OpenRouter included,
is evaluated by Llama Guard 3 and Prompt Guard 2 on Workers AI and flags go to the gateway logs;
nothing is blocked; Jev, direct to OpenRouter, is not covered; no new Worker, binding, edge or
secret). Before that, 2026-12-08 (#161 B2, ADR 0027: cheatsheet-review's security
reviewer gets a deep pass, a tool loop on the ADR 0023 runtime (Opus 5.5 through AI Gateway with
BYOK, GPT-6.1 Sol through OpenRouter on AI Gateway as fallback, same `AI_GATEWAY_TOKEN`) that
replaces ADR 0020's source fetch and pass 2. Its tools: `fetch_url` (anonymous GETs, `fetchable` on
every hop, no fetch count, bounded by 12 rounds, 2 USD and 20 minutes), `read_source`
(`raw.githubusercontent.com` only, URL built by code) and `run_in_sandbox`. New binding `RUN_SANDBOX`
in custodes-cheatsheet-review: the `RunSandbox` Durable Object starts a fresh Cloudflare Container
per call from the `workers/cheatsheet-review/sandbox` image with `enableInternet: false`, no env and
no secret, runs the model-written script as uid 10001 with no new privileges (60 s, 16 KB per
stream) and destroys it. New boundary TB9. cheatsheet-review becomes T3 (`executesCode`); no new
GitHub grant or secret. The deploy pushes the image, so `CLOUDFLARE_API_TOKEN_DEPLOY` needs Workers
Containers: Edit). Before that, 2026-12-07 (#161 B1, ADR 0026: custodes-cheatsheet-review gets a
`workflows` binding to its own `CheatsheetReviewWorkflow`; each review runs as one Workflow step
that calls the agent's Durable Object by RPC with the pull request number, the agent instance name, the Workflow's instance id and its creation time only. No new secret,
broker grant or edge outside the Worker. Earlier the same day, #184: no new Worker, binding or secret.
cheatsheet-review gets four broker reads with `PAT_READONLY` (`pull_review_comments`, `pull_runs`,
`pull_failed_logs`, `repo_index`) and one action, `issue.label.add` of `WAITING_UPDATE` only
(`labelsToAdd`), on OWASP inside the approved review bundle. New edge: the broker reads failed job
logs, following the redirect only to GitHub's log storage hosts, without the token; the excerpt
reaches the judge as untrusted text. `pull_runs` and `pull_failed_logs` keep only runs of the pull
request's own head repository and branch. Duplication checker now GPT-6.1 Sol through OpenRouter on
AI Gateway; the second voice gets 32k tokens; ADR 0017 amendments 2026-12-03). Before that,
2026-12-02 (#185, #132: no new Worker, binding, edge or secret. The
`issue` and `pull` reads the model sees now carry `assignees` (logins); `pr.ci.approve` in the broker
and in the operator's `/backlog-digest` path also allows the root `Index.md` (operator decision
2026-12-02); the digest skill writes labels and assignees through `gh api` REST). Before that,
2026-12-01 (#132, cron on: `custodes-backlog-review` gets the hourly
cron `41 * * * *` for the real instance `owasp-cheatsheetseries`; still shadow, `hitl`, kill switch and
$3/day tree budget. A run already in progress answers `ok: false`. No new Worker, binding, edge or
secret. The deploy's model smoke fails on a broken request for either provider and only warns when a
provider is unavailable). Before that, 2026-12-01 (#180, #132 v2: no new Worker, binding, edge or secret.
backlog-review's policy widens to `pr.close`, `pr.ci.approve` (Markdown-only fork PRs, checked in the
broker), the `custodes_cheatsheet_review` label (ADR 0024 grant, broker cap 3/day) and the `pulls`,
`pull_files`, `pull_compare`, `pull_runs` and `pull_review_comments` reads (the last one an operator
decision of 2026-12-01 in #180), all digest-only in shadow and `hitl`). Later on 2026-12-01 (#132,
operator decisions): `pull_runs` lists every run at the head (not only held ones) so CI results are
visible; `pr.ci.approve` in the broker still approves only held runs. No new Worker, binding, edge or
secret.
Before that, 2026-11-30 (#178: no new Worker, binding, edge or secret. agents
0.34 adds sub-agent routing (`/sub/<class>/<name>`) behind the existing `/agents/*` route;
`CustodesAgent.onBeforeSubAgent` refuses it with 404 for every agent, and the gateway strips the
SDK's `x-cf-agents-*` and `x-agents-*` headers (a sub-agent URL header skips the hook on a WebSocket connect), so
the route reaches only the named instances, as before. backlog-review's `timeline` read is unchanged on the wire; the
model now gets it compact, newest first, without other repositories' cross-references. Model order
swapped: GPT-6.2 Sol through OpenRouter is the primary and Sonnet 5.5 the fallback, same gateway
and token; OpenRouter now sees issue text on every run). Before
that, 2026-11-26 (#132 v1 / #140b: new Worker `custodes-backlog-review`,
the first agent on the runtime, in shadow. On demand only, cron off until its evals pass; its own broker entrypoint
(`BacklogReviewBroker`) for reads only. The broker limits `cheatsheet_search` with `SEARCH_LIMIT`.
It calls AI Gateway with `AI_GATEWAY_TOKEN`. Its D1 digest `custodes-backlog` is read by the
operator's Claude Code session through the Cloudflare API: a new boundary, TB8. No GitHub write: the
policy grants issue actions in hitl so the shadow digest shows what live would do, and
`PAT_BACKLOG_REVIEW` has no secret). Before that, 2026-11-26 (#167: Terraform creates the empty
D1 database `custodes-backlog`). Before that, 2026-11-25 (#140a slice 3, ADR 0023: the agent runtime is library
code on `CustodesAgent` and `@custodes/llm`, used by no deployed agent yet; when one runs it, its
run state and event channel live in that agent's Durable Object SQLite, the operator kills a run
or lists its events through the existing Access-protected `/agents/*` route, and a runtime write
carries the snapshot it read; no new Worker, binding, edge or secret). Before that, 2026-11-25 (#143, ADR 0024: approval bundles for pull requests,
`issue.close` and `issue.unassign`, the people and comment rules in the broker's `act()` with a
thread read through the agent's read policy, GitHub writes never follow redirects; no new Worker,
binding, edge or secret). Before that, 2026-11-23 (#139, ADR 0022: `policy.json` gains a declared `tier`
per agent and a CI-only ceiling, `boundary.json`; no runtime flow changes). Before that, 2026-11-19 (#155, cheatsheet-review 0.3.0: the public web pages the
agent fetches are drawn, including the sources its security reviewer asks for (ADR 0020); the size
facts no longer read the default branch. Before that, 2026-11-18: tombstones, the `isolated` policy
flag and the cutover workflow removed; triage keeps to new issues; the digest carries the author's
inert text).

## The whole system

```mermaid
flowchart LR
  classDef untrusted fill:#fde2e1,stroke:#c0392b,color:#000
  classDef secret fill:#fff3cd,stroke:#b7791f,color:#000
  classDef store fill:#e8eef7,stroke:#2c5282,color:#000
  classDef noauth fill:#eeeeee,stroke:#777777,color:#000

  subgraph INTERNET["Internet: untrusted"]
    GH["GitHub repos<br/>issues, PRs, comments, labels"]:::untrusted
    OP["Operator<br/>browser or custodes CLI"]
    ANY["Anyone"]:::untrusted
    INMAIL["Inbound e-mail"]:::untrusted
    WEB["Public web pages and raw.githubusercontent.com files<br/>linked in PRs, or chosen by the<br/>security reviewer's deep pass (ADR 0027)"]:::untrusted
  end

  subgraph EDGE["Cloudflare edge"]
    ACCESS{{"Cloudflare Access<br/>JWT, approver list"}}
    ER["Email Routing<br/>catch-all"]
  end

  GW["custodes-gateway<br/>secret: GITHUB_WEBHOOK_SECRET<br/>no KV binding"]:::secret

  subgraph QUEUES["Queues"]
    QPR[("custodes-inbound-pr-gate")]:::store
    QCR[("custodes-inbound-cheatsheet-review")]:::store
  end

  subgraph AGENTS["Agent Workers: one per agent, own Keyholder key (ADR 0018)"]
    TRI["custodes-triage<br/>triage (new issues only), proposal-review<br/>crons; secret: AI_GATEWAY_TOKEN"]:::secret
    TAP["custodes-triage-apply<br/>no model, no secret"]
    PRG["custodes-pr-gate<br/>crons and queue<br/>secrets: AI_GATEWAY_TOKEN, OPENROUTER_API_KEY"]:::secret
    CSR["custodes-cheatsheet-review (T3)<br/>queue; secret: AI_GATEWAY_TOKEN<br/>Workers AI toMarkdown for PDF sources<br/>review runs in its own Workflow (ADR 0026)<br/>deep pass: tool loop (ADR 0027)<br/>supervisor: Clef via AI binding (ADR 0031, enforce)"]:::secret
    BLR["custodes-backlog-review<br/>runtime agent (ADR 0023); HOTL for five classes, bundle approvals for the rest (ADR 0033)<br/>on LIVE_INSTANCES (sandbox, OWASP); approval tokens in its DO<br/>hourly cron (OWASP), summary cron and on demand; secret: AI_GATEWAY_TOKEN<br/>supervisor: Clef via AI binding (ADR 0031, enforce)"]:::secret
    SIM["custodes-self-improvement (T2, ADR 0029)<br/>weekly cron; secret: AI_GATEWAY_TOKEN<br/>supervisor: Clef via AI binding (ADR 0031, enforce)"]:::secret
  end

  subgraph SANDBOX["TB9: sandbox (no network)"]
    SBX["RunSandbox DO + Cloudflare Container<br/>(binding RUN_SANDBOX, ADR 0027)<br/>container: enableInternet: false, no env (SANDBOX_ENV only), no secret<br/>DO shares the Worker env, its code reads none<br/>fresh per call, uid 10001, 60 s, 16 KB"]
  end

  BLD[("D1: custodes-backlog<br/>verdicts, routed actions (90 days)")]:::store

  REG["custodes-agents<br/>GET /registry only<br/>no binding, no secret"]:::noauth

  BR["custodes-github-broker<br/>policy, kill switch (only writer), approvals, rate limit,<br/>signature and nonce check, audit, countersign,<br/>verifies the operator's Access token on admin writes<br/>PATs in Secrets Store; Keyring DO"]:::secret
  D1[("D1: audit, approvals, nonces")]:::store
  KV[("KV: kill switch")]:::store
  GHAPI["api.github.com"]
  LOGS["GitHub Actions log storage<br/>*.actions.githubusercontent.com,<br/>productionresultssa*.blob.core.windows.net"]:::untrusted

  subgraph MODELS["Model providers"]
    AIG["AI Gateway<br/>BYOK keys stored there<br/>Guardrails: prompts FLAG,<br/>responses BLOCK S1–S5, S8–S13, ADR 0028"]:::secret
    ANT["Anthropic"]
    ORT["OpenRouter"]
    WAI["Workers AI"]
  end

  OUTMAIL["Email Sending<br/>operators only"]

  GH -- "webhook, HMAC verified" --> GW
  OP -- "/admin, /agents/:class, approval links" --> ACCESS
  ACCESS -- "verified JWT" --> GW
  ANY -- "/verify/:id, read only" --> GW
  GW -- "pull_request events, best effort" --> QPR
  GW -- "labeled events, must succeed" --> QCR
  QPR --> PRG
  QCR --> CSR
  GW -- "/agents/:class after Access" --> TRI
  GW -- "/agents/:class after Access" --> PRG
  GW -- "/agents/:class after Access" --> CSR
  GW -- "/agents/:class after Access: run, summary, run kill, events" --> BLR
  BLR -- "signed, BacklogReviewBroker: reads (issues, pulls, pull_files,<br/>pull_compare, pull_runs, pull_review_comments;<br/>cheatsheet_search limited)" --> BR
  BLR -- "untrusted text inside untrusted();<br/>OpenRouter (GPT-6.2 Sol), Anthropic as fallback" --> AIG
  BLR -- "signed, BacklogReviewBroker /v1/act: HOTL only (status ping, HELP_WANTED add/removal on issues;<br/>full-review label on a PR, ADR 0030), 5/day; pr.ci.approve for *.md-only PRs, 10/day of its own; snapshot checked;<br/>class limits enforced by the broker (hotl.ts, C29); model id; LLM disclosure added by the broker" --> BR
  BLR -- "signed, BacklogReviewBroker: one bundle approval per verdict<br/>(ADR 0033; pr.review.approve, comments, assign, close ...)" --> BR
  BLR -- "verdicts, routes (act, approval, drop/deferred); reported_at" --> BLD
  BLR -- "summary 07:00 and 16:00 Warsaw: HOTL actions, approval links,<br/>deferred, Needs a look, inert reasons, stops" --> OUTMAIL
  GW -- "KeyAdmin: public keys, Rotate" --> AGENTS
  GW -- "GET /registry" --> REG
  GW -- "BrokerAdmin + operator's Access token:<br/>decide (backlog-review: also Wrong verdict, ADR 0033),<br/>rotate, halt, resume; audit" --> BR
  BR -- "Access team keys (certs)" --> ACCESS
  TRI -- "RPC TriageApplyIntake: proposals" --> TAP
  TRI -- "signed, TriageBroker: reads" --> BR
  SIM -- "signed, SelfImprovementBroker: reads (outcomes, opening posts, own open PRs; contents of<br/>mackowski/custodes), /v1/history (triage-apply, backlog-review; Wrong verdict state and note, ADR 0033), pr.draft.create<br/>(draft PR on mackowski/custodes only)" --> BR
  GW -- "/agents/:class after Access: run, run kill, events<br/>(service tokens read only)" --> SIM
  SIM -- "untrusted text inside untrusted();<br/>OpenRouter (Sol), Anthropic as fallback" --> AIG
  BLD -- "SELECT only, in code (binding BACKLOG_READ, T6):<br/>verdicts as untrusted text" --> SIM
  TAP -- "signed, TriageApplyBroker: bundle approvals" --> BR
  PRG -- "signed, PrGateBroker: reads, pr.close" --> BR
  CSR -- "signed, CheatsheetReviewBroker: reads (incl. CI runs and<br/>failed job logs), review + WAITING_UPDATE label bundle" --> BR
  BR -- "reads state; halt, resume" --> KV
  BR --> D1
  BR -- "only holder of GitHub tokens" --> GHAPI
  GHAPI -- "issue and PR text" --> BR
  BR -- "job log redirect, anonymous GET,<br/>GitHub log hosts only" --> LOGS
  LOGS -- "CI log text (fork-controlled)" --> BR
  TRI -- "untrusted text inside untrusted();<br/>Anthropic (Sonnet 5, Opus 5.5), GPT-6.2 Sol fallback (outage or exact credit 400)" --> AIG
  PRG -- "untrusted text inside untrusted()" --> AIG
  CSR -- "untrusted text inside untrusted(); PDF bytes for toMarkdown;<br/>deep loop: model that answered pass 1 (Opus 5.5 BYOK,<br/>Sol on outage; or GPT-6.1 Sol alone, #231)" --> AIG
  CSR -- "RPC: model-written script only (≤16 KB),<br/>≤8 runs per review" --> SBX
  SBX -- "stdout, stderr (≤16 KB each), exit code:<br/>untrusted, into untrusted()" --> CSR
  PRG -- "Jev direct, ADR 0011" --> ORT
  CSR -- "anonymous GET, fetchable on every hop:<br/>link audit, claim sources, deep pass's<br/>fetch_url and read_source" --> WEB
  WEB -- "page text, into untrusted()" --> CSR
  BLR -- "AI binding: Clef judges each HOTL write and approval request (supervisor, ADR 0031):<br/>charter + run record and step inside the untrusted envelope" --> AIG
  SIM -- "AI binding: Clef judges pr.draft.create (supervisor, ADR 0031)" --> AIG
  CSR -- "AI binding: Clef judges the review, approval requests and<br/>fetch_url, read_source, run_in_sandbox (supervisor, ADR 0031)" --> AIG
  AIG --> ANT
  AIG --> ORT
  AIG --> WAI
  TRI -- "digest, incl. inert author text" --> OUTMAIL
  PRG -- "summary" --> OUTMAIL
  CSR -- "approval link" --> OUTMAIL
  SIM -- "weekly result: PR link, counts, codes" --> OUTMAIL
  INMAIL --> ER
  ER -- "approve@, reject@: refused by the gateway; the rest: dropped" --> GW
```

Legend: red = untrusted input, yellow = holds a credential, blue = stored state, grey = holds
nothing. Every arrow into a model carries untrusted GitHub text wrapped in `untrusted()`, and every
answer goes through `parseStructured()` (CLAUDE.md invariant 2). The supervisor's calls (ADR 0031) are the exception: Clef
returns two probabilities, no text, and the judge reads them with `verdictOf` (both ≥ 0.8 or the step
stops); its state (the run's record and the proposed step) is enveloped as untrusted, and the
code-built definition goes into its questions.

## Trust boundaries

| #    | Boundary                                 | What crosses it                                                                                                                                                                                                                                                                                                              | Control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TB1  | Internet → gateway                       | webhooks, operator requests, `/verify`                                                                                                                                                                                                                                                                                       | webhook HMAC; Cloudflare Access JWT and approver list for `/admin` and `/agents`; service tokens may only trigger run, digest or summary, never for self-improvement (`PERSON_ONLY_CLASSES`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| TB2  | gateway → agent Workers                  | queued webhook fields (no bodies), operator requests                                                                                                                                                                                                                                                                         | `queuedFields()` minimises payloads; the consumer re-checks repo, label and sender (`route()`); unknown classes are a 404 (no fallback); agents SDK sub-agent paths (`/sub/<class>/<name>`) are a 404 (`CustodesAgent.onBeforeSubAgent`) and `x-cf-agents-*` / `x-agents-*` headers are stripped (#178)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| TB3  | agent Worker → broker                    | action and read requests, approval requests; a runtime write carries the snapshot it read (ADR 0023)                                                                                                                                                                                                                         | Ed25519 signature by the Worker's own key, nonce, per-Worker entrypoint admits only its agent ids; the default entrypoint refuses everything; before the request leaves the Worker, the supervisor judges each write and approval request of a non-exempt agent (ADR 0031: `CustodesAgent.supervise()`, `enforce`: a stop is `supervisor_hold`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| TB4  | broker → GitHub                          | writes and reads                                                                                                                                                                                                                                                                                                             | policy (`policy.json`), kill switch, approvals, rate limits, audit record countersigned; PATs only here; comments: people rule (thread + policy `maintainers`, text only) and comment rules on every path, trigger-label daily cap (ADR 0024); writes never follow a redirect; a job log read follows its redirect by hand only to GitHub's log hosts, without the token; a runtime write with a snapshot runs only if the target still matches it, and `issue.close`/`pr.close` take the thread kind from the action (ADR 0023)                                                                                                                                                                                                                                                                                                                                                                                                          |
| TB5  | GitHub text → model                      | issue, PR and comment text; public web pages cheatsheet-review fetched (PR links, claim sources, pages and files its security reviewer's deep pass chose, ADR 0027); sandbox output; self-improvement's timeline events, opening posts, D1 verdicts, `/v1/history` action JSON, Custodes files and feedback notes (ADR 0029) | `untrusted()` envelopes (every tool result as `untrusted('tool:<name>')`), `parseStructured()` with zod, injection evals; fetches: `fetchable` on every hop (https, public DNS, no IP, not `custodes.work`, `api.github.com`, `uploads.github.com` or `*.workers.dev`), no credentials; no non-default port on the URL the model gives (`requestable`); `read_source` only on `raw.githubusercontent.com`; the deep pass can only add findings (`mergePasses`), capped at 12 rounds, 2 USD, 20 minutes; the supervisor's judge writes no text (two probabilities, one question per call), its state is enveloped, line ends in record lines are replaced, a step over 12,000 characters stops (`too_large`; only a draft is judged in up to 8 parts)                                                                                                                                                                                      |
| TB6  | agent Worker → e-mail                    | digests, summaries, approval links                                                                                                                                                                                                                                                                                           | `send_email` `allowed_destination_addresses` = the gateway's `APPROVER_EMAILS` (`bindings.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| TB7  | operator click → broker action           | approval decision                                                                                                                                                                                                                                                                                                            | link token bound to the action hash, single use; decided only on `BrokerAdmin` (gateway only), which verifies the approver's own Access token itself (#104); the broker re-checks the snapshot (issue, or pull request with head SHA and reviews, ADR 0024)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| TB8  | backlog-review e-mail → approval page    | approval links (token from the agent's DO), inert model reasons; the operator decides on the page (Access) with Approve, Reject or Reject as a wrong verdict (ADR 0033; until then D1 digest → operator session)                                                                                                             | as TB7 (Access identity on the approver list plus the single-use token, bound to the bundle hash; decided on `BrokerAdmin`); the token is stored only in backlog-review's DO SQLite (`approval_links`) and the e-mail, never in D1, a log or a span, and linked only if it matches `ApprovalToken` on the https `APPROVAL_LINK_BASE`; model reasons are inert text in the e-mail (TB6); every action re-checked by `createBundleApproval` when asked and by `act()` when approved (snapshot, thread people, comment rules, LLM disclosure); a click while halted leaves the approval pending; Wrong verdict only for `WRONG_VERDICT_AGENTS`, a state enum and a note of at most 300 characters (C32)                                                                                                                                                                                                                                      |
| TB9  | agent Worker → sandbox                   | a script the deep pass's model wrote after reading the PR and fetched pages (ADR 0027); its output back                                                                                                                                                                                                                      | `RunSandbox` Durable Object per call (`newUniqueId()`), fresh container destroyed after the call, `enableInternet: false`, no env or secret, fixed command, script as a file run as uid 10001 with `--no-new-privs`, 60 s and 16 KB per stream, 16 KB script, 8 runs per review; output is untrusted (TB5); only custodes-cheatsheet-review may bind a container, and only an agent with `executesCode` (T3, `bindings.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| TB10 | agent draft → Custodes repository and CI | model-written files of self-improvement's draft pull request on `mackowski/custodes` (ADR 0029)                                                                                                                                                                                                                              | `pr.draft.create` only for self-improvement on `mackowski/custodes` (`actionDenial`); explicit file list `SUITE_FILES` (two agent pages among them, no prefix), `agent.md` frontmatter unchanged, append-only `cases-lessons.yaml` and new lesson fixtures (`draftPathProblem`, `existingFileProblem`) in the broker and again in the check `agent-pr-guard` (run from the base commit; a required check on `main` since 2026-12-10, T8); symlinks and submodules refused; draft forced; one open agent PR; eval cases are data read by `evals/lib` (templates and `file://`/`package:` vars refused); the draft can write no TypeScript (prompt files are text, built by `withUntrustedRules` and checked with `promptFromTemplate` by the agent, `agent-pr-guard` and `evals/lib/write-prompts.ts`), `evals.yml` and Claude review only on ready or a manual dispatch; procedural: the operator reviews the diff on GitHub before ready |

## Where each credential lives

| Credential                                 | Holder                                                                                                                                                                                                                                                                     | Used for                                                                                                                                                                |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub PATs (`PAT_*`, Secrets Store)       | custodes-github-broker only                                                                                                                                                                                                                                                | every GitHub read and write; `PAT_SELF_IMPROVEMENT` (ADR 0029) is to be created fine-grained, `mackowski/custodes` only, Contents and Pull requests (operator step, E2) |
| Broker Keyring (Ed25519, approval HMAC)    | custodes-github-broker (Durable Object)                                                                                                                                                                                                                                    | countersigning audit records, links                                                                                                                                     |
| Agent keys (Ed25519, Keyholder)            | each agent Worker, its own                                                                                                                                                                                                                                                 | signing its broker calls                                                                                                                                                |
| `AI_GATEWAY_TOKEN`                         | custodes-triage, -pr-gate, -cheatsheet-review, -backlog-review, -self-improvement                                                                                                                                                                                          | calling AI Gateway                                                                                                                                                      |
| `OPENROUTER_API_KEY`                       | custodes-pr-gate only                                                                                                                                                                                                                                                      | Jev, direct (ADR 0011)                                                                                                                                                  |
| Provider keys (BYOK)                       | AI Gateway                                                                                                                                                                                                                                                                 | Anthropic, OpenRouter                                                                                                                                                   |
| `GITHUB_WEBHOOK_SECRET`                    | custodes-gateway                                                                                                                                                                                                                                                           | verifying webhooks                                                                                                                                                      |
| Kill switch (KV, write)                    | custodes-github-broker only (the gateway asks it with the operator's token; #104)                                                                                                                                                                                          | halt and resume                                                                                                                                                         |
| Approval link tokens (HMAC, single use)    | issued by custodes-github-broker (Keyring); stored until the summary e-mail by custodes-backlog-review (DO SQLite `approval_links`, ADR 0033); custodes-triage puts triage-apply's straight into its digest (ADR 0019), custodes-cheatsheet-review its own into its e-mail | the operator's e-mail link; useless without an Access session on the approver list (C17)                                                                                |
| CI: Cloudflare deploy token, Anthropic WIF | GitHub Actions, `prod` environment                                                                                                                                                                                                                                         | deploys (incl. the sandbox image, Workers Containers: Edit), Claude review and evals                                                                                    |

Not credentials, but named here because links are built from them (plain `vars`, ADR 0033 and
#211): the broker's `OPERATOR_GITHUB_LOGIN` (the profile link in the `llm` disclosure, never a
mention); `APPROVAL_LINK_BASE` on custodes-backlog-review, -cheatsheet-review and -triage (the
gateway's Access-protected approval page); `KILL_SWITCH_URL` on every agent Worker that binds
`EMAIL` (the gateway's kill switch page at the end of every e-mail).
