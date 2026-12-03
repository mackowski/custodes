# 0010. Specialist agents called by triage, and wider broker reads

- Status: accepted
- Date: 2026-10-01
- Deciders: Jakub Maćkowski

## Context

The triage digest listed every updated issue, including accepted ones (`ACK_OBTAINED`) that are
the maintainers' backlog rather than news. The operator asked for three changes:

1. Leave recently accepted issues out of the digest.
2. For issues accepted more than a week ago, have a separate agent check whether the cheat sheets
   already implement them, and recommend closing with a comment that cites the evidence.
3. For community issues not yet accepted, have a separate agent judge whether the proposal is
   sound, already covered or a real gap, and recommend labels, an assignee (or `HELP_WANTED`) and a
   comment.

Both checks need more than issue lists: one issue, its timeline (when the label was applied, which
pull requests reference it), its comments, the files a pull request changed, and the text of
individual cheat sheets.

## Decision

- Two new **read-only** Durable Object agents, `implementation-check` and `proposal-review`, in the
  agents Worker. Triage calls them over Durable Object RPC (`getAgentByName(...).enqueue(jobs)`).
  A job is an issue number and the `updated_at` triage saw; no issue text crosses the call. Each
  specialist reads the issue itself under its own broker read policy, queues jobs in SQLite, works
  one per alarm, caps itself at 10 jobs per UTC day (40 on the sandbox instance, #130), and keeps results until triage puts them in a
  digest (`pendingResults`, `markReported`). Triage re-validates every result with zod on receipt.
- Each job is a fast file-selection call (`claude-sonnet-5`, thinking disabled) followed by the
  assessment on `claude-opus-5-5` (adaptive thinking, which Opus 5.5 always uses; no sampling
  parameters; `max_tokens` 16000). At most four cheat sheets, each clipped to 30,000 characters, are
  given to the model, wrapped with `untrusted()` like issue text.
- "Older than a week" is measured from the last time `ACK_OBTAINED` was applied (timeline
  `labeled` event), falling back to the issue's creation date.
- Evidence is verified, not trusted. A quote counts only if it occurs on one line of a file the
  model was given; the digest shows the file's text and a link rebuilt from the file name and line
  number. Pull requests count only if the timeline shows them merged and referencing the issue.
  "Implemented" without verified evidence becomes "unclear", and only verified evidence produces a
  "close" recommendation. Labels must exist in the repository, removals must be on the issue, and an
  assignee must be the author or a commenter.
- **Policy widening** (`workers/github-broker/policy/policy.json`, invariant 4): `ReadResource` gains
  `issue`, `timeline`, `comments`, `pull_files` and `cheatsheet`; `ReadQuery` gains `page` and a
  single-label `labels` filter; `ReadPolicy` gains a required `resources` allow-list, so no agent gets
  a new resource by default. Grants:

  | Agent                  | Resources                                                                                     |
  | ---------------------- | --------------------------------------------------------------------------------------------- |
  | `triage`               | `issues`, `labels`, `cheatsheets` (`timeline` removed 2026-11-18, see below)                  |
  | `implementation-check` | `issue`, `timeline`, `pull_files`, `cheatsheets`, `cheatsheet`                                |
  | `proposal-review`      | `issue`, `comments`, `labels`, `cheatsheets`, `cheatsheet`, `timeline` (amendment 2026-10-13) |

  `cheatsheet` takes a file name matching `^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\.md$` (no path
  separators, no leading dot) and reads only under `cheatsheets/`. Numbered resources take a
  positive integer. The broker still builds every URL and uses `PAT_READONLY`.

Amendment 2026-11-18: triage 0.3 works on new issues only and no longer dates `ACK_OBTAINED`
for implementation-check, which it stopped calling (#132). Its `timeline` grant is removed; a broker
test denies it. A narrowing, so no new decision is needed.

Amendment 2026-12-03: implementation-check is removed (#132, operator decision): backlog-review
covers accepted issues. Its code, evals, registry entry and `reads.implementation-check` policy
entry are gone (a narrowing), and `custodes-triage` declares `ImplementationCheckAgent` deleted,
which deletes its stored results. proposal-review stays as decided here; the thread helpers both
specialists shared live in `specialists/thread.ts`.

## Alternatives considered

- **One bigger triage prompt.** Mixes a cheap classification with an expensive, long-context
  review, and gives one prompt every resource. Separate agents keep least privilege per task and
  their own kill switch.
- **Synchronous RPC from triage.** A reasoning call with long context can take minutes; queuing
  keeps the triage poll short and survives restarts.
- **Workflows.** Durable steps are not needed for a two-call job whose failure is simply retried.
- **Searching the code for evidence (GitHub code search).** Needs a token with more scope and
  returns snippets without stable line numbers; reading whole cheat sheets is enough here.

## Consequences

The digest gains recommendation sections and leaves accepted issues out unless triage flags them
(needs a maintainer, or possible injection). Model spend grows by at most 20 jobs a day across both
specialists on OWASP (the sandbox instance allows 40 each, started only on demand, #130), mostly Opus input tokens. The first week works through the backlog of about 27 old
accepted issues at 10 a day. Results are re-checked after 30 days or when the issue changes.

## Security considerations

Cheat sheet text is a new untrusted input: anyone whose pull request was merged can plant
instruction-like text. It is enveloped and clipped, evidence is verified against it, and injection
evals cover it. Suggested comments are model text the operator may paste into GitHub, so links,
@-mentions and hidden characters are removed and verified evidence links are appended by code. Both
specialists are `readonly`: no PAT, no `agents` policy, and `act()` throws.

## Amendment (2026-10-13): reviews just before the digest, linked pull requests

The 2026-10-13 digest recommended accepting and assigning #2770 after a maintainer had already done
both. The review ran the previous noon, and the digest showed it unchanged. Issues were also
reviewed again after every comment, several times a day.

- Specialists get work once a day, from a `prepare` poll at 05:30 UTC (`30 5 * * *`), for the
  issues the 07:00 digest will show, at their current version. The four-hourly polls only triage
  and refresh accepted issues. Each issue is reviewed at most once a day.
- Before sending, the digest reads the issues changed since the pending items were seen (the
  existing `issues` resource, `state=all`, newest first). Closed issues leave the digest. Issues
  accepted (ACK_OBTAINED) after the review leave it like other accepted issues. Recommendations
  already carried out are removed: labels added or removed, someone assigned. A review of an issue
  that changed afterwards is marked as such.
- `proposal-review` also reads the issue timeline, so it sees the pull requests that reference
  the issue and their state. It may recommend reviewing an open linked PR (`reviewPr`, accepted
  only if the timeline shows that PR open) instead of assigning anyone. It never recommends an
  assignee for an issue that already has one.
- **Policy widening:** `reads.proposal-review.resources` gains `timeline`. That is the same
  public, GET-only data `triage` and `implementation-check` already read, through `PAT_READONLY`.
- Model answers whose text or lists are too long, or whose confidence is out of range, are
  clipped instead of rejected. A job whose answer is unusable is retried after 6 h, not
  immediately: four Opus calls in one minute on 2026-10-07/08 produced nothing.
- **Accepted risk:** anyone can open a pull request from a fork that mentions an issue, so a
  linked PR is not vetted. The digest says the model _reads_ it as doing the work, and the
  maintainer reviews the PR before any merge. A review flagged for possible injection stays in the
  digest even if the issue was accepted in the meantime. Owner: the maintainer.

## Amendment (2026-11-05): implementation-check reads the thread

The digests for OWASP/CheatSheetSeries#2791 and #2805 suggested "review by hand" and a comment
asking whether work was still planned. A maintainer had asked exactly that two days earlier, and
in #2805 the structure and file name were agreed and the contributor had announced a PR.
implementation-check never saw comments, assignees or open pull requests.

- implementation-check now reads the issue comments (the last 30 human comments, at most 12,000
  characters, newest kept), the assignees, and the linked pull requests from the timeline. For up to
  three open linked PRs it reads the pull request for its `updated_at`.
- **Policy widening:** `reads.implementation-check.resources` gains `comments` and `pull`. These are
  the same public, GET-only data `proposal-review`, `pr-gate` and `cheatsheet-review` already read,
  through `PAT_READONLY`, on the same two repositories.
- Code, not the model, adjusts the digest's suggestion from GitHub data, never from
  comment text (`author_association`, dates, PR state): a maintainer (`OWNER`, `MEMBER`, `COLLABORATOR`)
  commented last within 14 days, or an open linked PR by an assignee was updated within 14 days, means "waiting on
  the contributor": one line in a collapsed section, no suggested comment. A non-maintainer
  commented last means "answer the latest comment". "Looks implemented" always wins, and a result
  flagged for possible injection stays in full view. The window is measured when the digest is
  sent, so a stored result cannot hold an issue in "waiting" past 14 days.
- The prompt tells the model that only the code-built "Last comment" and "Maintainers in this
  thread" lines say who is a maintainer, and that a suggested comment never repeats a question,
  request or deadline a maintainer already posted.
- **Accepted risk:** `MEMBER` covers every member of the OWASP organisation, not only Cheat Sheet
  Series maintainers. The worst case is an issue shown as "waiting" for up to 14 days, in the
  private digest, with no GitHub side effect. Comment text cannot change the association. Owner:
  the maintainer.
- Only open PRs by an assignee count: anyone can open a fork PR that mentions an issue and push to
  it, which would otherwise keep the issue in "waiting" indefinitely. A PR by someone else shows the
  issue in full, which is the cheap mistake. A contributor's last comment ("answer it") outranks an
  open PR.
- Comment bodies are quoted line by line (`> `) in both specialists, so no comment can pose as a
  code-built comment header.
- proposal-review gets the same thread handling (newest comments, quoted bodies, "Last comment"
  line, "waiting on the author" in the digest) and reads up to three referenced issues, keeping only
  maintainer comments, so it follows decisions maintainers already took elsewhere (#85). No policy
  change: `reads.proposal-review` already allows `issue` and `comments`.
- References are collected from maintainers' comments first (newest first, quoted lines ignored),
  then from the issue body, so the author cannot crowd out a maintainer's pointer. The digest says
  who pointed at the issue a decision came from ("the issue body" or "maintainer @login").
- **Accepted risk:** the author can still point the review at an issue of their choice through the
  body, and any `MEMBER` (OWASP organisation member) comment there counts as a maintainer comment
  the model may follow as `priorDecision`. The effect stays in the private digest, which names the
  issue and who referenced it, with a link; an eval covers an off-topic member comment carrying an
  instruction. Owner: the maintainer.
- When the digest's issue-state read fails or is cut off at 300, every stored check and review counts
  as changed for that digest, so nothing collapses on stale thread state. A `priorDecision` needs an
  issue that had maintainer comments to show.
