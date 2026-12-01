import { z } from 'zod';
import { CommitSha } from './actions.js';
import { AgentId, GitHubRepo } from './agent.js';

/**
 * The only GitHub resources an agent may read through the broker. The broker builds the URL from
 * these fields; the only caller-supplied path is `pull_file_at_ref`'s, bound by `CheatSheetPath`.
 */
export const ReadResource = z.enum([
  'issues',
  'labels',
  'cheatsheets',
  /** One issue (needs `number`). */
  'issue',
  /** Issue timeline: label events and cross-referenced PRs (needs `number`). */
  'timeline',
  /** Issue comments (needs `number`). */
  'comments',
  /** Files changed by a pull request (needs `number`). */
  'pull_files',
  /** A pull request's reviews: author, association, state and summary body (needs `number`). */
  'pull_reviews',
  /**
   * A pull request's inline review comments: author, association, path, line and body (needs
   * `number`, #132 v2). An empty COMMENTED review usually carries its points here.
   */
  'pull_review_comments',
  /** One cheat sheet's content (needs `file`). */
  'cheatsheet',
  /** Pull requests (state, sort, direction and paging honoured). */
  'pulls',
  /** One pull request: head SHA, labels, state, author (needs `number`). */
  'pull',
  /**
   * A cheat sheet or draft at any commit SHA, e.g. a pull request's head (needs `path` and `ref`).
   * The broker does not check that the SHA belongs to a pull request; the PAT is read-only.
   */
  'pull_file_at_ref',
  /**
   * Code search over the cheat sheets (needs `search`, ADR 0023). The broker adds the repository
   * and path qualifiers itself; the caller's words cannot carry qualifiers of their own.
   */
  'cheatsheet_search',
  /**
   * What a pull request changed since an earlier commit (needs `number` and `ref`, #132 v2): the
   * broker reads the head itself and compares `ref...head`.
   */
  'pull_compare',
  /**
   * Workflow runs at a pull request's head, held or finished (needs `number`, #132 v2; every run
   * since operator decision 2026-12-01, so CI results are visible).
   */
  'pull_runs',
]);
export type ReadResource = z.infer<typeof ReadResource>;

/** Resources addressed by an issue or PR number. */
export const NUMBERED_RESOURCES: readonly ReadResource[] = [
  'issue',
  'timeline',
  'comments',
  'pull_files',
  'pull_reviews',
  'pull_review_comments',
  'pull',
  'pull_compare',
  'pull_runs',
];

/**
 * Words for `cheatsheet_search` (ADR 0023): letters, digits, spaces and `_ . -` only, so no `:`
 * (no `repo:` or `path:` of the caller's own), no quotes and no other search syntax. The bare
 * operators `OR`, `AND` and `NOT` are refused too, so nothing can bind against the `repo:` and
 * `path:` qualifiers the broker appends (security review of #140, L5).
 */
export const CheatSheetSearch = z
  .string()
  .min(2)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/)
  .refine((q) => !/\b(OR|AND|NOT)\b/.test(q), 'search operators are not allowed');

/** Results per `cheatsheet_search` page; GitHub allows 100, a cheat sheet list never needs that. */
export const CHEATSHEET_SEARCH_PAGE = 20;

/** A cheat sheet file name, e.g. `Password_Storage_Cheat_Sheet.md`. No path separators. */
export const CheatSheetFile = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\.md$/);

/** A cheat sheet or draft path, e.g. `cheatsheets_draft/Foo_Cheat_Sheet.md`. One directory level. */
export const CheatSheetPath = z
  .string()
  .regex(/^cheatsheets(_draft)?\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\.md$/);

export const ReadQuery = z
  .object({
    state: z.enum(['open', 'closed', 'all']).optional(),
    sort: z.enum(['created', 'updated', 'comments']).optional(),
    direction: z.enum(['asc', 'desc']).optional(),
    since: z.iso.datetime().optional(),
    per_page: z.number().int().min(1).max(100).optional(),
    page: z.number().int().min(1).max(10).optional(),
    /** One label name; GitHub treats commas as a list, so they are not allowed. */
    labels: z
      .string()
      .regex(/^[A-Za-z0-9 _.:()&+-]{1,50}$/)
      .optional(),
  })
  .strict();
export type ReadQuery = z.infer<typeof ReadQuery>;

export const BrokerReadRequest = z
  .object({
    agentId: AgentId,
    runId: z.uuid(),
    repo: GitHubRepo,
    resource: ReadResource,
    query: ReadQuery.default({}),
    number: z.number().int().positive().max(1_000_000).optional(),
    file: CheatSheetFile.optional(),
    path: CheatSheetPath.optional(),
    ref: CommitSha.optional(),
    search: CheatSheetSearch.optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const numbered = NUMBERED_RESOURCES.includes(r.resource);
    if (numbered !== (r.number !== undefined))
      ctx.addIssue({
        code: 'custom',
        message: `number is required for, and only for, ${NUMBERED_RESOURCES.join(', ')}`,
      });
    if ((r.resource === 'cheatsheet') !== (r.file !== undefined))
      ctx.addIssue({ code: 'custom', message: 'file is required for, and only for, cheatsheet' });
    if ((r.resource === 'cheatsheet_search') !== (r.search !== undefined))
      ctx.addIssue({
        code: 'custom',
        message: 'search is required for, and only for, cheatsheet_search',
      });
    const atRef = r.resource === 'pull_file_at_ref';
    const compare = r.resource === 'pull_compare';
    if (atRef !== (r.path !== undefined) || (atRef || compare) !== (r.ref !== undefined))
      ctx.addIssue({
        code: 'custom',
        message:
          'path is required for, and only for, pull_file_at_ref; ref for pull_file_at_ref and pull_compare',
      });
  });
export type BrokerReadRequest = z.infer<typeof BrokerReadRequest>;

export const BrokerReadResponse = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['invalid', 'unknown_agent', 'policy_denied', 'halted', 'github_error']),
    reason: z.string(),
    status: z.number().int().optional(),
    rateLimited: z.boolean().optional(),
  }),
]);
export type BrokerReadResponse = z.infer<typeof BrokerReadResponse>;
