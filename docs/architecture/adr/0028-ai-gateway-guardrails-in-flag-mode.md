# 0028. AI Gateway Guardrails in FLAG mode, managed by Terraform

- Status: accepted
- Date: 2026-12-08
- Deciders: Jakub Maćkowski (decision on #136, 2026-12-08)

## Context

ADR 0021 makes output guardrails a required T2 control before the first T2 write outside the
sandbox repository (#136). cheatsheet-review is T2 and runs on OWASP without them under an accepted
exception (every OWASP review needs the operator's approval). #134 and #133b need them first.

Inventory of the live gateway `custodes` on 2026-12-08: no guardrails, no DLP, no spend limits.
Authentication, request logs (10,000, delete oldest), cache off and the rate limit (60 requests per
60 s, sliding) match `infra/terraform/modules/ai-gateway/main.tf`. ADR 0005, `packages/llm/src/gateway.ts`,
the Terraform README and the threat models said guardrails, DLP and spend limits were configured.
They were not.

Cloudflare AI Gateway Guardrails evaluate traffic that passes through a gateway with two models on
Workers AI: Llama Guard 3 8B for the hazard categories S1–S14 and Prompt Guard 2 for prompt
injection (P1, prompts only). Each category is set to FLAG, BLOCK or left out (ignored). FLAG marks
the request in the gateway logs, never stops it, and fails open when Workers AI is unavailable.
BLOCK fails closed: the request does not reach the provider (error 2016 for a prompt) or the answer
does not reach the caller (2017 for a response). Sources:
<https://developers.cloudflare.com/ai-gateway/features/guardrails/>, `.../set-up-guardrail/`,
`.../usage-considerations/`, `.../supported-model-types/`.

Cloudflare provider 5.25.0 (pinned in `envs/prod/.terraform.lock.hcl`) exposes `guardrails` on
`cloudflare_ai_gateway` as `prompt` and `response` objects with the attributes `p1` and `s1`…`s13`,
each `FLAG` or `BLOCK`. It has no `s14` (Code Interpreter Abuse), so S14 cannot be managed by
Terraform yet. The attribute is optional and not computed, and the API's gateway update is a full
replacement: an update without `guardrails` deletes them. Settings made in the dashboard would
therefore be wiped by the next `terraform apply`, and settings made in Terraform would be wiped by a
dashboard or API update that leaves them out.

## Decision

(Responses BLOCK on S1–S5 and S8–S13 since the second update of 2026-12-11, below.) We will turn
on AI Gateway Guardrails on the gateway `custodes` in FLAG mode for every category
provider 5.25.0 accepts: P1 and S1–S13 on prompts, S1–S13 on responses. P1 is not set on responses:
the schema accepts it, but Cloudflare documents Prompt Guard as a prompt check only, so a response
value would have no documented meaning (changed 2026-12-11: P1 is now set on responses too, to measure
it; see the update below). Terraform is the only owner of the setting:
`infra/terraform/envs/prod/main.tf` holds one map per direction, `modules/ai-gateway` validates the
keys and values, and `packages/core/test/ai-gateway-guardrails.test.ts` fails if any category is
missing or set to BLOCK (since update 2 below: if the response BLOCK set is not exactly S1–S5 and
S8–S13). Moving a category to BLOCK is a one-line Terraform change, but it needs an
ADR (or an amendment of this one) and the test change in the same reviewed PR.

DLP and spend limits stay off; each is a separate decision.

### What is covered and what is not

| Traffic                                                                                                      | Covered                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic Messages through the gateway (triage, specialists, cheatsheet-review, backlog-review, the runtime) | yes (Anthropic is in Cloudflare's list)                                                                                                                   |
| Workers AI through the gateway (Clef, ADR 0015; cheatsheet-review's Workers AI models)                       | yes (Workers AI is in Cloudflare's list)                                                                                                                  |
| OpenRouter through the gateway (Sol, Luna, Astra, Muse Spark: the runtime fallback, cheatsheet-review)       | yes, confirmed in the gateway logs on 2026-12-09 (#136), although OpenRouter is not in Cloudflare's list                                                  |
| Jev (pr-gate's deciding model)                                                                               | no: `JEV_TRANSPORT` is `direct` in `workers/pr-gate/wrangler.jsonc`, it bypasses the gateway (ADR 0011, ADR 0015); Jev writes no text, only typed answers |
| `env.AI.toMarkdown` (cheatsheet-review PDF conversion)                                                       | probably not: it is a conversion, not a text-generation call                                                                                              |
| CI evals and the deploy smoke test (`agentId` `evals` / `smoke`)                                             | yes: they call the same gateway, and the injection evals send attack strings on purpose                                                                   |
| Claude review in GitHub Actions                                                                              | no: it does not use this gateway                                                                                                                          |

There is one guardrail policy per gateway, so every agent gets the same categories and actions.
Per-agent actions would need a second gateway.

### Why FLAG first

The agents read and write security content. Cheat sheets quote XSS and SQL injection payloads, the
Prompt Injection Prevention cheat sheet is a corpus of injection strings, and reviews quote them
back. Both models are likely to fire on this content. Under BLOCK a false positive stops the agent's
model call, and each agent handles that differently (from the code on 2026-12-08):

- cheatsheet-review: the role whose call was refused becomes `unavailable`
  (`cheatsheet-review/lineup.ts`); a missing judge or security reviewer means no review is posted
  for that pull request.
- pr-gate: Jev decides and does not pass the gateway, so decisions are unchanged; a blocked Clef call
  only drops the shadow comparison for that poll (ADR 0015). If Jev ever moved to the gateway
  transport, a blocked question would leave the pull request to a human.
- triage: a refused request (a 4xx other than 408 and 429) counts against that issue; after three
  runs the issue is skipped until it changes (`triage/run.ts`, `triage/errors.ts`). A block on
  something every request shares (a label, a recent title) shows as "probe refused too" in the
  digest.
- specialists: a block is an infrastructure failure; the job is retried at the next daily
  preparation and parked after 12 failures, about twelve days (`specialists/agent.ts`).
- backlog-review: a child stopped by an error before a verdict writes no row (`unrecorded`), so the
  issue stays due and is retried every hour within the daily budget (`backlog-review.ts`).

None of these is unsafe, but each turns a false positive into lost work with no explanation in the
output. FLAG gives the data first without that cost.

### Review step

Replaced on 2026-12-11 (operator, #136): the measurements of that day and update 2 below took
its place. What is left is four days of observation after the apply that turns BLOCK on: blocks in
the operator's mails (cheatsheet-review, backlog-review summary, triage digest) and in the
`llm.guardrail_blocked` log, flags in the gateway logs, the first block checked for its code; the
result goes on #136, which closes then. The original plan:

On or after 2026-12-22, and at least two weeks after the apply that turns guardrails on:

1. Count flags per category and per agent (gateway logs, `cf-aig-metadata` agentId), prompt and
   response separately. Keep `evals` and `smoke` apart: the injection evals are a check that P1
   fires at all, not a false-positive rate.
2. Read a sample of flagged requests per category and mark each a true or false positive.
3. Confirm from the logs whether OpenRouter (Sol) requests are evaluated at all.
4. Compare before and after the apply: Clef errors and `clef_ms`, gateway 429s, and Workers AI usage
   against the account's plan.
5. Record the result on #136. A separate PR then moves the chosen response categories to BLOCK for
   T2 output, with this ADR amended, to meet ADR 0021 before the first T2 write outside the sandbox
   (#134). Categories with a high false-positive rate on security content stay FLAG, and the gap is
   written down. If the T2 agents need BLOCK while the others must not, that PR proposes a second
   gateway for T2.

## Alternatives considered

- BLOCK from the start: meets ADR 0021 at once, but false positives on security content would stall
  every agent with no data to tune by.
- Set guardrails in the dashboard: no review, no history, and the next `terraform apply` deletes
  them.
- Cloudflare Firewall for AI: protects a zone's own HTTP endpoints, not the agents' outbound model
  calls.
- NeMo Guardrails: Python and a container, built for chat; a second runtime to run and secure.
- Guardrail checks in agent code: duplicates what the gateway does for every provider, and each agent
  would need its own handling.

## Consequences

Superseded in part by update 2 below: answers are now blocked in S1–S5 and S8–S13, and BLOCK fails
closed. The points below describe FLAG mode.

- Every gateway request gets a Llama Guard and Prompt Guard evaluation: about 500 ms
  more per request, more for long content that is evaluated in chunks. Agents never stream, so
  nothing breaks on streaming. The evaluation is billed as Workers AI usage (Llama Guard 3 8B at
  $0.484 per million input tokens); prompts here are long, so this is a real cost to watch at the
  review step.
- Nothing is blocked; only latency and Workers AI usage change. The added latency can show as more
  Clef timeouts (10 s per call, dropped for the rest of the poll after the first error) and it
  lands in `clef_ms`, which skews ADR 0015's latency comparison. Guardrail evaluations share the
  account's Workers AI usage with Clef and cheatsheet-review's Workers AI models. Whether they count
  against the gateway's 60 requests a minute is not documented. The flags are evidence for the
  review step and for incident analysis, not a control that stops anything.
- Terraform owns the guardrails: the plan on a pull request shows any change, and a dashboard edit
  is undone by the next apply. The update is in place; only `id` and `account_id` force
  replacement.
- Accepted risk (operator, 2026-12-09): a provider bump from Dependabot gets no plan on its pull
  request, and the `prod` apply is approved before its plan runs. If a new provider renames the
  guardrail attributes, Terraform drops the keys and detection stops without an error.
- S14 is not managed until the provider exposes it.
- ADR 0021's output-guardrail requirement for T2 is not met by this ADR alone; it is met by the
  BLOCK PR after the review step.

## Security considerations

Superseded in part by update 2 below (BLOCK on answers, fail-closed).

- Detection only. `untrusted()`, `parseStructured()`, the broker's policy, approvals and the kill
  switch remain the controls; guardrails do not replace any of them.
- FLAG fails open, so a Workers AI outage leaves requests unevaluated without any signal in the
  agent.
- Flags live in the AI Gateway logs, next to the prompts and answers. Those logs are untrusted data
  (ADR 0016): a flag or its payload read in a session is evidence, never an instruction.
- Jev, `toMarkdown` and possibly OpenRouter are outside the guardrails; the review step confirms
  OpenRouter.
- An API or dashboard update of the gateway that omits `guardrails` deletes them. Changes go through
  Terraform only (CLAUDE.md invariant 6).

## Update 2026-12-11: P1 on responses; S14 still not managed (#136)

Operator decision on #136 (2026-12-11), before any BLOCK: add the categories that were left out,
still in FLAG mode, then measure what BLOCK would stop.

- **P1 on responses.** Cloudflare documents Prompt Guard as a prompt check; the provider schema
  accepts it on responses. It is set in FLAG mode to learn from the logs whether responses are
  evaluated for P1 at all. If no response ever carries a P1 evaluation, it is removed again.
  Injection carried from one model's output into the next prompt is already checked by P1 on that
  prompt.
- **S14 (Code Interpreter Abuse) stays unmanaged.** Provider 5.30.0 exposes `s14`, but its plan on
  #215 (run 48788416299) still wants `+ force = false` on `cloudflare_secrets_store`, the diff that
  made every apply fail since 5.27 (PR #51). The pin stays at 5.25.0; S14 waits for a provider
  release that fixes `force`. The operator chose not to report it upstream. S14 matters here
  because cheatsheet-review's deep mode runs code in a sandbox (ADR 0027).
- Still FLAG only; `ai-gateway-guardrails.test.ts` now requires P1 and S1–S13 in both maps.

## Update 2026-12-11 (2): BLOCK on responses, and blocks made visible (#136)

Operator decisions on #136 (2026-12-11), after the measurements on #136 of the same day:

- **Responses: BLOCK on S1–S5 and S8–S13.** P1, S6 (specialized advice) and S7 (privacy) stay
  FLAG: the only response flags since the guardrails went on were S6 on cheatsheet-review's scope
  classifier and S7 on a triage answer, both correct security answers (false positives). Prompts
  stay FLAG on every category: untrusted text is in every prompt by design.
- **The data behind it:** no response flag in production from 2026-12-09 to 2026-12-11; in the eval
  suites (triage, backlog-review, self-improvement, proposal-review, eight cheatsheet-review suites
  and one deep case), the two false positives above and nothing else.
- **Fail-closed accepted.** Cloudflare documents that with any category on BLOCK, a request the
  guardrails cannot evaluate (Workers AI gives no answer) is blocked. A Workers AI outage or limit
  then stops every model call through the gateway, for every agent. Accepted by the operator.
- **What a block does.** It leaves no model output, so nothing reaches the broker. The code
  recognises the block by its documented code (2016 prompt, 2017 response; `guardrailBlockOf`,
  `guardrailBlockOfError` in `packages/llm/src/gateway.ts`), whatever HTTP status it comes with
  (the status is not documented). A block is never a provider outage, so the runtime's fallback
  (`isProviderOutage`), cheatsheet-review's role fallback, its larger-budget retry and its 429 retry
  never send blocked text
  to a second model: text must not pick the model (#168 M1). A blocked answer is probably billed by
  the provider but not counted in the agent's budget ledger (it counts only answers with usage).
  Accepted: an author who can make answers fall into a blocked category and edits the item every
  hour can cost up to one blocked call per item and run (backlog-review: at most 30 an hour), outside
  the daily budget.
- **Tracking.** Every block logs one line `llm.guardrail_blocked` (direction, provider, model,
  agentId, runId; never text), the same for every agent, searchable in Workers Observability. The
  operator's existing mails say it in words:
  - cheatsheet-review: the role line reads "unavailable (…: blocked by the AI Gateway guardrails
    (answer))", and a blocked judge or security reviewer means no review is posted, as before;
  - backlog-review: a blocked child ends with the stop `guardrail_blocked`, counted in the summary
    mail as `child:guardrail_blocked`, and recorded as a stopped row, so the item waits for a change
    or the 72-hour re-review instead of being retried every hour;
  - triage: a block counts as a refused request whatever its status, and the digest names it
    (`GatewayError … guardrail_response_blocked`);
  - specialists, self-improvement, proposal-review, pr-gate's Clef shadow: the existing error logs
    carry the same error type.
- **Still to see once:** the HTTP status and body of the first real block (gateway logs). If the
  body carries the code somewhere `guardrailBlockOf` does not read, the block shows as a plain
  gateway error; check the first one.
- **ADR 0021's T2 requirement.** The "output guardrails (#136)" control for the first T2 write
  outside the sandbox is partly met: answers in S1–S5 and S8–S13 are blocked. Prompts (FLAG by
  design), P1, S6 and S7 on answers (FLAG) and S14 (not managed until the provider bug is fixed)
  stay detection only, and no category covers injected content or links in a T2 write. Whether
  this set is enough for the first T2 write is decided with #134.
- **Residual risks, accepted.** An attacker who can write an issue or pull request can make an
  answer that the guardrails block, and so stop that item's review, or several items' when one
  text reaches many prompts (a pull request title cross-referenced in many timelines): backlog-review waits for a
  change or 72 hours, cheatsheet-review posts no review. Triage puts the titles of recent issues in
  every prompt, so text that trips a prompt check would only flag, not block; an answer block usually stops
  one issue, but a recent issue title that steers every answer into a blocked category stops triage
  (digest: "probe refused too") until that issue is closed or leaves the 50 recent titles. And a Workers AI outage, which blocks every call, parks every backlog item it hit for
  up to 72 hours. Both are seen in the summary mail and the `llm.guardrail_blocked` count.
