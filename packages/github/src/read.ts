import { CHEATSHEET_SEARCH_PAGE, type BrokerReadRequest } from '@custodes/schema';
import { GITHUB_API, githubHeaders, unboundFetch } from './http.js';
import type { GitHubIdentity } from './identity.js';

/** Builds the GitHub API path for an allow-listed read. Pure; the only place paths are formed. */
export function buildReadPath(
  req: Pick<
    BrokerReadRequest,
    'repo' | 'resource' | 'query' | 'number' | 'file' | 'path' | 'ref' | 'search'
  >,
): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query)) if (v !== undefined) q.set(k, String(v));
  const qs = q.toString();
  switch (req.resource) {
    case 'issues':
      return `/repos/${req.repo}/issues${qs ? `?${qs}` : ''}`;
    case 'labels':
      return `/repos/${req.repo}/labels?per_page=${req.query.per_page ?? 100}`;
    case 'cheatsheets':
      return `/repos/${req.repo}/contents/cheatsheets`;
    case 'issue':
      return `/repos/${req.repo}/issues/${required(req.number)}`;
    case 'timeline':
    case 'comments':
    case 'pull_files':
    case 'pull_reviews':
    case 'pull_review_comments':
      return `${numberedBase(req.resource, req.repo, required(req.number))}?${paging(req.query)}`;
    case 'cheatsheet':
      return `/repos/${req.repo}/contents/cheatsheets/${encodeURIComponent(required(req.file))}`;
    case 'pulls':
      return `/repos/${req.repo}/pulls?${pullsQuery(req.query)}`;
    // pull_compare and pull_runs take two steps (#132 v2): the broker reads the pull request for its
    // head first, then calls compareAfter / heldRunsAt with that head, never a head the caller gave.
    case 'pull':
    case 'pull_compare':
    case 'pull_runs':
      return `/repos/${req.repo}/pulls/${required(req.number)}`;
    case 'cheatsheet_search': {
      // The qualifiers come from the request's checked repo, never from the caller's words.
      const s = new URLSearchParams({
        q: `${required(req.search)} repo:${req.repo} path:cheatsheets`,
        per_page: String(
          Math.min(req.query.per_page ?? CHEATSHEET_SEARCH_PAGE, CHEATSHEET_SEARCH_PAGE),
        ),
        page: String(req.query.page ?? 1),
      });
      return `/search/code?${s.toString()}`;
    }
    case 'pull_file_at_ref': {
      const path = required(req.path).split('/').map(encodeURIComponent).join('/');
      return `/repos/${req.repo}/contents/${path}?ref=${required(req.ref)}`;
    }
  }
}

function numberedBase(
  resource: 'timeline' | 'comments' | 'pull_files' | 'pull_reviews' | 'pull_review_comments',
  repo: string,
  n: number,
) {
  if (resource === 'pull_files') return `/repos/${repo}/pulls/${n}/files`;
  if (resource === 'pull_reviews') return `/repos/${repo}/pulls/${n}/reviews`;
  if (resource === 'pull_review_comments') return `/repos/${repo}/pulls/${n}/comments`;
  return `/repos/${repo}/issues/${n}/${resource}`;
}

/** Only paging is honoured on numbered resources; other query fields are ignored. */
function paging(query: BrokerReadRequest['query']): string {
  return `per_page=${query.per_page ?? 100}&page=${query.page ?? 1}`;
}

/** The pulls endpoint has no `since` or `labels` filter; GitHub would ignore them, so we drop them. */
function pullsQuery(query: BrokerReadRequest['query']): string {
  const q = new URLSearchParams({ state: query.state ?? 'open' });
  if (query.sort !== undefined)
    q.set('sort', query.sort === 'comments' ? 'popularity' : query.sort);
  if (query.direction !== undefined) q.set('direction', query.direction);
  q.set('per_page', String(query.per_page ?? 100));
  q.set('page', String(query.page ?? 1));
  return q.toString();
}

function required<T>(v: T | undefined): T {
  // BrokerReadRequest validation guarantees presence; this guards direct callers.
  if (v === undefined) throw new Error('read request is missing a required field');
  return v;
}

export type ReadResult =
  { ok: true; data: unknown } | { ok: false; status: number; rateLimited: boolean };

/** GET-only GitHub client used by the broker for agent reads. There is no write method. */
export class GitHubReadClient {
  constructor(
    private readonly identity: GitHubIdentity,
    private readonly fetchImpl: typeof fetch = unboundFetch,
  ) {}

  async get(path: string): Promise<ReadResult> {
    const res = await this.fetchImpl(`${GITHUB_API}${path}`, {
      method: 'GET',
      headers: await githubHeaders(this.identity),
      // A transferred issue or renamed repository answers 301; following it would read outside
      // the agent's read policy. A 3xx is not `ok`, so the read fails closed (CI review of #165).
      redirect: 'manual',
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        rateLimited: res.headers.get('x-ratelimit-remaining') === '0',
      };
    }
    return { ok: true, data: await res.json() };
  }
}

/** Second step of `pull_compare`: what changed from `base` to the head the broker read. */
export function compareAfter(repo: string, base: string, head: string): string {
  return `/repos/${repo}/compare/${base}...${head}`;
}

/**
 * Second step of `pull_runs`: every workflow run at the head the broker read, so the agent sees CI
 * results as well as held runs (operator decision 2026-12-01, #132). Newest first, one page.
 */
export function runsAt(repo: string, head: string): string {
  return `/repos/${repo}/actions/runs?head_sha=${head}&per_page=100`;
}

/** The runs GitHub holds for approval at one commit: what `pr.ci.approve` approves, nothing else. */
export function heldRunsAt(repo: string, head: string): string {
  return `/repos/${repo}/actions/runs?head_sha=${head}&status=action_required&per_page=100`;
}
