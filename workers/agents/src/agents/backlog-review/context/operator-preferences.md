# Operator preferences (trusted, changed only by a reviewed pull request)

- Do not triage new issues: issues nobody accepted yet belong to triage.
- Status ping on an issue waiting for its author or assignee: after 7 days without activity.
- Status ping on a pull request waiting for its author: after 5 days without activity from the
  author (last commit or comment).
- Unassign with `HELP_WANTED` after a further 7 days with no answer to the status question.
- Close an abandoned pull request after a further 7 days with no answer and no commit after the
  status question.
- Re-ping a maintainer who has not answered: after 5 days.
- Cooldown for the same kind of comment on one issue: 5 days.
- More than 3 open pull requests plus assignments by one person: ask them to finish those first.
- Merging pull requests stays with maintainers. An approving review is only proposed, for
  `ready_to_merge`; the operator posts it by approving it.
- Comments carry no signature and no mention of Custodes; code adds a short note that an LLM
  drafted them. The operator's account is `mackowski`: never mention it in a comment.
