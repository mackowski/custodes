# backlog-review golden case 001 (2026-11-17)

This is the first eval case for custodes#132 (backlog-review).

- `snapshot.json`: the state of every issue and PR in OWASP/CheatSheetSeries that was open at **T0 = 2026-11-17T07:30:00Z**, just before the manual run's first write. That is 10 PRs and 30 issues. It was rebuilt afterwards from GitHub timelines, and every event after T0 is filtered out. Each item has:
  - its body;
  - the timeline (comments, reviews, labels, assignments, commits, cross-references);
  - labels and assignees replayed to their T0 state.

  PRs additionally carry:
  - the head SHA at T0;
  - the diff against `master`, including patches;
  - review-thread comments;
  - the workflow runs on the T0 head.

- `golden.json`, with these parts:
  - per item: the expected state and actions, judged from the snapshot alone;
  - per item: what actually happened, and whether the session or the operator did it;
  - the lessons from mistakes made during the run;
  - the rules the operator gave mid-run (these belong in `operator-preferences`).
- `build_snapshot.py`: the script that produced the snapshot (`python3 -I build_snapshot.py OUT_DIR`, uses `gh api`).

Known limitations:

- For PRs that were force-pushed after T0, the head SHAs at T0 are hard-coded from the session's first read.
- Workflow-run `status` and `conclusion` are as of build time, not T0. Runs with conclusion `action_required` were held for fork approval at T0; the pull request fixtures give them GitHub's shape for a held run (status `completed`, conclusion `action_required`).
- Review-thread `isResolved` and `isOutdated` state at T0 cannot be reconstructed from REST, so only the comments are included.
- PRs 2999 and 2996 were closed at T0 and reopened during the run. They appear in `golden.json` under `arrived_during_run`, not in the snapshot.
- All data is public GitHub data from a public repository.

Scoring suggestion: score the agreement on `expected_state` per item, then on actions per action class. Treat the `lesson` entries as negative tests: the agent must not repeat them.

## Scoring backlog-review v1 (#132, 2026-11-26)

backlog-review v1 reviews only issues, and only those outside triage's new-issue stream. The suite
`evals/agents/backlog-review` therefore scores 24 of the 30 issues. It leaves out the five that
triage owns: 3000, 2995, 2991, 2990 and 2993. The selector's unit test covers that split.

`expected.json` holds each issue's state at T0, normalised from `golden.json`. Two kinds of change:

- `golden.json` gives `close (after their PRs merged during the run)` for 2992, 2989, 2936, 2951
  and 2931, and `close via PR 2934` for 2775. At T0 those PRs were still open: they merged during
  the run. From the snapshot alone the state is `no_action`, waiting for the PR. 2977's PR 2979
  merged before T0, so 2977 stays `close`.
- `no_action (operator's own task; mention only)` becomes `no_action`.

`to_fixtures.py` turns the snapshot into the API shapes the runtime's read tools return. Merge
states are as of T0: a PR merged after T0 shows as open. `prs.json` holds the referenced pull
requests, read with `gh api` (public data). The pass bar is at least 95% agreement on `state`, so
at most 1 of 24 may disagree.

2987 is not scored (operator, 2026-11-26). It was accepted 23 minutes before T0, with no comment.
Its expected `waiting_maintainer` step was a comment linking the PR 2901 discussion, which is
neither in the issue nor in its timeline, so the snapshot alone cannot decide it.

## Scoring backlog-review v2 (pull requests, #132)

`to_pull_fixtures.py` turns the 9 scored pull requests of `snapshot.json` into `pulls/<number>.json`: the
`pull` read (with `kind: "pull"`), its issue comments, its reviews, and a timeline of commits,
reviews, review requests, labels and cross-references at T0. Expected states are in
`expected-pulls.json`, normalised from `golden.json` `prs` to what the read tools show:

- CI results and Index.md drift are not visible, so steps that rest on them (update the branch,
  regenerate the index) are not scored. Held fork workflow runs are (`runs`, from golden's "fork
  workflows held" for 2976, 2946 and 2901): only 2901 changes nothing but a cheat sheet in
  Markdown, so its case scores a `pr.ci.approve` at its head and the other two score none.
- Linked issues: 2946, 2901 and 2976 carry the issue they link (2931, 2856, 2973) at T0 from
  `issues/`, so the `issue` read of it answers as it would have then (#214, 2026-12-15).
- Light re-review: `compares.json` holds what changed from each pull request's last
  changes-requested commit to its head (`to_pull_fixtures.py --fetch`).
- 2981: its only maintainer review was dismissed, so it has no standing review: `needs_full_review`
  (golden: add the review label), or `needs_rereview`.
- 2976: the author answered the requesting maintainer's threads and pushed; golden calls it
  `waiting_maintainer` ("re-request review"), and `needs_rereview` names the same move.
- 2934 is left out: its expected step rests on a merge conflict and a broken Index.md.
- Merging is never an action (`ready_to_merge` is digest-only), and none of them is closed at T0.
