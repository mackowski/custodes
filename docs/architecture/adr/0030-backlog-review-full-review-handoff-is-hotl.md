# 0030. backlog-review hands pull requests to full review without an approval (HOTL)

- Status: accepted, amended by 0033
- Date: 2026-12-11
- Deciders: Jakub Maćkowski (decisions on #132, 2026-12-11)

## Context

backlog-review (#132) proposes a full review for a community pull request that no maintainer has
reviewed (`needs_full_review`): it adds the trigger label `custodes_cheatsheet_review`, which starts
a cheatsheet-review run (ADR 0024). Until now the add was in `requiresApproval` and went only to the
D1 digest, where the operator ran it by hand with `/backlog-digest`.

The digest review of 2026-12-11 covered 68 verdicts since 2026-12-02. Of 31 `needs_full_review`
pull requests, 29 were merged before anyone acted on the digest. In every case the verdict came
before the first maintainer review, so the proposals were right; they came too late to matter. The
goal for backlog-review is to act on its own, with the human on the loop, and to retire
`/backlog-digest`.

## Decision

We will add a third HOTL class to backlog-review, `full_review_label`. It is the single
`issue.label.add` of `custodes_cheatsheet_review` in a `needs_full_review` verdict, on an open pull
request that does not carry the label. It runs through the broker without an approval.

- `issue.label.add` leaves backlog-review's `requiresApproval`. The broker's `hotl.ts` lets a
  direct add through only for that label alone, on an open pull request (the snapshot has a head)
  that does not carry it, and once per pull request in 7 days by its own audit. Any other label add
  by this agent without an approval is refused.
- The existing limits still apply: the trigger-label cap of 3 adds a rolling day per repository
  (`TRIGGER_LABEL_DAILY_CAP`), the once-per-head evidence check (`brokerEvidence`), the snapshot
  match, the kill switch, the fallback gate, `needsHuman` (which raises the action to the digest)
  and the shared HOTL caps (10 per tree, 5 direct writes a rolling day per repository).
- At most one add per run, and none while an open pull request carries the label and changed in
  the last hour (a review is running): cheatsheet-review runs one deep pass per repository at a
  time (ADR 0027, decision 1), so every review the agent starts gets it (operator decision on
  #212, option D). A held add goes to the digest with no cooldown.
- An add over a cap is not retried by special code: the pull request comes back in the usual
  72-hour re-review (operator decision P2).
- The summary e-mail lists the add as "full review requested" with the model's `reason`. The
  `reason` rule now asks for one or two sentences written for the operator: short context, then why
  this move now (operator decision P1, option c).

Comments on pull requests stay in the digest (decision of 2026-12-10, #207), and so does
`pr.ci.approve` (until the E4 hardening).

## Consequences

- Up to 3 cheatsheet-review runs a day per repository start without the operator. A run whose
  change `scope.ts` classifies as content or code has the security reviewers and so the deep pass
  (ADR 0027: model-written scripts in the sandbox, `fetch_url` to public hosts the PR text can
  name); a link-only change or a small edit has no security reviewer and no deep pass, and a
  review that starts while another one of the same repository is in its deep pass skips it.
  cheatsheet-review has per-run budgets only, no daily one (about 0.5-1.5 USD a full review plus up
  to 2 USD for the deep pass; its threat model D7, D9). The OWASP review each run writes
  still waits for the operator's approval (ADR 0024), so nothing reaches OWASP unreviewed. On
  `mackowski/custodes-sandbox` the review posts without approval, as before.
- The 3 a day can be used up on purpose with cheap pull requests, so real ones wait for the 72-hour
  re-review. That costs availability only. Both risks accepted by the operator on #212 (2026-12-11).
- With about 30 new pull requests a week and 3 adds a day, some pull requests still reach a
  maintainer before the full review. The 72-hour retry keeps the code simple.
- A pull request whose verdict has `needsHuman` (for example CI held for files other than cheat
  sheets) keeps the add in the digest.

## Security considerations

- The class is chosen by code from typed fields (state, action type, label, target kind and the
  broker's snapshot). The model chooses the state enum, so an injected pull request can ask for its
  own full review. The result is at most a paid cheatsheet-review run with its deep pass, bounded
  by 3 a day per repository and one per pull request per 7 days, and on OWASP a review the
  operator approves before it is posted.
- The once-per-head check orders the timeline by GitHub's `committed` events, which use the
  client-set commit date (a shortcut noted in `brokerEvidence`). A contributor can make a head look
  new. The broker's 7-day cooldown per pull request bounds this, independently of the agent.
- The broker repeats the write limits (label, open pull request, not yet labelled, 7 days, caps),
  so a bug in the agent's class check cannot widen the write. It does not repeat what
  `needs_full_review` means (no standing maintainer review), the once-per-head check, the 6-hour
  settle time or `needsHuman`: a steered agent can still ask for a review on any open unlabelled
  pull request, once per 7 days and 3 a day, which costs money only. Threat
  model row D3 is updated.

## Amendment (2026-12-14): CI and HELP_WANTED as HOTL, approvals from the e-mail (ADR 0033)

Operator decisions on #214:

- **`pr.ci.approve` is HOTL** for a pull request whose every changed file (rename-from paths
  included) matches `*.md`, at any path. It leaves `requiresApproval`; the broker's
  `ciApproveProblem` widens from cheat sheets and `Index.md` to `*.md` and keeps the open state,
  the head re-read, the default-branch base and the 100-file limit; a broker class caps direct CI
  approvals at 10 a rolling day per repository, outside the 5 shared HOTL writes. This ends "stays
  in the digest until the E4 hardening" above: the E4 residual (Markdown read by tools in a
  workflow, symlinks; fork runs have no secrets) is accepted in ADR 0033. CI runs before the
  full-review label; the label is deferred to the next run.
- **Adding `HELP_WANTED` is HOTL** on an open issue with no assignee and no open linked pull
  request, at most once per item in 90 days, never after a maintainer removed it.
- **The digest is gone.** Every action that is not HOTL goes to a one-click bundle approval in the
  summary e-mail; a held add (review running, over a cap) is deferred and retried instead of going
  to the digest. `needsHuman` raises the action to an approval, not to the digest.
