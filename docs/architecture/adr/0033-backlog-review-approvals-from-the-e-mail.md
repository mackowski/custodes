# 0033. backlog-review: approvals from the e-mail, LLM disclosure, deferring and CI HOTL

- Status: accepted
- Date: 2026-12-14
- Deciders: Jakub Maćkowski (decisions on #214, 2026-12-14; #211)

## Context

backlog-review (#132) acts on its own for a few narrow HOTL classes (ADR 0021, ADR 0030). Every
other action it proposes goes to its D1 digest, where the operator runs it by hand with
`/backlog-digest` from a Claude Code session. The cutover decision of 2026-12-03
(https://github.com/mackowski/custodes/issues/132#issuecomment-7383325037) kept it that way on
purpose: "never an approval link".

Two weeks of the digest showed the cost. Proposals were right but late (ADR 0030: 29 of 31
full-review proposals were merged before anyone acted on them); the session that runs the digest
reads untrusted model output as part of a prompt (threat model E1/TB8); and the operator's
feedback on wrong verdicts lives in hand-written JSONL that nothing reads automatically. The goal
for backlog-review is to act with the human on the loop and to retire `/backlog-digest` (#214).

## Decision

We will retire `/backlog-digest` and give backlog-review the approval path the other agents
already use, plus the moves below. Each is an operator decision of 2026-12-14 on #214.

1. **Approvals from the e-mail (reverses 2026-12-03).** backlog-review asks the broker for one
   bundle approval per verdict (ADR 0019, ADR 0024). The link goes into its summary e-mail (07:00
   and 16:00); the operator approves on the Access-protected approval page, which shows every
   step and the full text. Policy: `bundleOnly: true`, `approvalTtlHours: 72` (the links in a Friday
   07:00 e-mail were asked since Thursday 16:00, so they expire between Sunday 16:00 and Monday
   07:00; the 72-hour re-review asks again), `rateLimitPerHour: 20` (the broker's
   `decideApproval` counts every action of a bundle against it; boundary 30).
2. **An approval may cover an action the agent narrowed out of HOTL.** The policy lists
   `issue.comment` as HOTL, but most comments fail the agent's class check (`hotl.ts`). Such an
   action goes into a bundle. The broker accepts an action in a bundle when the policy allows it,
   needed approval or not; policy, thread people, comment rules and caps still apply. Once the
   broker has verified the approval in the same call, it skips `hotlProblem` for that action: the
   operator read it. A direct write without an approval still meets every class limit, and
   `hotlProblem` refuses any action type it does not handle. The HOTL daily caps count only
   writes without an approval, so approved work does not starve the HOTL classes.
3. **A click while the kill switch is on decides nothing.** `decideApproval` checks the agent's
   halt flag before it records the decision; the approval stays pending and can be approved after
   Resume (it used to be consumed by a run that the halt then refused).
4. **New action `pr.review.approve`** (`{repo, pull, commitId, body}`): an `APPROVE` review pinned
   to the head commit the agent read, with no inline comments. Registry T1, risk `critical`, so
   always behind an approval (ADR 0024). It goes through the comment rules and the people rule
   (`commentBody()`, `namedBy()`), and the broker refuses it when the head moved. No merge action
   exists; merging stays with maintainers. The retired `pr.review` stays retired. **Accepted
   risk:** a one-click approval MAY be the first maintainer approval of a pull request. A proposal
   produced by an injected pull request could be approved without reading. The approval page shows
   the full body, the commit and the pull request link; the operator accepts the rest.
5. **LLM disclosure on every backlog-review body.** Policy `trailer: 'llm'`. The broker appends a
   collapsed block built by code, after the comment rules ran on the model's text:
   `<details><summary>🤖 LLM-assisted</summary>` "Drafted with an LLM on behalf of
   [mackowski](https://github.com/mackowski) · model `<model id>` · backlog-review `<version>` ·
   [attestation](<verify link>)" `</details>`, then the hidden HTML trailer (agent, attestation id;
   `/verify`, own-comment detection and self-improvement's filter keep working). No visible
   Custodes footer. The operator is named by a profile link from configuration, never an
   @mention (a mention would notify him on every comment). The model id is the one that actually
   answered (fallback included); it reaches the broker as a typed, pattern-checked request field,
   never as free text. The model cannot add, change or remove the block.
6. **Deferring instead of the digest.** An action that is HOTL by class but fails a guard
   (quiet, cooldown, per-run cap, review running, daily caps) is deferred with a `retry_after`
   derived from the reason and replayed without a model call when the item has not changed; after
   7 days it moves to "Needs a look" in the e-mail. Deferred actions are D1 rows with route `drop`
   and detail `deferred:<reason>` (no migration).
7. **CI approval is HOTL for Markdown-only pull requests.** `pr.ci.approve` leaves
   `requiresApproval`. The broker's `ciApproveProblem` widens from `cheatsheets/*.md` and
   `Index.md` to any path matching `*.md` (filename and rename-from path), except paths with a
   segment starting with `.` (`.github/`, `.claude/`) and agent instruction files (`CLAUDE.md`,
   `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`, `AGENT.md`, `GEMINI.md`, `WARP.md`), which tools read as instructions (Claude CI security review of #225,
   L1, operator 2026-12-15), and keeps the open
   state, the head re-read before and after the file list, the default-branch base and the
   100-file limit. A new broker class allows at most 10 direct CI approvals a rolling day per
   repository (`CI_APPROVALS_PER_DAY`), outside the 5 shared HOTL writes. In a bundle, the CI
   approval runs before label changes; the agent defers the label to the next run, so one HOTL
   write per verdict stays. CI for any other file is "by hand" in the e-mail, with no link.
   **Accepted residual (threat model E4):** a Markdown file can still be read by a tool in a
   workflow (a prompt file an AI action reads outside dot folders, a file pulled in by an `@` import,
   a Markdown symlink); fork runs get no
   secrets and a read-only token, so the damage is bounded to what a secretless run can do.
8. **`HELP_WANTED` add is HOTL** on an open issue with no assignee and no open linked pull request,
   at most once per item in 90 days, never when a maintainer removed it. Assign and unassign go
   into a bundle with their comment (one click).
9. **"Wrong verdict" feeds self-improvement.** A third button on the approval page rejects the
   approval through the broker and stores `{operatorState, note}` (a `BacklogState` enum, at most
   300 characters) on the approval record. `/v1/history` returns it, and self-improvement treats
   such a rejection as a lesson (ADR 0029 amendment). It replaces the hand-written feedback JSONL.
10. **A kill-switch link in every agent e-mail (#211).** One shared footer helper adds a link to
    the gateway's `/admin/kill-switch/page` (Access; GET never acts) to every e-mail an agent
    sends: backlog-review's summary, the approval e-mails, the supervisor's stop e-mail (ADR 0031)
    and self-improvement's. The link comes from configuration, never from model text.
11. **The e-mail is the operator's view.** Sections Done (HOTL), Waiting for your approval (at most
    25, oldest first, each listed once), Deferred, Needs a look, Approvals not created, Links no
    longer pending (approved, rejected or expired: the agent cannot see decisions);
    a 07:00 heartbeat even on a quiet day, so a stopped cron is visible.

## Alternatives considered

- **Keep `/backlog-digest`:** late proposals, an untrusted-text path into a Claude Code session,
  feedback nothing reads. Rejected (the reason for this ADR).
- **Approvals without disclosure, or the visible Custodes footer:** the comments post under the
  operator's account; readers should know an LLM drafted them, and the footer named a product the
  readers do not need. The collapsed block says what matters and keeps the attestation link.
- **Mentioning the operator in the disclosure:** a notification on every comment. A profile link
  says the same without the noise.
- **Two stages for CI (approval first, HOTL later):** the first live run tests the PAT either way;
  a failure shows in the e-mail. Rejected by the operator.
- **A broker rule against the agent mentioning the operator:** the operator reads every approved
  body and the HOTL ping already refuses maintainer mentions. Not needed.
- **`pr.review.approve` only as a second approval:** would need the broker to read every review and
  decide who counts as a maintainer. The operator accepted the first-approval risk instead.

## Consequences

- No more Claude Code session over untrusted digest rows; the operator works from e-mail and the
  approval page. D1 keeps every verdict for audit.
- More happens without a click: up to 10 CI approvals a day per repository, `HELP_WANTED` adds,
  plus the HOTL classes of ADR 0030 and ADR 0021.
- A rejected link is a lesson for self-improvement, so wrong verdicts have a feedback loop.
- Rubber-stamping becomes the main human risk: one click approves a full bundle. The page shows
  every step; the 72-hour TTL, the 20-an-hour limit and the pending cap bound the volume.
- Deferring replays a stored action without a model call, so its text can be up to 7 days old; the
  replay runs only when the item has not changed.

## Security considerations

- Authority: backlog-review gains `pr.review.approve` (always approval) and HOTL `pr.ci.approve`
  for `*.md`. The broker repeats every limit; the agent's class checks are the first line only.
- The approval skip of `hotlProblem` keys on an approval verified in that `act()` call, never on
  the request carrying an `approvalId`; `/v1/act` still refuses an agent request with one.
- The halt check before deciding keeps a halted agent's approvals from being spent.
- The disclosure is appended by the broker after the comment rules ran, so model text cannot forge
  or strip it; the hidden trailer keeps `/verify` working.
- The approval link token travels by e-mail. It is useless without the operator's Access login
  (approver e-mail list), bound to the exact bundle, and expires in 72 hours.
- CI HOTL widens what runs in OWASP's CI from cheat sheets to any Markdown; the residual (E4) is
  accepted above. Fork runs have no secrets; the PAT never gets `repo` scope.
- Threat model, data-flow and security-controls are updated in the same pull request.
