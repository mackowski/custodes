# Roll back a bad change (AISVS 3.3.2)

How to undo a merged change that made an agent misbehave: a wrong model, a broken prompt, a policy
widening, a bug. Owner of every step: the operator. A Claude Code session may open the revert pull
request; it never deploys, never runs `wrangler rollback`, `wrangler deploy` or
`wrangler d1 execute --remote`, and never applies Terraform (CLAUDE.md invariant 5). CI deploys
after review.

## 1. Stop first: the kill switch

If the change is doing harm now, halt before anything else ([kill-switch.md](kill-switch.md)):

```bash
custodes agents halt <agent> --reason "rollback <PR>"   # or '*' for the whole fleet
```

A halted agent takes no new side effect, so there is no hurry for the steps below. If something
already reached GitHub or e-mail, follow [incident.md](incident.md) as well.

## 2. Revert on main

1. Open the merged pull request on GitHub and press **Revert**. GitHub opens a pull request with
   the inverse commit. `main` takes changes only through pull requests with its required checks
   (no direct or force push), so the revert goes the same route as any change.
2. Review and merge it. If the bad change touched several pull requests, revert them newest first,
   each in its own revert pull request, or in one.

## 3. CI redeploys

**Deploy Workers** (`.github/workflows/deploy-workers.yml`) runs on every push to `main` that
touches `workers/**`, `packages/**`, `scripts/**`, `pnpm-lock.yaml` or the workflow itself, and
waits for the `prod` environment's required reviewer. Approve the run. In order it:

1. runs `pnpm types && pnpm typecheck && pnpm test`;
2. runs the **model smoke test** (`workers/agents/scripts/model-smoke.ts`): the real agent requests
   through AI Gateway. It fails the deploy when a model rejects a request, a key is bad or an
   answer no longer parses; provider unavailability only warns. A rollback that restores a model
   id is checked here before any Worker is deployed;
3. deploys the broker (with `policy/policy.json`), applies D1 migrations, deploys every agent
   Worker and the gateway, and ends with the `/healthz` smoke test.

If the revert touches none of those paths (for example a docs-only change), nothing is deployed and
nothing needs to be. To redeploy `main` without a new commit, start **Deploy Workers** by hand
(`workflow_dispatch`); it still waits for the `prod` approval.

A Terraform change (`infra/terraform/**`: AI Gateway, guardrails, Access, KV, D1, Queues) is
reverted the same way, and **Infra (Terraform)** (`.github/workflows/deploy-infra.yml`) plans it on
the revert pull request and applies it on `main` after the `prod` approval.

## 4. Check and resume

1. Read the Deploy Workers run: the model smoke and `/healthz` steps are green.
2. Run the agent once on the sandbox instance (`custodes-sandbox`) if its code changed.
3. `custodes agents resume <agent>` ([kill-switch.md](kill-switch.md)).

## What a revert restores

Everything that lives in git and is deployed by CI:

| What                   | Where                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| Model ids              | `packages/llm/src/models.ts`, the agents' request builders, the `model` in each `agent.md`, pr-gate's `vars` |
| Prompts and rules      | `workers/agents/src/agents/**` (prompt files and `agent.md`), `packages/llm/src/prompt-rules.ts`             |
| Broker policy          | `workers/github-broker/policy/policy.json` (deployed with the broker)                                        |
| Worker code and config | `workers/**`, `packages/**`, each Worker's `wrangler.jsonc`                                                  |

`docs/security/ai-bom.json` is generated from the code (`pnpm ai-bom`; the test fails while it is
stale), so a pull request that changes a model shows it as a BOM diff, and the revert shows the
inverse. **Release** (`.github/workflows/release.yml`) signs the AI BOM and the SBOM on every push
to `main` (AISVS 6.2.2): `gh attestation verify docs/security/ai-bom.json --repo mackowski/custodes`.

## What a revert does not restore

- **Durable Object state** (each agent's SQLite: decisions, assessments, run store, cooldowns,
  daily counters). It is not versioned: rows written by the bad build stay after the revert. If
  they are wrong or poisoned, reset them as in [reset-agent-memory.md](reset-agent-memory.md).
- **D1 data and schema.** D1 migrations (`workers/github-broker/migrations`,
  `workers/backlog-review/migrations`) are forward-only: `wrangler d1 migrations apply` runs the
  files not yet applied, in order, and reverting the pull request that added one does not undo it
  (the file disappears, the schema change stays). To undo a migration, add a **new** migration with
  the next number that reverses it (for example `ALTER TABLE ... DROP COLUMN ...` for an added
  column, `DROP TABLE` for an added table), in a reviewed pull request; Deploy Workers applies it.
  Code from before the change must still work with the schema while the reversing migration is
  pending, so revert the code and add the reversing migration in the same pull request. Deleted
  rows come back only from Time Travel, an operator decision outside this runbook.
- **What the agent already did**: comments, labels, closes and e-mails. Undo them by hand
  ([incident.md](incident.md), step 3); the audit log (`custodes audit list --agent <agent>`)
  lists them.
- **Secrets and keys.** Rotate anything that may have leaked ([rotate-pat.md](rotate-pat.md)).

## Not this way

Do not roll a Worker back to an older version in the Cloudflare dashboard as a shortcut: the
next push to `main` deploys over it, D1 and Durable Object state stay as they are, and versions from
before #106 must never run again ([kill-switch.md](kill-switch.md)). The revert pull request is the
rollback.
