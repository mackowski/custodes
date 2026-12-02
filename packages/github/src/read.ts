import { CHEATSHEET_SEARCH_PAGE, FAILED_LOG_CHARS, type BrokerReadRequest } from '@custodes/schema';
import { GITHUB_API, githubHeaders, unboundFetch } from './http.js';
import type { GitHubIdentity } from './identity.js';

/** Builds the GitHub API path for an allow-listed read. Pure; the only place paths are formed. */
export function buildReadPath(
  req: Pick<
    BrokerReadRequest,
    'repo' | 'resource' | 'query' | 'number' | 'file' | 'path' | 'ref' | 'search' | 'index'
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
    // head first, then calls compareAfter / runsAt with that head, never a head the caller gave.
    // pull_failed_logs takes three (#161): head, runs at it, then jobs and logs (failedJobs below).
    case 'pull':
    case 'pull_compare':
    case 'pull_runs':
    case 'pull_failed_logs':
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
    case 'repo_index':
      return `/repos/${req.repo}/contents/${encodeURIComponent(required(req.index))}`;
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

  /**
   * A job log (#161). GitHub answers the API call with a redirect to a short-lived signed URL on its
   * log storage; that URL is followed only on the hosts GitHub uses for logs, without the token, and
   * at most `LOG_READ_BYTES` are read, keeping the end, where the errors are.
   */
  async getLog(path: string): Promise<{ ok: true; text: string } | { ok: false; status: number }> {
    const res = await this.fetchImpl(`${GITHUB_API}${path}`, {
      method: 'GET',
      headers: await githubHeaders(this.identity),
      redirect: 'manual',
    });
    if (res.ok) return { ok: true, text: await readTail(res) };
    const location = res.headers.get('location');
    if (res.status < 300 || res.status > 399 || !location || !isLogHost(location))
      return { ok: false, status: res.status };
    const blob = await this.fetchImpl(location, { method: 'GET', redirect: 'manual' });
    if (!blob.ok) return { ok: false, status: blob.status };
    return { ok: true, text: await readTail(blob) };
  }
}

/** Bytes of a job log read at most, and kept from its end (#161). */
export const LOG_READ_BYTES = 20 * 1024 * 1024;
const LOG_KEEP_BYTES = 512 * 1024;

/** The hosts GitHub serves job logs from after the API's redirect (#161). https only. */
export function isLogHost(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return (
    u.protocol === 'https:' &&
    u.port === '' &&
    (/^(?:[a-z0-9-]+\.)*actions\.githubusercontent\.com$/.test(u.hostname) ||
      /^productionresultssa\d{1,3}\.blob\.core\.windows\.net$/.test(u.hostname))
  );
}

/** Reads a body up to `LOG_READ_BYTES`, keeping only the last `LOG_KEEP_BYTES`. */
async function readTail(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  let kept: Uint8Array[] = [];
  let keptBytes = 0;
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    kept.push(value);
    keptBytes += value.byteLength;
    total += value.byteLength;
    while (kept.length > 1 && keptBytes - (kept[0]?.byteLength ?? 0) >= LOG_KEEP_BYTES) {
      keptBytes -= kept[0]?.byteLength ?? 0;
      kept = kept.slice(1);
    }
    if (total >= LOG_READ_BYTES) {
      await reader.cancel();
      break;
    }
  }
  const all = new Uint8Array(keptBytes);
  let at = 0;
  for (const c of kept) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all.subarray(Math.max(0, keptBytes - LOG_KEEP_BYTES)));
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

/** Third step of `pull_failed_logs`: the jobs of one run, latest attempt only. */
export function jobsOf(repo: string, runId: number): string {
  return `/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`;
}

/** The log of one job; GitHub answers with a redirect to its log storage (`getLog`). */
export function jobLog(repo: string, jobId: number): string {
  return `/repos/${repo}/actions/jobs/${jobId}/logs`;
}

interface RunLike {
  id: number;
  workflow_id: number;
  name?: string | null;
  conclusion?: string | null;
  created_at?: string;
  run_attempt?: number;
}

/**
 * The runs that count for CI at a head (#161, operator decision 2026-12-02): the latest run of each
 * workflow, grouped by `workflow_id` (a run's name is contributor text), when it failed or timed out.
 */
export function latestFailedRuns(runs: readonly RunLike[]): RunLike[] {
  const latest = new Map<number, RunLike>();
  for (const r of runs) {
    const seen = latest.get(r.workflow_id);
    if (!seen || newer(r, seen)) latest.set(r.workflow_id, r);
  }
  return [...latest.values()].filter(
    (r) => r.conclusion === 'failure' || r.conclusion === 'timed_out',
  );
}

const newer = (a: RunLike, b: RunLike): boolean =>
  (a.created_at ?? '') !== (b.created_at ?? '')
    ? (a.created_at ?? '') > (b.created_at ?? '')
    : a.id > b.id;

// eslint-disable-next-line no-control-regex -- colour codes are what this removes
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

/**
 * The part of a job log that explains the failure (#161): from the start of the step that printed
 * the first `##[error]` to the last `##[error]`, without timestamps or colour codes, at most `max`
 * characters from its end. A log with no error marker gives its last `max` characters. The post-job
 * cleanup that ends every log is never the answer (recorded on OWASP PR 3038).
 */
export function logExcerpt(log: string, max: number = FAILED_LOG_CHARS): string {
  const lines = log
    .replace(ANSI, '')
    .split(/\r?\n/)
    .map((l) => l.replace(STAMP, ''));
  const first = lines.findIndex((l) => l.includes('##[error]'));
  let window = lines;
  if (first >= 0) {
    let last = first;
    for (let i = lines.length - 1; i > first; i--)
      if (lines[i]?.includes('##[error]')) {
        last = i;
        break;
      }
    let start = first;
    while (start > 0 && !lines[start]?.startsWith('##[group]Run ')) start--;
    window = lines.slice(start, last + 1);
  }
  const text = window.join('\n').trim();
  if (text.length <= max) return text;
  const cut = text.slice(text.length - max);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < max / 4 ? cut.slice(nl + 1) : cut;
}
