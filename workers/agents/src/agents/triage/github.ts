import { z } from 'zod';
import { executeTool, type Turn } from '@custodes/core';
import {
  BrokerReadResponse,
  FailedJobLog,
  type BrokerReadRequest,
  type ReadQuery,
  type RepoIndexFile,
} from '@custodes/schema';

/** Timeline events we use: label changes and cross-references from pull requests. */
export const TimelineEvent = z.looseObject({
  /** GitHub's event id (label events have one); used to review each label event once. */
  id: z.number().int().optional(),
  event: z.string(),
  /** Who caused the event. GitHub-set, not writable by the author. */
  actor: z.looseObject({ login: z.string() }).nullable().optional(),
  created_at: z.string().optional(),
  label: z.looseObject({ name: z.string() }).optional(),
  source: z
    .looseObject({
      issue: z
        .looseObject({
          number: z.number().int().positive(),
          state: z.string().optional(),
          title: z.string().optional(),
          user: z.looseObject({ login: z.string() }).nullable().optional(),
          pull_request: z.looseObject({ merged_at: z.string().nullable().optional() }).optional(),
          repository: z.looseObject({ full_name: z.string() }).optional(),
        })
        .optional(),
    })
    .optional(),
});
export type TimelineEvent = z.infer<typeof TimelineEvent>;

export const IssueComment = z.looseObject({
  user: z.looseObject({ login: z.string(), type: z.string().optional() }).nullable(),
  body: z.string().nullable().optional(),
  created_at: z.string(),
  /** Set by GitHub (OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, ...); not writable by the commenter. */
  author_association: z.string().optional(),
});
export type IssueComment = z.infer<typeof IssueComment>;

/** A pull request review (#91). The body is untrusted; author_association is set by GitHub. */
export const PullReview = z.looseObject({
  user: z.looseObject({ login: z.string(), type: z.string().optional() }).nullable(),
  body: z.string().nullable().optional(),
  state: z.string(),
  submitted_at: z.string().nullable().optional(),
  author_association: z.string().optional(),
});
export type PullReview = z.infer<typeof PullReview>;

/** An inline review comment (#161): author, role, place and the thread it answers. */
export const ReviewComment = z.looseObject({
  id: z.number().int(),
  user: z.looseObject({ login: z.string(), type: z.string().optional() }).nullable(),
  body: z.string().nullable().optional(),
  author_association: z.string().optional(),
  created_at: z.string(),
  path: z.string().optional(),
  line: z.number().int().nullable().optional(),
  original_line: z.number().int().nullable().optional(),
  in_reply_to_id: z.number().int().optional(),
});
export type ReviewComment = z.infer<typeof ReviewComment>;

/** A workflow run as `pull_runs` returns it (#161): only the fields code decides on. */
export const WorkflowRun = z.looseObject({
  id: z.number().int(),
  workflow_id: z.number().int(),
  name: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  created_at: z.string().optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRun>;

const ContentFile = z.looseObject({
  type: z.literal('file'),
  encoding: z.literal('base64'),
  content: z.string(),
});

/** Only the fields triage uses. Everything here is untrusted third-party content. */
export const PublicIssue = z.looseObject({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().optional(),
  html_url: z.url(),
  state: z.string().optional(),
  user: z.looseObject({ login: z.string() }).nullable(),
  labels: z.array(z.union([z.string(), z.looseObject({ name: z.string() })])),
  created_at: z.string(),
  updated_at: z.string(),
  comments: z.number().int(),
  pull_request: z.unknown().optional(),
  assignees: z
    .array(z.looseObject({ login: z.string() }))
    .nullable()
    .optional(),
});
export type PublicIssue = z.infer<typeof PublicIssue>;

/** An open pull request as listed by GitHub. Body and title are untrusted. */
export const PublicPull = z.looseObject({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().optional(),
  html_url: z.url(),
  state: z.string(),
  draft: z.boolean().optional(),
  user: z.looseObject({ login: z.string(), type: z.string().optional() }).nullable(),
  author_association: z.string().optional(),
  labels: z.array(z.looseObject({ name: z.string() })),
  created_at: z.string(),
  updated_at: z.string(),
  /** Set once merged; only closed pull requests have it. */
  merged_at: z.string().nullable().optional(),
  head: z.looseObject({ sha: z.string() }),
  /** Only on a single-pull read (`pull`), not in listings. */
  changed_files: z.number().int().nonnegative().optional(),
});
export type PublicPull = z.infer<typeof PublicPull>;

/** One changed file of a pull request. `patch` is untrusted and absent for binary or huge diffs. */
export const PullFile = z.looseObject({
  filename: z.string(),
  status: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string().optional(),
});
export type PullFile = z.infer<typeof PullFile>;

export class GitHubReadError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly resource: string,
    readonly rateLimited: boolean,
    code: string,
  ) {
    super(
      `read ${resource} failed: ${code}${status ? ` (GitHub ${status})` : ''}${rateLimited ? ' (rate limited)' : ''}`,
    );
    this.name = 'GitHubReadError';
  }
}

/** The broker service binding (only `fetch` is used). */
export interface BrokerFetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/**
 * Reads public repository data through the broker's GET-only `/v1/read` endpoint. The agent holds
 * no GitHub credential; the broker uses a read-only token and builds every URL itself.
 */
export class BrokerGitHubReader {
  constructor(
    private readonly broker: BrokerFetcher,
    private readonly agentId: string,
    private readonly runId: string,
    private readonly turn?: Turn,
  ) {}

  /** The same reader, with every read an `execute_tool` span of `turn` (ADR 0016). */
  inTurn(turn: Turn): BrokerGitHubReader {
    return new BrokerGitHubReader(this.broker, this.agentId, this.runId, turn);
  }

  private async read<T extends z.ZodType>(
    repo: string,
    resource: BrokerReadRequest['resource'],
    query: ReadQuery,
    schema: T,
    target: Pick<BrokerReadRequest, 'number' | 'file' | 'path' | 'ref' | 'index'> = {},
  ): Promise<z.infer<T>> {
    const req: BrokerReadRequest = {
      agentId: this.agentId,
      runId: this.runId,
      repo,
      resource,
      query,
      ...target,
    };
    // Metadata only, even with payloads on: GitHub data is large and can be read again (ADR 0016).
    return executeTool(this.turn, `read.${resource}`, async (span) => {
      span.set('custodes.read.number', target.number);
      const res = await this.broker.fetch('https://broker.internal/v1/read', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(req),
      });
      const text = await res.text();
      span.set('custodes.read.bytes', text.length);
      const parsed = BrokerReadResponse.parse(JSON.parse(text));
      span.set('custodes.read.ok', parsed.ok);
      if (!parsed.ok) span.set('custodes.read.status', parsed.status);
      if (!parsed.ok)
        throw new GitHubReadError(
          parsed.status,
          resource,
          parsed.rateLimited ?? false,
          parsed.code,
        );
      return schema.parse(parsed.data);
    });
  }

  /**
   * Open issues (not PRs) updated since `since`, oldest update first: one page of 100 items.
   * `resumeAt` is set when the page was full, to its last item's time: GitHub lists pull requests
   * on the same endpoint, so a full page can hold few issues and still hide more behind it. Null
   * means everything updated since `since` was seen. How many of them one run handles is the
   * caller's limit: it knows which are already assessed, and a cut made here before that could
   * return the same already-assessed issues for ever when many share one timestamp.
   */
  async listUpdatedIssues(
    repo: string,
    since: string,
  ): Promise<{ issues: PublicIssue[]; resumeAt: string | null }> {
    const perPage = 100;
    const q: ReadQuery = {
      state: 'open',
      sort: 'updated',
      direction: 'asc',
      since,
      per_page: perPage,
    };
    const page = await this.read(repo, 'issues', q, z.array(PublicIssue));
    const last = page.length >= perPage ? (page.at(-1)?.updated_at ?? null) : null;
    // shortcut: a full page whose items all carry the time asked for would be read again for
    // ever, so the next read starts one second later and items beyond the 100th with that same
    // second are missed; page through them if a bulk edit of over 100 issues ever needs triage.
    const stuck = last !== null && Date.parse(last) <= Date.parse(since);
    return {
      issues: page.filter((i) => i.pull_request === undefined),
      resumeAt: stuck ? new Date(Date.parse(since) + 1000).toISOString() : last,
    };
  }

  /** Recently created open issues, as candidates for duplicate detection. */
  async listRecentIssueTitles(
    repo: string,
    count: number,
  ): Promise<{ number: number; title: string }[]> {
    const q: ReadQuery = { state: 'open', sort: 'created', direction: 'desc', per_page: count };
    const issues = await this.read(repo, 'issues', q, z.array(PublicIssue));
    return issues
      .filter((i) => i.pull_request === undefined)
      .map((i) => ({ number: i.number, title: i.title }));
  }

  async listLabels(repo: string): Promise<string[]> {
    const labels = await this.read(
      repo,
      'labels',
      { per_page: 100 },
      z.array(z.looseObject({ name: z.string() })),
    );
    return labels.map((l) => l.name);
  }

  /** File names of the cheat sheets, e.g. `Cross_Site_Scripting_Prevention_Cheat_Sheet.md`. */
  async listCheatSheets(repo: string): Promise<string[]> {
    const entries = await this.read(
      repo,
      'cheatsheets',
      {},
      z.array(z.looseObject({ name: z.string(), type: z.string() })),
    );
    return entries.filter((e) => e.type === 'file' && e.name.endsWith('.md')).map((e) => e.name);
  }

  /**
   * Reads pages of 100 until a short one, at most `maxPages`. `truncated` when the last page read
   * was still full: there may be more. One loop for every list this reader pages through.
   */
  private async paged<T>(
    maxPages: number,
    readPage: (page: number) => Promise<T[]>,
  ): Promise<{ items: T[]; truncated: boolean }> {
    const items: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await readPage(page);
      items.push(...batch);
      if (batch.length < 100) return { items, truncated: false };
    }
    return { items, truncated: true };
  }

  /**
   * Open issues carrying `label`, oldest first, and whether the 300-issue cap cut the list short.
   * Pull requests are dropped.
   */
  async listOpenIssuesWithLabelChecked(
    repo: string,
    label: string,
  ): Promise<{ issues: PublicIssue[]; truncated: boolean }> {
    const { items, truncated } = await this.paged(3, (page) =>
      this.read(
        repo,
        'issues',
        { state: 'open', labels: label, sort: 'created', direction: 'asc', per_page: 100, page },
        z.array(PublicIssue),
      ),
    );
    return { issues: items.filter((i) => i.pull_request === undefined), truncated };
  }

  /**
   * Issues (open or closed, not PRs) updated since `since`, newest first, up to 300; `truncated` if
   * there are more. Newest first, so a cut loses the oldest updates, not the ones that matter.
   */
  async listIssuesUpdatedSince(
    repo: string,
    since: string,
  ): Promise<{ issues: PublicIssue[]; truncated: boolean }> {
    const { items, truncated } = await this.paged(3, (page) =>
      this.read(
        repo,
        'issues',
        { state: 'all', sort: 'updated', direction: 'desc', since, per_page: 100, page },
        z.array(PublicIssue),
      ),
    );
    return { issues: items.filter((i) => i.pull_request === undefined), truncated };
  }

  async getIssue(repo: string, number: number): Promise<PublicIssue> {
    return this.read(repo, 'issue', {}, PublicIssue, { number });
  }

  /** Up to the first 300 timeline events (label history is near the start). */
  async listTimeline(repo: string, number: number): Promise<TimelineEvent[]> {
    return (
      await this.paged(3, (page) =>
        this.read(repo, 'timeline', { per_page: 100, page }, z.array(TimelineEvent), { number }),
      )
    ).items;
  }

  /** A pull request's reviews, oldest first (the first 100). */
  async listPullReviews(repo: string, number: number): Promise<PullReview[]> {
    return this.read(repo, 'pull_reviews', { per_page: 100 }, z.array(PullReview), { number });
  }

  /** 100 comments, oldest first: the first page, or `page` (1-10). */
  async listComments(repo: string, number: number, page?: number): Promise<IssueComment[]> {
    const query = page === undefined ? { per_page: 100 } : { per_page: 100, page };
    return this.read(repo, 'comments', query, z.array(IssueComment), { number });
  }

  /** Paths changed by a pull request (first 100). */
  async listPullFiles(repo: string, number: number): Promise<string[]> {
    const files = await this.read(
      repo,
      'pull_files',
      { per_page: 100 },
      z.array(z.looseObject({ filename: z.string() })),
      { number },
    );
    return files.map((f) => f.filename);
  }

  /** Open pull requests, oldest first, up to 300; `truncated` if there are more. */
  async listOpenPulls(repo: string): Promise<{ pulls: PublicPull[]; truncated: boolean }> {
    const { items, truncated } = await this.paged(3, (page) =>
      this.read(
        repo,
        'pulls',
        { state: 'open', sort: 'created', direction: 'asc', per_page: 100, page },
        z.array(PublicPull),
      ),
    );
    return { pulls: items, truncated };
  }

  /** The 100 pull requests closed or merged most recently (by last update). */
  async listRecentlyClosedPulls(repo: string): Promise<PublicPull[]> {
    const q: ReadQuery = { state: 'closed', sort: 'updated', direction: 'desc', per_page: 100 };
    return this.read(repo, 'pulls', q, z.array(PublicPull));
  }

  /** Changed files with line counts and patches (first 100 files). */
  async listPullFileDetails(repo: string, number: number): Promise<PullFile[]> {
    return this.read(repo, 'pull_files', { per_page: 100 }, z.array(PullFile), { number });
  }

  /** One pull request: head commit, labels, state and author. */
  async getPull(repo: string, number: number): Promise<PublicPull> {
    return this.read(repo, 'pull', {}, PublicPull, { number });
  }

  /** Every timeline event, up to 1000 (the broker serves at most 10 pages of 100). */
  async listTimelineAll(repo: string, number: number): Promise<TimelineEvent[]> {
    return (
      await this.paged(10, (page) =>
        this.read(repo, 'timeline', { per_page: 100, page }, z.array(TimelineEvent), { number }),
      )
    ).items;
  }

  /** A cheat sheet or draft (`cheatsheets/…` or `cheatsheets_draft/…`) at a commit. */
  async getFileAtRef(repo: string, path: string, ref: string): Promise<string> {
    const f = await this.read(repo, 'pull_file_at_ref', {}, ContentFile, { path, ref });
    return decodeBase64(f.content);
  }

  /** Inline review comments, oldest first (first 100; #161). Bodies are untrusted. */
  async listPullReviewComments(repo: string, number: number): Promise<ReviewComment[]> {
    return this.read(repo, 'pull_review_comments', { per_page: 100 }, z.array(ReviewComment), {
      number,
    });
  }

  /** Workflow runs at a pull request's head (the broker reads the head itself; #161). */
  async listPullRuns(repo: string, number: number): Promise<WorkflowRun[]> {
    const r = await this.read(
      repo,
      'pull_runs',
      {},
      z.looseObject({ workflow_runs: z.array(WorkflowRun) }),
      { number },
    );
    return r.workflow_runs;
  }

  /** Failed jobs of the latest runs at the head, with log excerpts (untrusted; #161). */
  async listFailedLogs(repo: string, number: number): Promise<FailedJobLog[]> {
    const r = await this.read(
      repo,
      'pull_failed_logs',
      {},
      z.object({ jobs: z.array(FailedJobLog) }),
      { number },
    );
    return r.jobs;
  }

  /** One root index file on the default branch, e.g. `IndexASVS.md` (#161). */
  async getRepoIndex(repo: string, index: RepoIndexFile): Promise<string> {
    const f = await this.read(repo, 'repo_index', {}, ContentFile, { index });
    return decodeBase64(f.content);
  }

  /** The Markdown source of one cheat sheet. */
  async getCheatSheet(repo: string, file: string): Promise<string> {
    const f = await this.read(repo, 'cheatsheet', {}, ContentFile, { file });
    return decodeBase64(f.content);
  }
}

function decodeBase64(content: string): string {
  const bin = atob(content.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

export function issueLabels(issue: PublicIssue): string[] {
  return issue.labels.map((l) => (typeof l === 'string' ? l : l.name));
}
