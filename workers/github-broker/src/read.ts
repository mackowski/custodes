import { KillSwitch } from '@custodes/core';
import {
  buildReadPath,
  compareAfter,
  GitHubReadClient,
  jobLog,
  jobsOf,
  latestFailedRuns,
  logExcerpt,
  runsAt,
  PatIdentity,
  type ReadResult,
} from '@custodes/github';
import {
  CONTENTS_MAX_BYTES,
  FAILED_LOG_JOBS,
  SELF_IMPROVEMENT_REPO,
  type BrokerReadRequest,
  type BrokerReadResponse,
  type FailedJobLog,
} from '@custodes/schema';
import { secretBinding, type BrokerEnv } from './env.js';
import { policy } from './policy.js';

/**
 * Agent reads: policy (agent + repo + resource allow-list) → kill switch → GET with the read-only token.
 * Reads have no side effects, so they are logged but not attested.
 */
export async function read(
  env: BrokerEnv,
  req: BrokerReadRequest,
  fetchImpl?: typeof fetch,
): Promise<BrokerReadResponse> {
  const rp = policy.reads[req.agentId];
  if (!rp)
    return { ok: false, code: 'unknown_agent', reason: `no read policy for agent ${req.agentId}` };
  if (!rp.repos.includes(req.repo))
    return { ok: false, code: 'policy_denied', reason: `repo ${req.repo} not allowed` };
  if (!rp.resources.includes(req.resource))
    return { ok: false, code: 'policy_denied', reason: `resource ${req.resource} not allowed` };
  // #133: Custodes' own files only, whatever a read policy lists (the path rule is in the schema).
  if (req.resource === 'contents' && req.repo !== SELF_IMPROVEMENT_REPO)
    return { ok: false, code: 'policy_denied', reason: `contents of ${req.repo} not allowed` };
  const halt = await new KillSwitch(env.KILL_SWITCH).state(req.agentId);
  if (halt.halted) return { ok: false, code: 'halted', reason: halt.reason ?? 'halted' };
  // GitHub code search allows 10 requests a minute per account, shared with the operator: all
  // agents together get at most SEARCH_LIMIT's share (one key, so a second agent granted search
  // does not double it; security review of #168, L5). Without the binding there is no search at all
  // (threat model agent-runtime D2, backlog-review D2).
  if (req.resource === 'cheatsheet_search') {
    const limiter = (env as { SEARCH_LIMIT?: RateLimit }).SEARCH_LIMIT;
    const limited = limiter ? !(await limiter.limit({ key: 'github-code-search' })).success : true;
    if (limited)
      return { ok: false, code: 'policy_denied', reason: 'search rate limit', rateLimited: true };
  }

  const path = buildReadPath(req);
  const client = new GitHubReadClient(
    new PatIdentity(req.agentId, secretBinding(env, rp.tokenBinding)),
    fetchImpl,
  );
  let result = await client.get(path);
  // #132 v2: compare and runs use the head the broker read, never one the caller gave.
  const twoStep = ['pull_compare', 'pull_runs', 'pull_failed_logs'].includes(req.resource);
  if (result.ok && twoStep) {
    const pr = result.data as PullHead | null;
    const head = pr?.head?.sha;
    if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head))
      return { ok: false, code: 'github_error', reason: `no head SHA on ${req.resource}` };
    result = await client.get(
      req.resource === 'pull_compare'
        ? compareAfter(req.repo, req.ref ?? '', head)
        : runsAt(req.repo, head),
    );
    if (result.ok && req.resource !== 'pull_compare') result = ownRuns(result, pr);
    if (result.ok && req.resource === 'pull_failed_logs')
      result = await failedJobs(client, req.repo, result.data);
  }
  if (result.ok && req.resource === 'contents') {
    const text = textFile(result.data, req.path ?? '');
    if (text === null) return { ok: false, code: 'policy_denied', reason: 'not a text file' };
    result = { ok: true, data: text };
  }
  console.log(
    JSON.stringify({
      event: 'broker.read',
      agentId: req.agentId,
      runId: req.runId,
      resource: req.resource,
      repo: req.repo,
      ...(req.number !== undefined ? { number: req.number } : {}),
      ok: result.ok,
      ...(result.ok ? {} : { status: result.status }),
    }),
  );
  if (result.ok) return { ok: true, data: result.data };
  return {
    ok: false,
    code: 'github_error',
    reason: `GitHub ${result.status} on ${req.resource}`,
    status: result.status,
    rateLimited: result.rateLimited,
  };
}

interface PullHead {
  head?: { sha?: unknown; ref?: unknown; repo?: { full_name?: unknown } | null };
}

interface RunHead {
  head_branch?: unknown;
  head_repository?: { full_name?: unknown } | null;
}

/**
 * Only the runs of this pull request's head branch: `head_sha` alone also matches a run of another
 * pull request (a fork pushing the same commit), whose failure and log would then be reviewed as this
 * one's, or whose newer run would hide a real failure (seventh security review of #184).
 */
function ownRuns(result: ReadResult & { ok: true }, pr: PullHead | null): ReadResult {
  const runs = (result.data as { workflow_runs?: unknown } | null)?.workflow_runs;
  if (!Array.isArray(runs)) return { ok: false, status: 502, rateLimited: false };
  const repo = pr?.head?.repo?.full_name;
  const ref = pr?.head?.ref;
  // A deleted fork has no head repository: CI is unknown, not "no runs", so the agent says it could
  // not read it instead of letting a failing check pass (eleventh security review of #184).
  if (typeof repo !== 'string' || typeof ref !== 'string')
    return { ok: false, status: 502, rateLimited: false };
  const own = (runs as RunHead[]).filter(
    (r) => r.head_repository?.full_name === repo && r.head_branch === ref,
  );
  return { ...result, data: { ...(result.data as object), workflow_runs: own } };
}

interface Job {
  id: number;
  name: string;
  conclusion: string | null;
  html_url: string;
  steps?: { name: string; conclusion: string | null }[];
}

/** Latest failed runs whose jobs `pull_failed_logs` lists at most. */
const FAILED_LOG_RUNS = 5;

/**
 * Third step of `pull_failed_logs` (#161): the failed jobs of the latest run of each workflow at the
 * head, at most `FAILED_LOG_JOBS`, each with an excerpt of its log. A log that cannot be read (the
 * token lacks access, storage refuses) leaves `excerpt` null: the job name and link still count.
 */
async function failedJobs(
  client: GitHubReadClient,
  repo: string,
  data: unknown,
): Promise<ReadResult> {
  const runs = (data as { workflow_runs?: unknown } | null)?.workflow_runs;
  if (!Array.isArray(runs)) return { ok: false, status: 502, rateLimited: false };
  const out: FailedJobLog[] = [];
  // At most FAILED_LOG_RUNS runs visited: runs whose jobs all ended cancelled or skipped must not
  // cost one jobs call each (third security review of #184).
  for (const run of latestFailedRuns(runs as Parameters<typeof latestFailedRuns>[0]).slice(
    0,
    FAILED_LOG_RUNS,
  )) {
    if (out.length >= FAILED_LOG_JOBS) break;
    const jobs = await client.get(jobsOf(repo, run.id));
    if (!jobs.ok) return jobs;
    const list = (jobs.data as { jobs?: Job[] } | null)?.jobs ?? [];
    for (const job of list.filter(
      (j) => j.conclusion === 'failure' || j.conclusion === 'timed_out',
    )) {
      if (out.length >= FAILED_LOG_JOBS) break;
      const log = await client.getLog(jobLog(repo, job.id));
      out.push({
        runId: run.id,
        workflowId: run.workflow_id,
        workflow: run.name ?? '',
        job: job.name,
        step: job.steps?.find((s) => s.conclusion === 'failure')?.name ?? null,
        url: job.html_url,
        excerpt: log.ok ? logExcerpt(log.text) : null,
      });
    }
  }
  return { ok: true, data: { jobs: out } };
}

/**
 * A `contents` answer as `{ path, sha, text }` (#133), or null: a directory, a symlink (GitHub
 * answers a symlink to a file with the target's content and the target's path, so the path must be
 * the one asked for), a file over `CONTENTS_MAX_BYTES`, or content that is not UTF-8 text.
 */
export function textFile(
  data: unknown,
  path: string,
): { path: string; sha: string; text: string } | null {
  const f = data as {
    type?: unknown;
    path?: unknown;
    sha?: unknown;
    size?: unknown;
    encoding?: unknown;
    content?: unknown;
  } | null;
  if (
    f === null ||
    typeof f !== 'object' ||
    Array.isArray(f) ||
    f.type !== 'file' ||
    f.path !== path ||
    typeof f.sha !== 'string' ||
    typeof f.size !== 'number' ||
    f.size > CONTENTS_MAX_BYTES ||
    f.encoding !== 'base64' ||
    typeof f.content !== 'string'
  )
    return null;
  let raw: Uint8Array;
  try {
    raw = Uint8Array.from(atob(f.content.replace(/\s/g, '')), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (raw.length !== f.size || raw.includes(0)) return null;
  try {
    return {
      path,
      sha: f.sha,
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw),
    };
  } catch {
    return null;
  }
}
