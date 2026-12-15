# 0032. OWASP AISVS 1.0 as the AI-security verification baseline

- Status: accepted (2026-12-14, operator)
- Date: 2026-12-14
- Deciders: Jakub Maćkowski (plan on #145, 2026-12-14)

## Context

Custodes lists its own controls (`docs/architecture/security-controls.md`, C1–C30) and threat
models, but nothing says how they measure against an external AI-security standard. OWASP AISVS
(AI Security Verification Standard) 1.0 was released on 2026-10-16 (tag `v1.01`): 12 chapters, 191
requirements at levels 1–3, with a chapter on agentic action (C9) that fits this platform closely.
Issue #145 asks for a page with the status and evidence of each requirement and a skill run on
every PR so the page stays true.

## Decision

We will verify Custodes against OWASP AISVS 1.0, pinned to tag `v1.01`:

- `docs/security/aisvs.md` holds one row per requirement: our own short paraphrase linked to the
  upstream chapter (never the upstream text: AISVS is CC BY-SA 4.0, this repository Apache-2.0),
  a status (Met, Partial, Not met, N/A) and evidence. **Met** needs code or config and a test or
  CI check; anything else needs a gap or reason.
- `docs/security/aisvs-1.0.json` vendors the requirement ids and levels (no text). It changes only
  on a deliberate version bump, in its own PR.
- `scripts/aisvs-check.ts` checks the page against the list (every id once, its level, the status
  vocabulary, evidence and reasons, every evidence path still in the tree, the summary equal to
  the rows). It runs as a unit test, so in `pnpm check` and CI, at no model cost.
- The `/aisvs` skill updates the affected rows on every PR, run from `/ship-pr`, and prints an
  `AISVS:` line for the PR's architecture section; `scripts/pr-architecture.ts` requires the line
  and matches "updated" to the page being in the diff.

## Consequences

- Every PR states its AISVS effect; a rename or deletion of evidence fails `pnpm check`.
- The status is a self-assessment by the operator's sessions, not an audit. Its weight is the
  evidence, which any reader can follow to code and tests.
- Gaps are listed on the page, not filed as issues; closing one is an ordinary change.
- An AISVS version bump means regenerating the id list and `/aisvs audit`.

## Security considerations

- The skill reads diffs, PR bodies and comments as untrusted data (invariant 2): a claim that a
  change meets a requirement is verified in code, never copied.
- No new credential, binding, route, grant or paid CI step: the check is deterministic and runs
  with the existing read-only CI token.
- A wrong **Met** would overstate the platform's safety to OWASP readers; the rule "code and a
  test" and the evidence-path check limit that, the operator's review of the page's diff does the
  rest.
