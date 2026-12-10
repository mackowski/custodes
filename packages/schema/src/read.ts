import { z } from 'zod';
import { CommitSha } from './actions.js';
import { AgentId, GitHubRepo } from './agent.js';
import { contentsPathAllowed } from './self-improvement.js';

/**
 * The only GitHub resources an agent may read through the broker. The broker builds the URL from
 * these fields; the only caller-supplied paths are `pull_file_at_ref`'s, bound by `CheatSheetPath`,
 * and `contents`'s, bound by `contentsPathAllowed`.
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
  /**
   * The failed jobs of the latest run of each workflow at a pull request's head, with an excerpt of
   * each log around its errors (needs `number`, #161). Three steps in the broker: the pull request
   * for its head, the runs at that head, then the jobs and their logs; the caller gives no run or
   * job id. At most `FAILED_LOG_JOBS` jobs, `FAILED_LOG_CHARS` characters each. Log text is written
   * by the workflow, which a fork's pull request can change: untrusted.
   */
  'pull_failed_logs',
  /** One root index file of the repository on its default branch (needs `index`, #161). */
  'repo_index',
  /**
   * One text file of `mackowski/custodes` on its default branch (needs `path`, #133): only paths
   * `contentsPathAllowed` accepts, at most `CONTENTS_MAX_BYTES`; the broker refuses any other
   * repository, a directory, a symlink and binary content.
   */
  'contents',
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
  'pull_failed_logs',
];

/** Jobs `pull_failed_logs` returns at most, and the log excerpt kept of each (#161). */
export const FAILED_LOG_JOBS = 2;
export const FAILED_LOG_CHARS = 8_192;

/** One failed job `pull_failed_logs` returns; `excerpt` is null when the log could not be read. */
export const FailedJobLog = z.object({
  runId: z.number().int(),
  workflowId: z.number().int(),
  workflow: z.string(),
  job: z.string(),
  step: z.string().nullable(),
  url: z.string(),
  excerpt: z.string().max(FAILED_LOG_CHARS).nullable(),
});
export type FailedJobLog = z.infer<typeof FailedJobLog>;

/**
 * The latest run of each workflow at a head (#161, operator decision 2026-12-02): by `workflow_id`,
 * the newest `created_at`, then the higher id. One rule for the broker's log read and the agent's
 * CI facts (lean review of #184).
 */
export function latestRunPerWorkflow<
  R extends { id: number; workflow_id: number; created_at?: string | null | undefined },
>(runs: readonly R[]): R[] {
  const latest = new Map<number, R>();
  for (const r of runs) {
    const seen = latest.get(r.workflow_id);
    const at = r.created_at ?? '';
    const was = seen?.created_at ?? '';
    if (!seen || (at !== was ? at > was : r.id > seen.id)) latest.set(r.workflow_id, r);
  }
  return [...latest.values()];
}

/**
 * The root index files `repo_index` may read (#161): the ones cheatsheet-review reads for hub
 * sheets. Index.md is counted from the diff and master's sheet names, never read (lean review of
 * #184).
 */
export const RepoIndexFile = z.enum([
  'IndexTopTen.md',
  'IndexProactiveControls.md',
  'IndexASVS.md',
]);
export type RepoIndexFile = z.infer<typeof RepoIndexFile>;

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
    /** `pull_file_at_ref`: a `CheatSheetPath`; `contents`: a path `contentsPathAllowed` accepts. */
    path: z.string().min(1).max(255).optional(),
    ref: CommitSha.optional(),
    search: CheatSheetSearch.optional(),
    index: RepoIndexFile.optional(),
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
    if ((r.resource === 'repo_index') !== (r.index !== undefined))
      ctx.addIssue({ code: 'custom', message: 'index is required for, and only for, repo_index' });
    const atRef = r.resource === 'pull_file_at_ref';
    const compare = r.resource === 'pull_compare';
    const contents = r.resource === 'contents';
    if (
      (atRef || contents) !== (r.path !== undefined) ||
      (atRef || compare) !== (r.ref !== undefined)
    )
      ctx.addIssue({
        code: 'custom',
        message:
          'path is required for, and only for, pull_file_at_ref and contents; ref for pull_file_at_ref and pull_compare',
      });
    if (atRef && r.path !== undefined && !CheatSheetPath.safeParse(r.path).success)
      ctx.addIssue({ code: 'custom', message: 'pull_file_at_ref reads a cheat sheet path only' });
    if (contents && r.path !== undefined && !contentsPathAllowed(r.path))
      ctx.addIssue({ code: 'custom', message: 'contents may not read this path' });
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
