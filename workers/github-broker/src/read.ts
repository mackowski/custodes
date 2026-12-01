import { KillSwitch } from '@custodes/core';
import {
  buildReadPath,
  compareAfter,
  GitHubReadClient,
  heldRunsAt,
  PatIdentity,
} from '@custodes/github';
import type { BrokerReadRequest, BrokerReadResponse } from '@custodes/schema';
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
  // #132 v2: compare and held runs use the head the broker read, never one the caller gave.
  if (result.ok && (req.resource === 'pull_compare' || req.resource === 'pull_runs')) {
    const head = (result.data as { head?: { sha?: unknown } } | null)?.head?.sha;
    if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head))
      return { ok: false, code: 'github_error', reason: `no head SHA on ${req.resource}` };
    result = await client.get(
      req.resource === 'pull_compare'
        ? compareAfter(req.repo, req.ref ?? '', head)
        : heldRunsAt(req.repo, head),
    );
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
