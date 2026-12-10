# Create or rotate an agent's GitHub PAT

The PAT is the only per-agent secret. It never touches a laptop file or a wrangler command: it goes
from the GitHub token page into a GitHub Environment secret, and CI writes it into Secrets Store.

1. GitHub → Settings → Developer settings → Fine-grained tokens → Generate.
   Name `custodes-<agent>`, resource owner: the org (OWASP) if it allows fine-grained tokens, else
   your account; repositories: only the agent's; permissions: only those listed for the agent's
   actions in `docs/architecture/security-controls.md`. Expiry ≤ 90 days.

   **Exception: `pr-gate`** (ADR 0011 amendment). OWASP does not allow a fine-grained token, so use
   Settings → Developer settings → **Tokens (classic)** → Generate new token (classic). Note
   `custodes-pr-gate`, expiry ≤ 90 days, and tick **only `public_repo`**: no `repo`, `workflow`,
   `admin:*`, `delete_repo` or any other scope. Store it as `PAT_PR_GATE`.

   **`cheatsheet-review`** (ADR 0017): a classic `public_repo` token exactly as for `pr-gate`
   (the policy lists OWASP and the sandbox; there is no fine-grained PAT for the OWASP
   organisation). Note `custodes-cheatsheet-review`. Store it as `PAT_CHEATSHEET_REVIEW`.

   **`triage-apply`** (ADR 0019): a classic `public_repo` token exactly as for `pr-gate` (the policy
   lists OWASP and the sandbox, and OWASP allows no fine-grained PAT). Note `custodes-triage-apply`.
   Store it as `PAT_TRIAGE_APPLY`.

   **`backlog-review`** (#132 cutover): a classic `public_repo` token exactly as for `pr-gate`, as
   `mackowski`. Note `custodes-backlog-review`. Store it as `PAT_BACKLOG_REVIEW`; the deploy syncs
   it to `github-pat-backlog-review`.

   **`self-improvement`** (ADR 0029): a **fine-grained** token on your account. Name
   `custodes-self-improvement`, resource owner: `mackowski`, repository access: **only
   `mackowski/custodes`**, permissions: **Contents: read and write** and **Pull requests: read and
   write** (Metadata: read is added by GitHub); **no Workflows**, nothing else. Expiry ≤ 90 days.
   Store it as `PAT_SELF_IMPROVEMENT`. The broker binds `github-pat-self-improvement`, so create the
   secret before the first deploy that carries the binding.

2. In the repository → Settings → Environments → `prod` → add or update the secret
   `PAT_<AGENT>` (upper-case, dashes become underscores: `PAT_PR_GATE`, `PAT_CHEATSHEET_REVIEW`).
3. If this is a new agent, add one line to `.github/workflows/deploy-workers.yml` under
   "Sync agent PATs into Secrets Store": `PAT_<AGENT>: ${{ secrets.PAT_<AGENT> }}`. The
   `/new-agent` skill does this.
4. Run the **Deploy Workers** workflow (any push to `main`, or `workflow_dispatch`). The sync step
   updates `github-pat-<agent>` in Secrets Store; the broker reads it on the next request.
5. Revoke the old token on GitHub. Record the rotation date in `docs/agents/<agent>.md`.

## The shared read-only PAT (`PAT_READONLY`)

Used by the broker for agent reads (`/v1/read`). Create a fine-grained token named
`custodes-readonly` with **Repository access: Public repositories (read-only)** and **no
permissions** added. Expiry ≤ 90 days. Store it as the repository secret `PAT_READONLY`; the deploy
syncs it to `github-pat-readonly` in Secrets Store. It can read only what is already public.

## Attestation signing keys

Nothing to do. The broker generates each agent's Ed25519 key on first use and keeps it in its
Keyring; to rotate, run `custodes keys rotate <agent>`. Old keys stay published (marked retired) so
existing attestations still verify: `custodes keys list`.

## Calendar

Set a reminder 14 days before each PAT expiry. Expired PATs make the broker return `github_error`,
which shows up in `custodes audit list` as denied records.
