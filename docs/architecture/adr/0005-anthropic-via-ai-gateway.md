# 0005. Anthropic models through Cloudflare AI Gateway (BYOK)

- Status: accepted
- Date: 2026-09-25
- Deciders: Jakub Maćkowski

## Context

Agents need strong reasoning models with central logging, cost control and content safety, and
the Anthropic API key must not live in agent code.

## Decision

We will call Anthropic's Messages API only through an authenticated Cloudflare AI Gateway with the
provider key stored in the gateway (BYOK). Workers send the gateway token and per-request metadata
(agent id, run id). The gateway's rate limit is set in Terraform. Model ids live in
`packages/llm/src/models.ts`.

Amendment 2026-12-08: this ADR used to say guardrails, DLP and spend limits were configured on the
gateway. None of them was (inventory on #136). Guardrails are turned on in FLAG mode by ADR 0028;
DLP and spend limits are not configured.

## Alternatives considered

- Direct Anthropic calls: simpler, but the key would be a Worker secret and there is no central log.
- Workers AI models: cheaper for classification; may be added behind the same `llm` package later.

## Consequences

One place to see every prompt and response, to cap the request rate, and to rotate the provider key.

## Security considerations

Gateway logs contain prompts, which contain untrusted third-party content; log retention is bounded
and access to the gateway dashboard is limited to operators.
