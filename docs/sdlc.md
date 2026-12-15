# AI-native SDLC

Custodes is developed with Claude Code as the primary author and humans as reviewers and
approvers. The repository encodes how that works so every session behaves the same way.

## Building blocks

| Mechanism         | Where                                      | Purpose                                                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAUDE.md`       | repo root                                  | short always-on map and invariants                                                                                                                                                                                                                       |
| Skills            | `.claude/skills/*`                         | repeatable procedures: `/grill-plan`, `/new-agent`, `/new-tool`, `/threat-model`, `/agent-security-review`, `/lean-review`, `/adr`, `/eval`, `/aisvs`, `/ship-pr`, `/preview`, `/release`; background knowledge: `custodes-conventions`, `cf-agents-sdk` |
| Subagents         | `.claude/agents/*`                         | `security-reviewer` (Read, Grep and Glob only, no shell and no write tool; high effort), `lean-reviewer` (Read, Grep and Glob only, no shell; runs `/lean-review`), `cloudflare-researcher` (docs lookups), `test-writer`                                |
| Hooks             | `.claude/settings.json`, `.claude/hooks/*` | deny deploys/secret access from sessions, mark Cloudflare MCP results as untrusted, format on edit, typecheck on stop                                                                                                                                    |
| Permissions       | `.claude/settings.json`                    | allow the routine, deny the dangerous                                                                                                                                                                                                                    |
| Agent memory      | `.claude/agent-memory/*`                   | committed learnings for subagents; `security-reviewer` reads its folder and lists new notes in its report, the session writes them (fixed patterns only: the repository is public, an open finding never goes there)                                     |
| Cloudflare plugin | `.claude/settings.json` → `enabledPlugins` | official `cloudflare` skills (Agents SDK, Wrangler, Access, Email, Durable Objects) and the Cloudflare MCP server, installed per https://developers.cloudflare.com/agent-setup/                                                                          |
| GitHub Actions    | `.github/workflows/*`                      | CI, security scans, evals, Claude review, reviewer-gated deploys                                                                                                                                                                                         |

## The loop for a change

1. **Issue** describes the outcome. For agents, use the "Agent proposal" template.
2. **Plan** in Claude Code plan mode, and keep the plan in the issue or the PR description.
3. **Grill** the plan with `/grill-plan` before writing code. It asks every open decision in
   rounds, each with a recommended answer, using the Custodes question bank (authority, untrusted
   input, failure, cost, evals, rollout). It ends with a "Design decisions" section next to the
   plan, and with `/adr` or `/threat-model` follow-ups where needed. Required for a new agent, a
   new broker action, a policy widening, a prompt or output schema change, a model choice, and
   architectural decisions; skip it for changes with no design decisions.
4. **Build** with the matching skill (`/new-agent`, `/new-tool`) so nothing is forgotten; the
   skill ends by listing every file touched.
5. **Verify locally**: hooks typecheck on stop (after changing `untrusted-mcp.mjs`, call `mcp__plugin_cloudflare_cloudflare__whoami` once and check the result arrives in an `<untrusted source="cloudflare-mcp">` envelope with the notice); run `pnpm check`; `/eval <agent> --run` when a
   prompt or schema changed.
6. **Review**: `/agent-security-review` (delegates to `security-reviewer`) and, when the change
   touches code, `/lean-review` (correctness, load, missing tests and what to delete; it runs in the
   read-only `lean-reviewer` subagent, reports and never edits). Fix, then open the PR with the template's security-impact section filled in.
   `/lean-review` reviews the operator's own checked-out branch (never check out someone else's PR to review it: its hooks would run) and runs only locally (a session may start it by itself; its report is advice, and its "Fix" lines are applied only after the operator picks them): there is no CI step for it. `/lean-review repo` audits the
   whole repository on request.
7. **Ship**: `/ship-pr` updates every doc the change touches (`docs/architecture/data-flow.md` first)
   and writes the PR's "Architecture and data flow" section: Mermaid diagrams of the touched part
   before and after, changes marked, security facts on the diagram, a security table and the docs
   list, and the `AISVS:` line from `/aisvs`, which keeps `docs/security/aisvs.md` (status and
   evidence of every OWASP AISVS requirement, ADR 0032) true. The operator reviews the architecture from it, without reading every line; it supplements,
   never replaces, review of the diff on the security paths CODEOWNERS lists.
   `pr-architecture.yml` fails a PR without it (Dependabot and self-improvement drafts on
   `custodes/self-improvement/*`, which `agent-pr-guard` bounds, exempt; key-pin PRs paste
   `docs/runbooks/key-pin-pr-section.md`).
8. **CI**: lint, typecheck and tests (one `check` job, which also compares each Worker's bundled packages with `docs/security/worker-bundles.json`; update it with `pnpm bundle:manifest`), the PR architecture section (`pr-architecture`), CodeQL, gitleaks, Semgrep, dependency
   review, Terraform scan, the agent pull request guard (`agent-pr-guard`), evals, and Claude code review and security review as PR comments. The
   `main` ruleset requires `check`, `codeql`, `gitleaks`, `dependency-review`, `semgrep`,
   `terraform-scan` and `agent-pr-guard` (added 2026-12-10, after #205). `agent-pr-guard` (`agent-pr-guard.yml`, #133, ADR 0029) runs on every pull request, drafts included, from the base branch's checkout (the head is only read with `git cat-file`): on a `custodes/self-improvement/*` branch it refuses any path a self-improvement draft may not write, deletions, renames, non-plain files, files over the draft caps, edits to existing cases in `cases-lessons.yaml` and changes to existing lesson fixtures; on every pull request it checks each `cases-lessons.yaml` with the fixed interpreter (`evals/lib/cases-lessons.ts`). Evals (`promptfoo`) and Claude review (`review`) are advisory. Evals run once per PR (opened as a non-draft, or marked ready), never on a draft and never on later pushes, and only the suites the change can affect, each on its production provider only (`evals/select-suites.ts`: a suite runs when its own `evals/agents/<suite>/`, its `evals/fixtures/<suite>/lessons/` or a path in `SUITE_PATHS` changes, every suite when a `SHARED_PATHS` file that changes model requests or the verdict changes; `PR_PROVIDERS` names each suite's non-`shadow:` providers, and a unit test keeps it equal to the configs). The workflow and the selector themselves select nothing: `pnpm check` (`eval-suites.test.ts`) and actionlint catch a broken selection. A promptfoo or Node version bump in `evals.yml` therefore runs no suite: run `-f suites=all` by hand before merging it. Run the rest by hand with `gh workflow run evals.yml --ref <branch> -f suites="<suites>"` (every provider, `shadow:` fallbacks included; add `-f providers="<regex>"`, for example `sol-runtime` or `shadow:clef`, to run only some: a result file left with no non-shadow provider fails). The free scans (CodeQL, gitleaks, Semgrep, dependency review, Terraform scan) run on every push, drafts included; `pnpm scan` runs Semgrep, gitleaks and actionlint locally in under a minute. Run evals
   yourself before merging a prompt or schema change. Limits of Claude review:
   - It runs only for same-repo, non-draft, non-dependabot PRs, once: when the PR is opened as a
     non-draft or marked ready. Pushes do not re-run it; to run it again, convert to draft and mark
     ready. The security review is skipped when every changed file is documentation, and runs at
     medium effort: the deep pass (xhigh) happens locally before ready. Each review is capped with
     `--max-budget-usd` (2 and 1.5 USD), and the job summary shows what each one cost.
   - It skips itself on a PR that changes `.github/workflows/claude-review.yml`, and the check
     still reports success (seen on #17): `claude-code-action` only runs a workflow identical to
     the one on `main`. That protects the action's own invocation, not Anthropic access. The job
     gets a short-lived Anthropic token through workload identity federation (ADR 0014), and a
     `pull_request` run uses the PR's workflow file, so anyone who can push a same-repo branch can
     mint one. That is accepted because only collaborators with write access can push a branch,
     and it is why the job never runs for forks.
   - The skill, subagent, agent memory, `.claude/settings.json` (including its hooks, which run as
     shell inside the review process) and `CLAUDE.md` all come from the PR branch. The review
     therefore runs with collaborator trust and a PR can steer its verdict. That is why it is
     advisory and must never become a required check.
   - Code review is expected to comment once per PR. The workflow posts the security review's report as one
     comment starting `Custodes agent security review:`, with its verdict.
   - A green `review` check without such a comment means it did not run. The "Review diagnostics"
     step shows which tools ran, which were denied and the outcome. The transcript itself is
     hidden on purpose.
9. **Human review** by a CODEOWNER. AI-written code is reviewed like any other code.
10. **Merge to `main`** deploys to the single production environment after the protected
    environment's reviewer approves the run. New agents start against a test repository you own;
    widening their policy to a real repository is its own reviewed PR (ADR 0007).
11. **Operate** with the `custodes` CLI; incidents follow the runbooks and feed the eval corpus.

## Rules that keep this safe

- Sessions cannot deploy, write secrets, apply Terraform, or force-push; CI does, after review.
- Anything that widens what an agent may do is a policy diff, reviewed by a human, with an ADR or
  issue linked.
- Prompts and schemas change only with evals; injection cases are never deleted, only added.
- If a skill or hook gets in the way, change the skill in a PR; do not work around it.
