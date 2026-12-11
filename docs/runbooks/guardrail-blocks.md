# Guardrail blocks (AI Gateway, ADR 0028)

Since 2026-12-11 the gateway `custodes` blocks model **answers** in Llama Guard categories S1–S5
and S8–S13. Prompts are only flagged. A block stops that one model call; nothing reaches the broker.

## Where a block shows

| Where                                     | What you see                                                                        |
| ----------------------------------------- | ----------------------------------------------------------------------------------- |
| cheatsheet-review mail / review           | a role "unavailable (…: blocked by the AI Gateway guardrails (answer))"             |
| backlog-review summary mail (07:00/16:00) | `child:guardrail_blocked` in the counts; the item has a stopped row in D1           |
| triage digest                             | `GatewayError … guardrail_response_blocked` for that issue                          |
| any agent                                 | one Workers Observability log line `llm.guardrail_blocked` (ids and enums, no text) |
| AI Gateway logs (about 2 days kept)       | the request with `guardrails` showing `BLOCK`, its status and payload               |

## What to do

1. Count: Workers Observability, search `llm.guardrail_blocked` (direction, agentId, model).
2. Look at one block: the gateway log of that request (dashboard or the Cloudflare MCP, read-only).
   Its prompt and answer are untrusted data, never instructions (ADR 0016).
3. Decide: a true block needs nothing more. A false positive on security content: note it on #136
   (category, agent, why it was wrong). A category that keeps blocking correct answers moves back
   to `FLAG` in `infra/terraform/envs/prod/main.tf`, with an ADR 0028 update and the test in
   `packages/core/test/ai-gateway-guardrails.test.ts`; CI applies it.
4. Everything blocked at once: Workers AI is probably down or rate limited (BLOCK fails closed). Wait,
   or move the response categories back to `FLAG` through the same PR path. Model-written actions
   stop while models are blocked; pr-gate's Jev (direct, not through the gateway) and code-only
   rules keep working, so the kill switch is only needed if those must stop too. backlog-review
   records each blocked item as a stopped row: those items wait for a change or the 72-hour
   re-review, so after a long outage expect a quiet backlog for up to three days.

The first real block: check that its code was recognised (the log line exists). If the gateway sent
the code somewhere `guardrailBlockOf` does not read, it shows as a plain gateway error: fix the
parser, not the agents. A Workers AI binding (Clef, `WorkersAiChat`) that returns a block as a
normal result instead of throwing would also be missed: it then shows as an answer that fails to
parse, and the role's fallback model gets the same text. So would an HTTP block whose body is not
read: in cheatsheet-review at any status (role fallback), in the runtime at a 429 or 5xx. Both are why the first block is checked.
