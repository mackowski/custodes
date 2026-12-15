# Runbooks

| Runbook                                                | When                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| [kill-switch.md](kill-switch.md)                       | an agent misbehaves right now                                                       |
| [incident.md](incident.md)                             | something was posted or sent that should not have been                              |
| [rollback.md](rollback.md)                             | a merged change made an agent misbehave: revert, redeploy, what stays (AISVS 3.3.2) |
| [rotate-pat.md](rotate-pat.md)                         | creating or rotating an agent's GitHub token or attestation key                     |
| [rotate-cf-token.md](rotate-cf-token.md)               | Cloudflare API tokens used by CI and Terraform                                      |
| [rotate-keys-schedule.md](rotate-keys-schedule.md)     | when each key and credential is rotated, and by whom (AISVS 9.4.3)                  |
| [reset-agent-memory.md](reset-agent-memory.md)         | what an agent remembers, and wiping it (AISVS 8.3.2)                                |
| [onboard-repo.md](onboard-repo.md)                     | letting an agent work on a new repository                                           |
| [triage-apply-rollout.md](triage-apply-rollout.md)     | turning on one-click triage proposals (ADR 0019), sandbox then OWASP                |
| [backlog-review-cutover.md](backlog-review-cutover.md) | backlog-review's HOTL classes (#132): sandbox e2e, then OWASP                       |
| [guardrail-blocks.md](guardrail-blocks.md)             | an AI Gateway guardrail blocked a model answer (ADR 0028)                           |
