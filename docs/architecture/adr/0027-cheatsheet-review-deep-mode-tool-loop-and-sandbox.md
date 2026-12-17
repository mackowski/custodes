# 0027. cheatsheet-review deep mode: the security reviewer as a tool loop with a sandbox (T3)

- Status: accepted
- Date: 2026-12-08
- Deciders: Jakub Maćkowski (decisions on #161, 2026-12-02 "Grill results" and 2026-12-07 "Deep mode (item 6): decisions")

## Context

Issue #155 found that the original OWASP review command (A) finds problems our pipeline (B) does
not: it reads full primary sources, follows them where they lead, and runs the code a sheet
shows. ADR 0020 gave B's `security-reviewer` a bounded fetch: one round of at most 4 URLs, then a
second pass that may only add findings. On the A/B pull requests that closed part of the gap, not
all of it. On PR 3022 the OWASP command needed 22 minutes of wall time; B needs about 1.5.

#161 item 6 asks for a "deep mode". Since ADR 0020 the building blocks exist:

- **A model loop** with round and USD caps, `untrusted()` on every tool result, `parseStructured()`
  on the answer, a run-scoped kill and an event channel (ADR 0023, `packages/llm/src/runtime.ts`
  `runLoop`), with an OpenRouter fallback that speaks the same protocol
  (`packages/llm/src/openrouter-messages.ts` `withFallback`).
- **A sandbox for T3** (ADR 0025): Cloudflare Sandbox, no egress, no credentials, the loop stays
  in the Worker.
- **A review that may run 30 minutes** (ADR 0026): one Workflow step per review, a 30-minute cap
  enforced by the Durable Object, guarantees that rest on the stored `reviews` row.

Research for this ADR (`.claude/agent-memory/cloudflare-researcher/sandbox-1.0-api.md`, on the
#161 B branch, verified 2026-12-07) changes two facts ADR 0025 assumed:

- `@cloudflare/sandbox` 1.0 has no `Sandbox` class or `getSandbox()`. The sandbox is our own
  Durable Object that drives `this.ctx.container` (`start({ enableInternet: false })`, `exec`,
  `destroy`). The package only ships helpers (`Files`). Latest is 1.0.3 (2026-10-22).
- DNS. Cloudflare's outbound-traffic page (developers.cloudflare.com/containers/configuration/
  outbound-traffic, read 2026-12-08) says: "When `enableInternet` is `false`, only traffic that an
  intercept handles can leave the container", "Other lookups time out" and "DNS lookups never reach
  a public resolver, so DNS cannot carry data out of the container." ADR 0025 accepted a DNS leak
  that, per the current docs, does not exist with no intercepts. We do not rely on this alone
  (below).

The Containers `scheduling_policy: durable_object` that the 1.0 pattern uses is a public beta, and
the policy cannot be changed once the container application exists.

## Decision

We will run the `security-reviewer` of every cheatsheet-review run that asks for security
reviewers (the "content" and "code" depths) as a **tool loop on the ADR 0023 runtime**, after its
first pass, with three tools, one of which executes code in a sandbox. cheatsheet-review becomes a
**T3** agent.

1. **Always on.** Deep mode runs on every such review. There is no classifier, no shadow phase and
   no daily budget. On OWASP every review still waits for the operator's approval
   (`requiresApprovalOn`, unchanged); on the sandbox repository it posts.
2. **Where it sits.** Pass 1 runs as today (ADR 0020 step 1). The loop replaces ADR 0020 steps
   2 and 3 (code fetching up to 4 `sourceRequests`, then pass 2): its trusted task is built by code
   and carries the pass-1 input and pass-1 report (both enveloped, as pass 2 got them today) and
   pass 1's `sourceRequests` as hints that code does not fetch. `security-second-voice` and every
   other role are unchanged and get no tools.
3. **Tools.** Each tool result reaches the model only through `untrusted('tool:<name>')`, applied
   by the runtime (ADR 0023).
   - `fetch_url(url)`: the existing link fetcher (`links.ts` `fetchLink`/`fetchSource`, PDFs
     through `toMarkdown`) behind `fetchable()` on every hop and `requestable()` (no userinfo, no
     non-default port), as in ADR 0020. Any public https host; no allowlist.
   - `read_source(repo, ref, path)`: an anonymous GET of `raw.githubusercontent.com`, URL built by
     code from validated parts. Never the GitHub API and never a token (invariant 1, ADR 0020).
   - `run_in_sandbox(script)`: runs one bash `script` (which may call git, python3 or node) in a
     fresh sandbox. No files are copied in: the script itself is the only input, written by code
     as file content, never on a command line.
4. **Sandbox.** Our own `RunSandbox` Durable Object in the cheatsheet-review Worker, using
   `@cloudflare/sandbox` 1.0.3 (exact pin) on Containers with `scheduling_policy: durable_object`.
   One fresh container per `run_in_sandbox` call (a new Durable Object from `newUniqueId()`),
   `start({ enableInternet: false })` with no outbound intercept, a fixed environment, no
   credential, no mount, no snapshot, destroyed in a `finally` when the call ends, whatever the
   outcome. The script runs as uid 10001 with no new privileges. The image has git, bash, python3 and node and nothing
   else we do not need; it is built from a Dockerfile in the repository, by wrangler, in CI.
5. **Caps per deep run.** 2 USD, 20 minutes of wall time, 12 rounds, 8 `run_in_sandbox` calls of
   at most 60 s and 16 KB of output each. The runtime's own limits stay (8 tool calls per response,
   3 identical calls, 40,000 characters per tool result). Between rounds and before every tool
   call the loop also stops when the review's stored row is no longer this run's `running` row, or
   only 10 minutes of the review's 30-minute cap (ADR 0026) are left: kept for one round's
   overshoot and the claim verifier and judge at normal latency, so pass 1 still posts. It does not
   cover their timeouts plus fallbacks; if a review ends `timed_out` after a deep stop, the reserve
   is raised (fail-safe meanwhile: `timed_out`, the operator e-mailed, nothing posted). Shortcut:
   the caps are checked between rounds, so a run can end one round over: that round's input is the
   full context plus up to 8 × 40,000 characters of new tool results, up to about 5 USD per review with
   token-dense pages (1–2 characters per token). Accepted: only the operator's label or
   backlog-review's (3 a day per repository) starts a run. Every one of these ends the loop with a **stop reason**, never a throw,
   so the pipeline does not turn it into a failed role and a partial-review e-mail.
6. **Model.** Claude Opus 5.5 through AI Gateway, with GPT Sol through OpenRouter as the fallback
   (`withFallback`: on a provider outage only, per round). Both must pass a new eval suite,
   `cheatsheet-review-deep`, injection cases included, before deep mode ships (passed on #198,
   2026-12-08). The full suite is manual (`workflow_dispatch`); its three injection cases also run
   on Opus on every pull request that changes the loop, its prompt, tools, merge or eval provider,
   as `cheatsheet-review-deep-injection` (operator, 2026-12-09, after the Claude security review
   of #198). The loop keeps every page it read with no limit on their number: accepted
   (operator, 2026-12-09), threat-model row D17.
7. **Output and merge.** The loop's answer is parsed with `parseStructured()` into the existing
   `ReviewerReport` and merged as ADR 0020 pass 2: `mergePasses` keeps every pass-1 finding and
   the stronger verdict, so the loop can only add findings. Added findings follow ADR 0020's claim
   rules (a claim on a page the loop read, checked by the claim verifier; `fetchedOnly` refutations
   unchanged). If the loop stops without an answer, pass 1 stands and the review says the deep
   pass did not finish, with the stop reason as an enum.
8. **Tier.** `policy.json` gains a per-agent field **`executesCode: true`**. It raises the agent's
   tier to **T3**: the schema requires `tier` to equal the highest of its actions' tiers and T3
   when `executesCode` is true (amends ADR 0022's equality rule). The field is added to the
   `boundary.json` ceiling (a policy may not set it where the boundary does not) and to
   `scripts/policy-diff.ts`, so turning it on shows in the PR's capability diff (operator decision
   A). The GitHub policy is otherwise unchanged: no new `BrokerAction`, no new read.
9. **Deploy.** Only from CI, with wrangler; the container image is built in the deploy job. No
   Terraform resource exists for Containers (ADR 0025).

This ADR amends **ADR 0020** (a model-chosen loop of fetches instead of one round of 4 sources;
pass 2 is replaced), **ADR 0021** (cheatsheet-review becomes T3, and its exception now covers T3)
and **ADR 0023** (a loop whose tools are not all reads, with no daily budget, see below), and is
the first user of **ADR 0025**. On acceptance their status lines say so.

### Operator decisions on the open questions (2026-12-08)

1. **Side-by-side reviews in one Durable Object.** ADR 0026 lets two reviews of one repository run
   at once in one Durable Object, sharing its memory and its 4 model-call slots, and waiting for a
   slot counts against each review's 30-minute cap. Two deep loops (12 rounds each) would starve
   each other and the other roles. **Decided (operator, 2026-12-08):** at most one deep loop per
   Durable Object (one per repository) at a time; a review that starts while another holds it runs
   pass 1 only, and its review says deep mode was skipped because another review was running.
2. **Evals while the Anthropic and OpenRouter balances are empty.** Both models must pass
   `cheatsheet-review-deep`. **Decided (operator, 2026-12-08):** the operator tops up both
   balances; the paid suite runs through AI Gateway (the production transport) with the operator's
   approval of the cost. A local approximation through Claude Code's login would not count.
3. **Fetch count.** ADR 0020 accepted up to 4 steered anonymous GETs per run; with 12 rounds and 8
   calls per response the loop could make about 90. **Decided (operator, 2026-12-08):** no
   separate fetch counter ("as many as needed"); the rounds, time and USD caps bound it. Every fetch
   still goes through `fetchable`/`requestable`, and the accepted risk is recorded in the threat
   model (steered anonymous GETs to public hosts, a query-string channel for public data only).
4. **Findings that rest on a sandbox run.** ADR 0020 drops an added finding whose claim does not
   point at a page the pass was given, and the claim verifier cannot fetch a sandbox result.
   **Decided (operator, 2026-12-08):** a claim may name a `run_in_sandbox` call of this run as its source;
   code (no model) checks that its locator appears verbatim in that call's recorded output, marks
   the finding "shown by a model-written sandbox script" (the check stops a literal echo of the
   locator, not a script that builds it: accepted risk), and drops it otherwise.

## Alternatives considered

- **A classifier or the operator decides per review when to go deep.** Rejected by the operator:
  the review that needs depth is not visible from the diff, and one mode is simpler to evaluate.
- **A shadow phase before deep mode posts.** Rejected: every OWASP review is already approved by
  the operator before it posts, which is a stronger gate than a shadow comparison.
- **A daily budget for deep mode.** Rejected by the operator: runs start only from the operator's
  label (or backlog-review's, capped at 3 a day per repository, ADR 0024), and each run is capped at
  2 USD.
- **Keep ADR 0020's single round of 4 sources and add only a sandbox.** It does not follow sources
  where they lead, which is where A found its extra findings.
- **The loop inside the sandbox, with network to AI Gateway.** Rejected in ADR 0025: untrusted code
  would share a machine with the loop.
- **`run_in_sandbox` with network** (to fetch dependencies or clone repositories). Rejected: no
  egress is the T3 rule, and `read_source` brings files in through code instead.
- **GitHub API reads for sources (`/v1/read`).** Not needed: the sources are public files, and an
  anonymous raw read keeps the broker's policy and the operator's token quota out of the loop.
- **Tools for `security-second-voice` too.** Rejected again (ADR 0020): the two voices stay
  independent, and the effect of the loop is measured on one.
- **The sandbox as a separate Worker or a T3 tier in the broker** (a `BrokerAction` for code
  execution). The broker is for GitHub side effects; code execution has none, so the tier is
  carried by `executesCode` instead.
- **A Terraform resource for the container.** None exists in the provider (ADR 0025).

## Consequences

- Reviews of content and code changes get sourced and executed findings beyond the diff, at the
  cost of up to 2 USD and 20 minutes more per review (today: about 0.15–0.30 USD and 1–2 minutes
  for ADR 0020's pass 2). The sandbox itself costs well under a cent per run.
- A review of content or code may now take up to about 25 minutes. It still ends inside ADR 0026's
  30-minute cap: the loop stops 10 minutes before the cap (checked between rounds and before every
  tool call), which leaves one round's overshoot and the claim verifier and judge at normal
  latency, so pass 1 still posts. Their timeouts plus fallbacks are not covered: a review that
  then ends `timed_out` fails safe (operator e-mailed, nothing posted), and the reserve is raised.
- The runtime needs, in B2: a stop hook between rounds (stored row, review cap, 20-minute wall
  time) with new stop reasons; an optional or per-run ledger instead of the required daily budget
  (ADR 0023 and `LoopDeps.daily` require one today); non-read tools; price rows for Opus 5.5 and the
  lineup's Sol (`packages/llm/src/prices.ts` refuses a model without one); and per-tool counters.
- The deep loop uses `runLoop` directly, not `runAgentTree`: there is no `agent.md`, no delegate
  and no `Proposal`. Its answer is a report that code merges; it proposes no action.
- The cheatsheet-review Worker gains a `containers` entry, a `RunSandbox` Durable Object and a
  Dockerfile. Deploys need Docker on the runner (wrangler builds the image). `wrangler dev` needs a
  local Docker engine; unit tests use a fake container. There is no CI e2e container job (operator
  decision, 2026-12-08): a real container is checked locally before ready, and the first production
  review confirms it.
- When Anthropic credit runs out, `withFallback` does not fall back (a 400 is the request's, by
  design since #178). Since #231 the deep pass then runs on Sol, because pass 1's security reviewer
  already moved to it (amendment below).
- The beta scheduling policy can change or break. Deep mode then fails closed: the sandbox tool
  answers an error, or the loop stops, and pass 1 stands.
- The agent page, `docs/agents/README.md`, `data-flow.md` and the security controls show T3, the
  container and the new edges when B2 lands (`/ship-pr`).

## Security considerations

- **Authority is unchanged.** The loop has no GitHub write and no broker access; its only output
  is a report that code merges, and every GitHub side effect still leaves through `act()` and the
  broker after `guard()`. The sandbox holds no credential and has no network, so code in it can
  reach neither GitHub, nor the broker, nor a model. The `RunSandbox` Durable Object is reachable
  only by RPC from the Worker; the Worker's router routes only `cheatsheet-review-agent`.
- **T3 is visible.** `executesCode` is in the schema, the boundary and the capability diff, so a
  PR that gives another agent code execution shows as a tier change and needs this ADR's controls.
  A CI check ties a `containers` entry in a Worker's wrangler config to `executesCode` in that
  agent's policy (threat model).
- **Untrusted input steering tools.** The PR, the pages and the sandbox output can all try to
  steer the next tool call. Bounds: the tools reach only public data, the caps above, the
  only-adds merge, the claim verifier, the judge, and the operator's approval on OWASP. Tool
  arguments are model output: code validates them and builds every URL; no files are copied into
  the sandbox.
- **Exfiltration.** Only public data is in the loop: the public PR, public sheets and pages, and
  the draft review. A steered query string can leak a draft the operator later rejects (accepted
  in ADR 0020). DNS out of the sandbox is closed per Cloudflare's docs; we keep ADR 0025's rule
  anyway (nothing non-public enters the sandbox). Since the docs describe a beta and the guest is
  undocumented, no-egress is checked on a real container before ready (local `wrangler dev` with
  Docker: DNS lookups and HTTP to an IP address must fail; the image has no `curl`) and in the first production review's traces, not in a
  CI probe, which would need a deployed test route (operator decision, 2026-12-08).
- **Verified locally (2026-12-08).** A real container (Rancher Desktop moby, `wrangler dev`, the image
  from `workers/cheatsheet-review/sandbox/Dockerfile`, code at b7f1d9d with `--no-new-privs`): the
  script runs as uid and gid 10001 with `HOME=/workspace`; git 2.47.3; no egress: DNS fails
  (`getent`, python) and HTTP to an IP (1.1.1.1, python `urllib` and node `fetch`) gets
  `ECONNRESET`; the image has no `curl`; a 120 s script is stopped at about 60 s with exit 124
  (`timedOut`); 200 KB of output comes back `truncated` with 16,384 bytes. Local dev is not proof
  of the production network: `enableInternet: false` in production is still to be confirmed on the
  first production review.
- **Sandbox output is untrusted data.** It is capped in the Durable Object (not only in the
  command: a process the script leaves behind can outlive it and write to the pipe), enveloped, never rendered
  raw, and reaches the review only as findings that pass the merge, the verifier and the judge.
  When stdout hits the cap the process is killed, so stderr and the exit code are lost (`exitCode`
  null or the kill's 137); citations then rest on stdout only (accepted).
- **Supply chain.** The image's base and the `sandbox-shim` source are pinned by digest, packages
  come from the base distribution only, and the image is built only in CI.
- **Logging.** Logs carry ids, stop reasons, counts and hosts. The deep loop does not write to the
  run event channel: its `record` hook keeps the tool calls (scripts included) in memory for the
  run only (`deep.ts` `runDeepLoop`). Scripts, model text and sandbox output appear only in trace
  spans while `TRACE_PAYLOADS` is `"true"` (ADR 0016).
- The threat model is in `docs/agents/cheatsheet-review.md` ("Deep mode (ADR 0027)"); its
  "missing" controls are B2's build list.

## Amendment 2026-12-17: the deep pass runs on the model that answered pass 1 (#231)

The deep pass starts on the model that answered the security reviewer in pass 1 (operator,
2026-12-16). Opus answered: the loop runs on Opus, with Sol as `withFallback`'s fallback on a
provider outage (429, 5xx, timeout), as in decision 6. Sol answered, because Opus failed (an empty
Anthropic balance answers HTTP 400): the whole loop runs on Sol from its first round
(`deep.ts` `deepSender`; the pipeline passes pass 1's model to `deepPass`). Nothing matches error
text: `isProviderOutage` and its rules are unchanged (#168 M1, the security review of #178, the ADR
0028 guardrail block, which still never reaches the other model). Sol is already the role's
declared fallback and passed the `cheatsheet-review-deep` suite on #198, so no new model is
chosen. Accepted risk: pass 1 moves to Sol on any Opus failure (ADR 0017), including ones a PR's
size or content can cause (refusal, an answer that does not parse, out of tokens, prompt too long,
timeout), so such content now moves the deep loop to Sol as well. The choice stays between the
role's two evaluated models, with the same tools, caps and supervisor. A Sol failure while it runs
the loop alone stops it as `error` with no Opus retry. Answers are still counted at Opus's price.
The review header and the `cheatsheet-review.deep` log line name the model of the loop's last
answer, or the model it started on when none answered.

Links: #161, #155, #231, ADR 0016, ADR 0020, ADR 0021, ADR 0022, ADR 0023, ADR 0025, ADR 0026.
