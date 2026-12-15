import { z } from 'zod';
import { GitHubRepo } from './agent.js';
import { DRAFT_MAX_FILES, DraftFile } from './self-improvement.js';

const issueRef = { repo: GitHubRepo, issue: z.number().int().positive() };
const pullRef = { repo: GitHubRepo, pull: z.number().int().positive() };
// `.` and `..` would be collapsed by URL parsing: `/labels/.` becomes "remove every label".
const label = z
  .string()
  .min(1)
  .max(50)
  .refine((l) => l !== '.' && l !== '..', 'not a label name');
const body = z.string().min(1).max(60_000);
/** A GitHub login: letters, digits and single dashes inside, at most 39 characters. */
export const GitHubLogin = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/);
/** A full commit SHA, so a review is pinned to the exact commit the agent read. */
export const CommitSha = z.string().regex(/^[0-9a-f]{40}$/);
/** A repository file path: no leading slash, no `.` or `..` segments. */
const repoPath = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/)
  .refine((p) => !p.split('/').some((seg) => seg === '.' || seg === '..'), 'no dot segments');

/**
 * Added by the broker to every inline comment: they post under a person's account and, unlike the
 * review body, carry no trailer, so this is what tells readers a model wrote them.
 */
export const INLINE_COMMENT_MARKER = '🤖 _Custodes LLM suggestion: please double-check._\n\n';

/** Longest inline comment body an agent may send; with the marker it stays under GitHub's limit. */
export const INLINE_COMMENT_BODY_MAX = 3_900;

/** One inline review comment on the new side of the diff; `startLine` makes it multi-line. */
export const InlineReviewComment = z
  .object({
    path: repoPath,
    line: z.number().int().positive().max(100_000),
    startLine: z.number().int().positive().max(100_000).optional(),
    side: z.literal('RIGHT'),
    /** The broker prefixes `INLINE_COMMENT_MARKER`, so the posted comment stays under 4000. */
    body: z.string().min(1).max(INLINE_COMMENT_BODY_MAX),
  })
  .refine((c) => c.startLine === undefined || c.startLine < c.line, {
    error: 'startLine must be before line',
  });
export type InlineReviewComment = z.infer<typeof InlineReviewComment>;

/** Every GitHub side effect an agent may request. Add here first, then to the policy. */
export const BrokerAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('issue.comment'), ...issueRef, body }),
  z.object({
    type: z.literal('issue.label.add'),
    ...issueRef,
    labels: z.array(label).min(1).max(10),
  }),
  z.object({
    type: z.literal('issue.label.remove'),
    ...issueRef,
    labels: z.array(label).min(1).max(10),
  }),
  /**
   * Adds one assignee (ADR 0019). Existing assignees stay; triage-apply proposes it only for an
   * unassigned issue, and the broker checks the login is the issue author or a commenter.
   */
  z.object({
    type: z.literal('issue.assign'),
    ...issueRef,
    assignees: z.array(GitHubLogin).length(1),
  }),
  /** Removes one assignee (ADR 0024). Idempotent on GitHub: removing an absent login is a no-op. */
  z.object({
    type: z.literal('issue.unassign'),
    ...issueRef,
    assignees: z.array(GitHubLogin).length(1),
  }),
  /**
   * Posts the (signed) reason as a comment, then closes the issue (ADR 0024), like `pr.close`.
   * `completed` for work that is done, `not_planned` for anything else.
   */
  z.object({
    type: z.literal('issue.close'),
    ...issueRef,
    body,
    stateReason: z.enum(['completed', 'not_planned']),
  }),
  // `pr.comment` and `pr.review` are retired: kept so old audit records parse, never executed
  // (`executeAction` in @custodes/github refuses them). Use `issue.comment` and `pr.review.inline`.
  z.object({ type: z.literal('pr.comment'), ...pullRef, body }),
  z.object({
    type: z.literal('pr.review'),
    ...pullRef,
    event: z.enum(['COMMENT', 'REQUEST_CHANGES', 'APPROVE']),
    body,
  }),
  /**
   * A review with inline comments (e.g. `suggestion` blocks), pinned to `commitId`. Never APPROVE:
   * an agent may comment or ask for changes, but approving stays with people.
   */
  z.object({
    type: z.literal('pr.review.inline'),
    ...pullRef,
    commitId: CommitSha,
    event: z.enum(['COMMENT', 'REQUEST_CHANGES']),
    body,
    comments: z.array(InlineReviewComment).max(20),
  }),
  /**
   * An APPROVE review with no inline comments, pinned to `commitId` (ADR 0033, backlog-review's
   * `ready_to_merge`). Always behind an approval (registry risk `critical`); the broker refuses it
   * when the pull request is closed or its head is no longer `commitId`, and applies the comment
   * and mention rules to `body`. It may be the first maintainer approval (risk accepted in ADR
   * 0033). There is no merge action: merging stays with maintainers.
   */
  z.object({ type: z.literal('pr.review.approve'), ...pullRef, commitId: CommitSha, body }),
  /** Posts the (signed) reason as a comment, then closes the pull request. Never merges. */
  z.object({ type: z.literal('pr.close'), ...pullRef, body }),
  /**
   * Approves the workflow runs GitHub holds for a fork pull request at `headSha` (#132 v2). The
   * broker runs it only when the pull request's head is still `headSha` and every file it changes is
   * Markdown (`*.md` at any path, ADR 0033): a `pull_request` run uses the workflow files of the
   * PR's own branch, so a changed workflow or script would run someone else's code in this
   * repository's CI. HOTL for backlog-review since ADR 0033, at most 10 direct approvals a day per
   * repository (`CI_APPROVALS_PER_DAY`).
   */
  z.object({ type: z.literal('pr.ci.approve'), ...pullRef, headSha: CommitSha }),
  /**
   * Opens a draft pull request with these files on a new branch from the default branch's head
   * (self-improvement, #133, ADR 0029). The broker checks every path (`draftPathProblem`,
   * `existingFileProblem`), the size caps and the open-PR cap, names the branch
   * `custodes/self-improvement/<runId>`, commits once with a `Custodes-Agent:` trailer and always
   * opens the pull request as a draft: the action has no draft field.
   */
  z.object({
    type: z.literal('pr.draft.create'),
    repo: GitHubRepo,
    title: z.string().min(1).max(200),
    body,
    files: z.array(DraftFile).min(1).max(DRAFT_MAX_FILES),
  }),
]);
export type BrokerAction = z.infer<typeof BrokerAction>;

export const BrokerActionType = z.enum(
  BrokerAction.options.map((o) => o.shape.type.value) as [
    BrokerAction['type'],
    ...BrokerAction['type'][],
  ],
);
export type BrokerActionType = z.infer<typeof BrokerActionType>;
