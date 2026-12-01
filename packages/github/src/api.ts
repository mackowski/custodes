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
}

/** Held runs approved per action at most: a pull request has a handful of workflows. */
export const MAX_RUNS_APPROVED = 20;

/** Executes one already-authorised action. `decorate` appends trailers to any text body. */
export async function executeAction(
  api: GitHubRest,
  action: BrokerAction,
  decorate: (body: string) => string,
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
  }
}
