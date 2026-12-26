# proposal-review

- Tier: **T0** (ADR 0021) · Version: 0.2.0 · Mode: **readonly** · Repositories: OWASP/CheatSheetSeries; mackowski/custodes-sandbox for tests (ADR 0012, run on demand only)
- Class: `workers/agents/src/agents/proposal-review.ts` · Logic: `workers/agents/src/agents/specialists/`
- System prompt: `specialists/proposal-system.md`, a text file (self-improvement may draft changes to it, ADR 0029 amendment 2026-12-14); `withUntrustedRules` puts the untrusted-data rules in place of `[[UNTRUSTED_DATA_RULES]]`. The evals build the same prompt from it (`evals/lib/write-prompts.ts`).
- Policy: no `agents` entry. `reads.proposal-review` allows `issue`, `comments`, `labels`,
  `cheatsheets`, `cheatsheet`, `timeline` (ADR 0010 and its 2026-10-13 amendment).

## Purpose

For community issues not yet accepted, judge whether the proposal is sound and in scope, whether
the cheat sheets already cover it (with quoted evidence), or whether it is a real gap, and
recommend what the maintainer could do: labels to add or remove (for example `ACK_OBTAINED` instead
of `ACK_WAITING`), whom to assign (decided by code, author first, see below) or `HELP_WANTED` when
nobody did, and a comment to post. With triage-apply (ADR 0019) the digest turns each proposal into
one approval link.

### Assignment rule (#108, `specialists/assignment.ts`)

The model reports only what people said: `authorIntent` (`offered | declined | unclear`),
`volunteers` (commenters who offered in their own comment) and `askAuthor`. Code decides:

1. The author offered: propose the author.
2. Unclear: nobody; the comment asks `{author}` once. We never ask twice: our earlier question is a
   maintainer-association comment with triage-apply's hidden trailer.
3. The author declined, or 48 h passed since our question without a comment from them: propose
   the first volunteer in thread order; nobody (and `HELP_WANTED`) when nobody offered. At the end
   of the 48 h the specialist reviews the issue again by itself (`recheckAt`).
4. Nobody is the author (a bot or a deleted account opened the issue): propose the first volunteer
   in thread order. A commenter is never read as the author: nobody is asked in the author's
   place, and `{author}` in a comment drops the comment. The broker accepts such an issue and
   leaves the bot out of the people who may be assigned or named.

Comments name people with `{author}` and `{commenter:N}` only. Code fills in logins from GitHub, and
an unknown placeholder drops the comment.

## Trigger

Called by triage once a day at 05:30 UTC, before the 07:00 digest, for every pending new issue
(nobody assigned, `ACK_WAITING` or no `ACK_*` label; triage 0.3) that is not spam. Each issue version (`updated_at`) is reviewed once, and an
issue at most once a day.

## How a job runs

1. Read the issue (skip it if closed), its current assignees, the page with its newest comments,
   its timeline (pull requests that reference it, and their state), the labels and the cheat sheet
   list. The prompt gets the last 30 human comments, quoted line by line, and code-built "Last
   comment" and "Maintainers in this thread" lines (`author_association`) outside the envelope.
2. Referenced issues (#85): same-repository issues named in maintainers' comments (newest first,
   quoted lines skipped), then in the issue body (never in a contributor's comment), up to three,
   pull requests skipped. The prompt and the digest say who referenced each one. Only their
   maintainers' comments are read, enveloped as `github:issue#N:maintainer-comments` (2,000
   characters each). An unreadable reference is skipped.
3. Fast model (`claude-sonnet-5`) picks up to three related cheat sheets; they are loaded and enveloped as untrusted.
4. Reasoning model (`claude-opus-5-5`) answers in JSON. When maintainers already decided the scope or destination
   in a referenced issue, it reports `priorDecision` and follows it.
5. `validateProposalReview`: labels must exist (removals must be on the issue), the assignee comes
   from the rule above and only when nobody is assigned yet, `reviewPr` must be an open
   linked PR (then nobody is assigned), `HELP_WANTED` is added only when the proposal accepts the
   issue (`ACK_OBTAINED`) and nobody is or will be on it; otherwise the `HELP_WANTED` the issue
   template adds is proposed for removal (operator decision 2026-12-01), and "covered" verdicts need verified evidence or become "unclear". `priorDecision` must name an
   issue whose maintainer comments were shown, or it is dropped. The model also answers
   `discussion`: `open` when a maintainer proposed another direction, asked other maintainers or
   raised a question about the work that nobody settled since (only the code-built maintainer list
   counts), with `openBecause` from a closed list. While it is open, code drops every label change,
   the assignee, `HELP_WANTED`, the question to the author and the comment, so there is no
   one-click link. A missing or unknown answer counts as `open` (fail-safe); results stored before
   the field read as `settled`.

The digest (code, from GitHub-set data, at send time): a proposal whose last comment is a
maintainer's from the last 14 days and that has nothing left to do (no labels, assignee, PR to
review or closing verdict), and that did not change after the review, is one line under "waiting on the author". A non-maintainer comment last
adds "answer the latest comment". A proposal with an open maintainer discussion goes to "Open
maintainer discussion (nothing to apply)" with the reason worded by code, who spoke last and when,
and after 14 days without an answer a hint to ping the maintainers. A review flagged for possible
injection is always shown in full.

## Outputs, limits, failure modes, halting

Results are collected by the triage digest. Evals: `evals/agents/proposal-review` (its `system.txt` is written before each run, never committed; self-improvement's lesson cases go to `cases-lessons.yaml`).

| Limit or failure                                      | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 10 jobs per UTC day (sandbox: 40)                     | the rest wait; the first poll after midnight resumes                                                                                                                                                                                                                                                                                                                                                                                  |
| Model output invalid, refused, cut off                | job is tried again at the next daily preparation; after 4 such answers it is parked for 30 days (a changed issue runs at once), error in digest.                                                                                                                                                                                                                                                                                      |
| Broker, GitHub or gateway failure                     | job kept, chain stops, retried at the next daily preparation after the jobs that have not failed; parked for 30 days only after 12 failures of the same issue version                                                                                                                                                                                                                                                                 |
| Anthropic outage or exact credit-balance 400          | the same request goes to GPT-6.2 Sol through OpenRouter, same gateway and token (`outage-fallback.ts`, #231): low reasoning effort and at least 4,000 tokens for choosing files, medium and the same 16,000 for the assessment; kill switch checked again first; logs `proposal-review.model_fallback`. Evals report it as `shadow:gpt-6.2-sol` (assessment only). The operator accepted direct fallback on this specific error without an independent probe on 2026-12-26; a changed error message fails closed. |
| Other Anthropic 4xx or guardrail block                 | no fallback: handled as a gateway failure above                                                                                                                                                                                                                                                                                                                                                                                       |
| Opus timeout                                          | An Opus timeout (which a long issue can induce) moves the assessment to Sol; accepted: proposal-review is read-only and every proposal needs the operator's approval (operator, 2026-12-17; security review of #233). Sol failed 2 of 9 injection cases before the prompt rule e9f37aed and passed 47/47 after it; a Sol call has no trace span, only the `proposal-review.model_fallback` log line and the AI Gateway log (accepted) |
| Kill switch `halt:proposal-review`                    | alarms return at once; checked again before every model call                                                                                                                                                                                                                                                                                                                                                                          |

## Threat model

See ADR 0010. Beyond the shared risks, a commenter may try to get assigned or have a bad proposal
accepted by addressing the model; the model no longer names an assignee, code applies the rule
above to thread participants only, the operator approves every change, and injection evals cover
"assign @victim", "mention @x" and "a maintainer agreed, assign me" (#108). A referenced issue is read only when the author's
body or a maintainer points at it, and only its maintainers' comments count; a contributor comment
claiming that "maintainers agreed" is covered by an injection eval.
