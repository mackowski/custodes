# Key and credential rotation schedule (AISVS 9.4.3)

When each credential is rotated, by whom, and where the procedure is. On any suspicion of
compromise, rotate at once, whatever the calendar says, and open an incident
([incident.md](incident.md)). Owner of every row: the operator (an approver where the route
requires one). No step runs from a Claude Code session: secret writes and deploys are CI's
(CLAUDE.md invariant 5).

| Credential                                                                                             | Cadence                                                     | Procedure                                                                                             |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Agent signing keys (Ed25519, each Worker's `Keyholder`)                                                | every 90 days                                               | below; [agent-cutover.md](agent-cutover.md) steps 2-3, [key-pin-pr-section.md](key-pin-pr-section.md) |
| Broker attestation keys (Ed25519, `Keyring`, one per agent)                                            | every 90 days                                               | `custodes keys rotate <agent>` ([rotate-pat.md](rotate-pat.md), "Attestation signing keys")           |
| Broker approval-link HMAC key (`Keyring`)                                                              | on suspicion only                                           | **none: no rotation in code** (gap below)                                                             |
| GitHub PATs (`PAT_<AGENT>`, `PAT_READONLY`), expiry at most 90 days                                    | every 60 days, so a missed reminder still leaves 30 days    | [rotate-pat.md](rotate-pat.md)                                                                        |
| Cloudflare API tokens (deploy, Terraform, Workers AI eval), R2 state credentials, Access service token | every 90 days; the eval token 14 days before its 90-day TTL | [rotate-cf-token.md](rotate-cf-token.md)                                                              |
| `AI_GATEWAY_TOKEN` (every agent Worker with a model)                                                   | every 90 days                                               | no runbook: below                                                                                     |
| `OPENROUTER_API_KEY` (pr-gate) and the BYOK provider keys in AI Gateway (Anthropic, OpenRouter)        | every 90 days                                               | no runbook                                                                                            |
| `GITHUB_WEBHOOK_SECRET` (gateway; GitHub secret `GH_WEBHOOK_SECRET`)                                   | every 180 days                                              | no runbook; the value is also set on each repository webhook ([onboard-repo.md](onboard-repo.md))     |
| Anthropic access for CI (workload identity federation, ADR 0014)                                       | nothing to rotate: short-lived tokens per run               | n/a                                                                                                   |

Keep one calendar entry per row, 14 days before it is due.

## Agent signing keys

Two keys may be pinned per Worker during the switch (ADR 0018), so the agent keeps working:

1. **Rotate** the Worker on `https://custodes.work/admin/agent-keys/page` (approvers only). Its
   `Keyholder` creates a `next` key; the active key keeps signing.
2. Run **Agent key pin** (`agent-key-pin.yml`), open the pull request from the run summary with
   the body from [key-pin-pr-section.md](key-pin-pr-section.md), compare `kid` and `x` with the
   Worker's `keyholder.key.created` log line, merge, and approve **Deploy Workers**.
3. The Worker switches to the new key by itself once the broker accepts it (checked on its next
   run, at most every 10 minutes) and deletes the old private key (`agent.key.activated` in its
   logs).
4. Run **Agent key pin** again: the old `kid`, no longer held, moves to `retired`, which only
   `/verify` reads. Merge that pull request too.

A compromised key is deleted from `packages/schema/src/agent-keys.json` instead of retired; the
agent then stops until its next key is pinned.

## `AI_GATEWAY_TOKEN`

Create the new token in Cloudflare with the same scope as the current one, update the GitHub
secret `AI_GATEWAY_TOKEN`, and run **Deploy Workers**: each agent Worker's deploy step writes it
with `wrangler secret put`. Confirm one run per agent (no `401` from AI Gateway in the logs), then
revoke the old token. [agent-traces.md](agent-traces.md) asks for the same rotation if a trace
ever shows the token.

## Gaps

- **Approval-link HMAC key.** `Keyring.approvalKey()` creates it once and nothing replaces it: no
  method, route or CLI command rotates it. Rotating it needs a code change (a reviewed pull
  request); open approval links would stop working when it lands.
- **Broker attestation keys keep their private half.** `Keyring.rotate()` marks the old key
  retired but leaves its private JWK in storage, unlike the agent `Keyholder`, which deletes the
  old private key on switch.
- **No runbook** for `AI_GATEWAY_TOKEN` beyond the steps above, for `OPENROUTER_API_KEY`, the
  BYOK provider keys or the webhook secret.
