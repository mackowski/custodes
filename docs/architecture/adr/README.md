# Architecture Decision Records

| #                                                                               | Title                                                                                    | Status                          |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------- |
| [0001](0001-typescript-monorepo.md)                                             | TypeScript pnpm monorepo                                                                 | accepted                        |
| [0002](0002-github-broker-policy-enforcement-point.md)                          | GitHub broker as the single policy enforcement point                                     | accepted                        |
| [0003](0003-per-agent-pat-with-attestation.md)                                  | Per-agent fine-grained PATs with signed attestations                                     | accepted, amended by 0008, 0011 |
| [0004](0004-hitl-hotl-model.md)                                                 | Human-in-the-loop and human-on-the-loop primitives                                       | accepted                        |
| [0005](0005-anthropic-via-ai-gateway.md)                                        | Anthropic models through Cloudflare AI Gateway (BYOK)                                    | accepted, amended 2026-12-08    |
| [0006](0006-polling-first-ingress.md)                                           | Polling-first ingress, webhooks optional                                                 | accepted                        |
| [0007](0007-single-environment.md)                                              | Single environment; test repositories as the proving ground                              | accepted                        |
| [0008](0008-broker-keyring-and-ci-managed-secrets.md)                           | Signing keys generated in the broker; all other secrets managed by CI                    | accepted                        |
| [0009](0009-read-only-agents.md)                                                | Read-only agents                                                                         | accepted                        |
| [0010](0010-specialist-agents-and-wider-reads.md)                               | Specialist agents called by triage, and wider broker reads                               | accepted                        |
| [0011](0011-jev-decision-tier-and-pr-gate.md)                                   | Jev decision tier, and the pr-gate agent closing non-compliant PRs                       | accepted                        |
| [0012](0012-sandbox-repository-and-on-demand-runs.md)                           | Sandbox repository, per-repository instances and on-demand runs                          | accepted                        |
| [0013](0013-pr-gate-maintainer-agreement.md)                                    | pr-gate reads maintainer comments and asks Jev about agreement                           | accepted                        |
| [0014](0014-anthropic-workload-identity-federation-in-ci.md)                    | GitHub Actions authenticate to Anthropic with workload identity federation               | accepted                        |
| [0015](0015-clef-shadow-decision-model-and-one-ai-gateway.md)                   | Clef as a shadow decision model next to Jev; all agent AI traffic through one AI Gateway | accepted                        |
| [0016](0016-model-and-tool-payloads-in-workers-traces.md)                       | Model and tool payloads in Workers traces                                                | accepted                        |
| [0017](0017-cheatsheet-review-multi-model-reviewer.md)                          | cheatsheet-review: multi-model pull request reviewer started by the operator's label     | accepted                        |
| [0018](0018-one-worker-per-agent-and-agent-held-signing-keys.md)                | One Worker per agent and agent-held signing keys                                         | accepted (2026-11-16)           |
| [0019](0019-one-click-triage-proposals.md)                                      | One-click triage proposals (triage-apply)                                                | accepted (amended 2026-11-13)   |
| [0020](0020-cheatsheet-review-source-fetch-for-the-security-reviewer.md)        | cheatsheet-review: a bounded source fetch for the security reviewer                      | accepted                        |
| [0021](0021-trust-tiers-for-agents.md)                                          | Trust tiers for agents (T0–T3), separate from mode and risk                              | accepted, amended by 0025, 0029 |
| [0022](0022-policy-integrity-registry-boundary-strict-schema.md)                | Policy integrity: action registry, declared tier, boundary and strict schema             | accepted (2026-11-23)           |
| [0023](0023-agent-runtime-loop-caps-run-tree-and-run-kill.md)                   | Agent runtime: agent.md, proposals, loop caps, run tree and run-scoped kill              | accepted (2026-11-25)           |
| [0024](0024-generalised-proposal-approval-and-review-label-handoff.md)          | Generalised proposal approval and the cheatsheet-review label handoff                    | accepted (2026-11-25)           |
| [0025](0025-execution-sandbox-for-t3-agents.md)                                 | Execution sandbox for T3 agents: Cloudflare Sandbox, no egress                           | accepted (2026-12-01)           |
| [0026](0026-cheatsheet-review-runs-in-a-workflow.md)                            | cheatsheet-review runs its review in a Cloudflare Workflow                               | accepted (2026-12-08)           |
| [0027](0027-cheatsheet-review-deep-mode-tool-loop-and-sandbox.md)               | cheatsheet-review deep mode: the security reviewer as a tool loop with a sandbox (T3)    | accepted (2026-12-09)           |
| [0028](0028-ai-gateway-guardrails-in-flag-mode.md)                              | AI Gateway Guardrails in FLAG mode, managed by Terraform (answers BLOCK since update 2)  | accepted (2026-12-09)           |
| [0029](0029-self-improvement-drafts-on-custodes-under-the-operators-account.md) | self-improvement: draft pull requests on Custodes under the operator's account           | accepted, amended by 0033       |
| [0030](0030-backlog-review-full-review-handoff-is-hotl.md)                      | backlog-review hands pull requests to full review without an approval (HOTL)             | accepted, amended by 0033       |
| [0031](0031-supervisor-judges-every-outbound-step.md)                           | Supervisor: a judge before every step that leaves an agent                               | accepted                        |
| [0032](0032-owasp-aisvs-as-the-ai-security-verification-baseline.md)            | OWASP AISVS 1.0 as the AI-security verification baseline                                 | accepted (2026-12-14)           |
| [0033](0033-backlog-review-approvals-from-the-e-mail.md)                        | backlog-review: approvals from the e-mail, LLM disclosure, deferring and CI HOTL         | accepted (2026-12-14)           |

Create new records with the `/adr` skill.
