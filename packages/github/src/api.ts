import {
  INLINE_COMMENT_MARKER,
  type BrokerAction,
  type InlineReviewComment,
} from '@custodes/schema';
import { GITHUB_API, githubHeaders, unboundFetch } from './http.js';
import type { GitHubIdentity } from './identity.js';
import { heldRunsAt } from './read.js';

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    detail: string,
  ) {
    super(`GitHub ${status} on ${path}: ${detail}`);
    this.name = 'GitHubApiError';
  }
}

/** Minimal REST client. Only the broker uses it. */
export class GitHubRest {
  constructor(
    private readonly identity: GitHubIdentity,
    private readonly fetchImpl: typeof fetch = unboundFetch,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${GITHUB_API}${path}`, {
      method,
      headers: {
        ...(await githubHeaders(this.identity)),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : null,
      // A transferred issue or renamed repository answers 301, and fetch would replay a PATCH at
      // the new location: a repository outside the policy. A 3xx is not `ok`, so it throws here
      // before anything is written (security review of #143, L1).
      redirect: 'manual',
    });
    if (!res.ok) {
      // Never include the request body in the error: it may contain untrusted content.
      throw new GitHubApiError(res.status, path, (await res.text()).slice(0, 500));
    }
    // Some writes answer 201 with no body (approving a workflow run).
    const text = await res.text();
    return (text === '' ? {} : JSON.parse(text)) as T;
  }

  createIssueComment(repo: string, issue: number, body: string) {
    return this.call<{ html_url: string }>('POST', `/repos/${repo}/issues/${issue}/comments`, {
      body,
    });
  }
  addLabels(repo: string, issue: number, labels: string[]) {
    return this.call<unknown[]>('POST', `/repos/${repo}/issues/${issue}/labels`, { labels });
  }
  async removeLabels(repo: string, issue: number, labels: string[]) {
    for (const l of labels) {
      await this.call<unknown>(
        'DELETE',
        `/repos/${repo}/issues/${issue}/labels/${encodeURIComponent(l)}`,
      );
    }
  }
  /** GitHub answers 201 even when it cannot assign someone; the caller checks the result. */
  addAssignees(repo: string, issue: number, assignees: string[]) {
    return this.call<{ assignees?: { login?: string }[] }>(
      'POST',
      `/repos/${repo}/issues/${issue}/assignees`,
      { assignees },
    );
  }
  /** GitHub ignores a login that is not assigned; the caller checks the result. */
  removeAssignees(repo: string, issue: number, assignees: string[]) {
    return this.call<{ assignees?: { login?: string }[] }>(
      'DELETE',
      `/repos/${repo}/issues/${issue}/assignees`,
      { assignees },
    );
  }
  closeIssue(repo: string, issue: number, stateReason: 'completed' | 'not_planned') {
    return this.call<{ state: string }>('PATCH', `/repos/${repo}/issues/${issue}`, {
      state: 'closed',
      state_reason: stateReason,
    });
  }
  /** A review with inline comments on the new side of the diff, pinned to `commitId`. */
  createInlinePullReview(
    repo: string,
    pull: number,
    review: { commitId: string; event: string; body: string; comments: InlineReviewComment[] },
  ) {
    return this.call<{ html_url: string }>('POST', `/repos/${repo}/pulls/${pull}/reviews`, {
      commit_id: review.commitId,
      event: review.event,
      body: review.body,
      comments: review.comments.map((c) => ({
        path: c.path,
        line: c.line,
        side: c.side,
        body: c.body,
        ...(c.startLine !== undefined ? { start_line: c.startLine, start_side: c.side } : {}),
      })),
    });
  }
  closePull(repo: string, pull: number) {
    return this.call<{ state: string }>('PATCH', `/repos/${repo}/pulls/${pull}`, {
      state: 'closed',
    });
  }

  /** Workflow runs GitHub holds for approval at one commit (#132 v2). */
  heldRuns(repo: string, headSha: string) {
    return this.call<{
      workflow_runs?: {
        id: number;
        head_sha: string;
        event: string;
        status: string;
        conclusion: string | null;
      }[];
    }>('GET', heldRunsAt(repo, headSha));
  }

  approveRun(repo: string, runId: number) {
    return this.call<unknown>('POST', `/repos/${repo}/actions/runs/${String(runId)}/approve`);
  }

  /**
   * One GraphQL call. GitHub answers errors with 200 and an `errors` list: that throws too, with
   * the first error's type only (its message can quote the request).
   */
  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const r = await this.call<{ data?: T | null; errors?: { type?: unknown }[] }>(
      'POST',
      '/graphql',
      { query, variables },
    );
    if (r.errors !== undefined && r.errors.length > 0) {
      const type = r.errors[0]?.type;
      throw new GitHubApiError(
        422,
        '/graphql',
        typeof type === 'string' ? type.slice(0, 40) : 'graphql error',
      );
    }
    if (r.data === undefined || r.data === null)
      throw new GitHubApiError(502, '/graphql', 'no data');
    return r.data;
  }

  /** The default branch's name and head commit (#133). */
  async defaultBranchHead(repo: string): Promise<{ name: string; oid: string }> {
    const [owner, name] = repo.split('/');
    const d = await this.graphql<{
      repository: { defaultBranchRef: { name: string; target: { oid: string } } | null } | null;
    }>(
      'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{name target{oid}}}}',
      { owner, name },
    );
    const ref = d.repository?.defaultBranchRef;
    if (!ref || typeof ref.name !== 'string' || !/^[0-9a-f]{40}$/.test(ref.target.oid))
      throw new GitHubApiError(502, '/graphql', 'no default branch');
    return { name: ref.name, oid: ref.target.oid };
  }

  /**
   * At commit `oid`, the entries of each directory in `dirs` ('' is the root) and each file in
   * `files` as text, in one GraphQL call (#133). A path that does not exist there is null.
   */
  async treeAt(
    repo: string,
    oid: string,
    dirs: readonly string[],
    files: readonly string[],
  ): Promise<{
    dirs: (TreeEntry[] | null)[];
    files: (FileBlob | null)[];
  }> {
    const [owner, name] = repo.split('/');
    const vars: Record<string, unknown> = { owner, name, oid };
    const parts: string[] = [];
    const decl: string[] = ['$owner:String!', '$name:String!', '$oid:GitObjectID!'];
    dirs.forEach((dir, i) => {
      if (dir === '') {
        parts.push(`d${i}:object(oid:$oid){...on Commit{tree{entries{name mode type}}}}`);
        return;
      }
      decl.push(`$d${i}:String!`);
      vars[`d${i}`] = `${oid}:${dir}`;
      parts.push(`d${i}:object(expression:$d${i}){...on Tree{entries{name mode type}}}`);
    });
    files.forEach((file, i) => {
      decl.push(`$f${i}:String!`);
      vars[`f${i}`] = `${oid}:${file}`;
      parts.push(`f${i}:object(expression:$f${i}){...on Blob{text isBinary isTruncated byteSize}}`);
    });
    const d = await this.graphql<{ repository: Record<string, unknown> | null }>(
      `query(${decl.join(',')}){repository(owner:$owner,name:$name){${parts.join(' ')}}}`,
      vars,
    );
    const repoData = d.repository ?? {};
    const entriesOf = (v: unknown): TreeEntry[] | null => {
      const o = v as { entries?: unknown; tree?: { entries?: unknown } } | null | undefined;
      const list = o?.entries ?? o?.tree?.entries;
      return Array.isArray(list) ? (list as TreeEntry[]) : null;
    };
    return {
      dirs: dirs.map((_, i) => entriesOf(repoData[`d${i}`])),
      files: files.map((_, i) => {
        const b = repoData[`f${i}`] as FileBlob | null | undefined;
        return b && typeof b === 'object' && 'isBinary' in b ? b : null;
      }),
    };
  }

  /**
   * Head refs of the repository's open pull requests whose head branch is in the repository itself,
   * at most `MAX_OPEN_PULL_PAGES` pages. A fork's pull request is not counted: anyone can open one
   * from a branch of the same name (review round 1 of #133).
   */
  async openPullHeads(repo: string): Promise<string[]> {
    const out: string[] = [];
    for (let page = 1; page <= MAX_OPEN_PULL_PAGES; page++) {
      const list = await this.call<
        { head?: { ref?: unknown; repo?: { full_name?: unknown } | null } }[]
      >('GET', `/repos/${repo}/pulls?state=open&per_page=100&page=${String(page)}`);
      if (!Array.isArray(list)) throw new GitHubApiError(502, `/repos/${repo}/pulls`, 'bad shape');
      for (const p of list)
        if (typeof p.head?.ref === 'string' && p.head.repo?.full_name === repo)
          out.push(p.head.ref);
      if (list.length < 100) return out;
    }
    // More open pull requests than we page through: unknown, so the caller must refuse.
    throw new GitHubApiError(422, `/repos/${repo}/pulls`, 'too many open pull requests');
  }

  createBranch(repo: string, branch: string, oid: string) {
    return this.call<unknown>('POST', `/repos/${repo}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: oid,
    });
  }

  deleteBranch(repo: string, branch: string) {
    return this.call<unknown>('DELETE', `/repos/${repo}/git/refs/heads/${branch}`);
  }

  /**
   * One commit with every file, on `branch`, only if its head is still `expectedHeadOid`.
   * `createCommitOnBranch` writes regular files only: no mode, so no symlink or executable.
   */
  async commitFiles(
    repo: string,
    branch: string,
    expectedHeadOid: string,
    message: { headline: string; body: string },
    files: readonly { path: string; content: string }[],
  ): Promise<{ oid: string }> {
    const d = await this.graphql<{
      createCommitOnBranch: { commit: { oid: string } | null } | null;
    }>(
      'mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}',
      {
        input: {
          branch: { repositoryNameWithOwner: repo, branchName: branch },
          message,
          expectedHeadOid,
          fileChanges: {
            additions: files.map((f) => ({ path: f.path, contents: base64Utf8(f.content) })),
          },
        },
      },
    );
    const commit = d.createCommitOnBranch?.commit;
    if (!commit) throw new GitHubApiError(502, '/graphql', 'no commit');
    return commit;
  }

  /** Opens a pull request. Always a draft: there is no parameter for it (ADR 0029). */
  createDraftPull(repo: string, pull: { title: string; head: string; base: string; body: string }) {
    return this.call<{ html_url: string; draft?: boolean }>('POST', `/repos/${repo}/pulls`, {
      title: pull.title,
      head: pull.head,
      base: pull.base,
      body: pull.body,
      draft: true,
    });
  }
}

/** One entry of a git tree as GraphQL returns it; `mode` is the octal git mode as a number. */
export interface TreeEntry {
  name: string;
  mode: number;
  type: string;
}

export interface FileBlob {
  text: string | null;
  isBinary: boolean;
  isTruncated: boolean;
  byteSize: number;
}

/** Open pull requests read at most 100 at a time, this many pages. */
export const MAX_OPEN_PULL_PAGES = 5;

function base64Utf8(text: string): string {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * What the broker decided before running `pr.draft.create` (#133): the branch to create, and the
 * default branch head every file was checked against, which the commit must still sit on.
 */
export interface DraftContext {
  branch: string;
  baseBranch: string;
  baseOid: string;
  /** The commit message's trailer block (`commitTrailers`). */
  commitTrailers: string;
}

/** Held runs approved per action at most: a pull request has a handful of workflows. */
export const MAX_RUNS_APPROVED = 20;

/** Executes one already-authorised action. `decorate` appends trailers to any text body. */
export async function executeAction(
  api: GitHubRest,
  action: BrokerAction,
  decorate: (body: string) => string,
  /** Set by the broker for `pr.draft.create` only, after its checks (`draftProblem`). */
  draft?: DraftContext,
): Promise<{ githubUrl?: string }> {
  switch (action.type) {
    case 'issue.comment': {
      const r = await api.createIssueComment(action.repo, action.issue, decorate(action.body));
      return { githubUrl: r.html_url };
    }
    case 'issue.label.add':
      await api.addLabels(action.repo, action.issue, action.labels);
      return {};
    case 'issue.label.remove':
      await api.removeLabels(action.repo, action.issue, action.labels);
      return {};
    case 'issue.assign': {
      const r = await api.addAssignees(action.repo, action.issue, action.assignees);
      const now = new Set((r.assignees ?? []).map((a) => a.login?.toLowerCase()));
      // A login that cannot be assigned (no access, blocked) is silently left out by GitHub.
      const missing = action.assignees.filter((l) => !now.has(l.toLowerCase()));
      if (missing.length)
        throw new GitHubApiError(
          422,
          `/repos/${action.repo}/issues/${action.issue}/assignees`,
          'GitHub did not assign the requested login',
        );
      return {};
    }
    case 'issue.unassign': {
      const r = await api.removeAssignees(action.repo, action.issue, action.assignees);
      const left = new Set((r.assignees ?? []).map((a) => a.login?.toLowerCase()));
      if (action.assignees.some((l) => left.has(l.toLowerCase())))
        throw new GitHubApiError(
          422,
          `/repos/${action.repo}/issues/${action.issue}/assignees`,
          'GitHub did not remove the requested login',
        );
      return {};
    }
    case 'issue.close': {
      // Comment first, as for pr.close: an issue is never closed without its signed reason.
      const r = await api.createIssueComment(action.repo, action.issue, decorate(action.body));
      await api.closeIssue(action.repo, action.issue, action.stateReason);
      return { githubUrl: r.html_url };
    }
    // Retired: no agent ever used them and no policy granted them, and `pr.review` could approve a
    // pull request. The variants stay in the schema only so that an old audit record still parses;
    // they cannot be executed, whatever a policy says.
    case 'pr.comment':
    case 'pr.review':
      throw new Error(`action ${action.type} is retired and cannot be executed`);
    case 'pr.review.inline': {
      // Trailers go on the review body; each inline comment gets a fixed marker instead.
      const r = await api.createInlinePullReview(action.repo, action.pull, {
        commitId: action.commitId,
        event: action.event,
        body: decorate(action.body),
        comments: action.comments.map((c) => ({ ...c, body: INLINE_COMMENT_MARKER + c.body })),
      });
      return { githubUrl: r.html_url };
    }
    case 'pr.review.approve': {
      // The same review endpoint, APPROVE with no inline comments, pinned to the commit the broker
      // checked is still the head (ADR 0033).
      const r = await api.createInlinePullReview(action.repo, action.pull, {
        commitId: action.commitId,
        event: 'APPROVE',
        body: decorate(action.body),
        comments: [],
      });
      return { githubUrl: r.html_url };
    }
    case 'pr.close': {
      // Comment first: a pull request is never closed without its signed reason. If the close
      // then fails, the broker reports github_error and the comment explains a close to come.
      const r = await api.createIssueComment(action.repo, action.pull, decorate(action.body));
      await api.closePull(action.repo, action.pull);
      return { githubUrl: r.html_url };
    }
    case 'pr.ci.approve': {
      // The broker checked the head and the Markdown-only files before this runs (act.ts). Only
      // pull_request runs held at that exact commit are approved. GitHub reports a held run as
      // status `completed` with conclusion `action_required`.
      const { workflow_runs: runs = [] } = await api.heldRuns(action.repo, action.headSha);
      const held = runs
        .filter(
          (r) =>
            r.head_sha === action.headSha &&
            r.conclusion === 'action_required' &&
            r.event === 'pull_request',
        )
        .slice(0, MAX_RUNS_APPROVED);
      if (held.length === 0)
        throw new GitHubApiError(
          422,
          heldRunsAt(action.repo, action.headSha),
          'no held pull_request run at that head',
        );
      for (const r of held) await api.approveRun(action.repo, r.id);
      return { githubUrl: `https://github.com/${action.repo}/pull/${String(action.pull)}/checks` };
    }
    case 'pr.draft.create': {
      // The broker checked every path, size and existing file against `draft.baseOid` first.
      if (draft === undefined) throw new Error('pr.draft.create runs only after the draft checks');
      await api.createBranch(action.repo, draft.branch, draft.baseOid);
      // From here the branch exists: any failure deletes it, so nothing half-made stays behind.
      try {
        await api.commitFiles(
          action.repo,
          draft.branch,
          draft.baseOid,
          { headline: action.title, body: draft.commitTrailers },
          action.files,
        );
        const pr = await api.createDraftPull(action.repo, {
          title: action.title,
          head: draft.branch,
          base: draft.baseBranch,
          body: decorate(action.body),
        });
        // Never a ready pull request: deleting the branch below closes one GitHub opened as ready.
        if (pr.draft !== true)
          throw new GitHubApiError(422, `/repos/${action.repo}/pulls`, 'not opened as a draft');
        return { githubUrl: pr.html_url };
      } catch (err) {
        try {
          await api.deleteBranch(action.repo, draft.branch);
        } catch {
          // The original error is what the caller reports; a left branch has no pull request.
        }
        throw err;
      }
    }
  }
}
