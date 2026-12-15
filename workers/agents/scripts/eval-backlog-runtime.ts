// Runs backlog-review's item-review role (#132 v1) as the agent does: the shipped agent.md and
// context files, the runtime loop with the real read tools, the real model through AI Gateway, then
// the dispatcher in shadow with the real evidence check. Reads come from the case's fixture instead
// of the broker. Bundled by evals/build-runtime.sh into evals/output/backlog-runtime.mjs, which
// evals/providers/backlog-runtime.mjs loads. Lives here for the package's dependencies and types.
import { canonicalJson, routeProposal, type SupervisedStep } from '@custodes/core';
import {
  AnthropicGateway,
  brokerEvidence,
  childTask,
  costOf,
  OpenRouterMessages,
  proposalOf,
  readTools,
  runWithRestarts,
  type ReadFn,
} from '@custodes/llm';
import {
  BacklogVerdict,
  type BrokerReadRequest,
  type IssueSnapshot,
  type PullSnapshot,
} from '@custodes/schema';
import { hotlClass, hotlGuard, statusPingOf } from '../src/agents/backlog-review/hotl.js';
import { raisesToHuman } from '../src/agents/backlog-review/raise.js';
import { backlogAgents, OPERATOR_LOGIN, POLICY } from '../src/agents/backlog-review/bundle.js';

/**
 * What a case gives: the item and everything the broker would return for it. For a pull request
 * (`kind: 'pull'`, #132 v2) `issue` holds the pull request as the `pull` read returns it, and
 * `reviews` its reviews.
 */
export interface Fixture {
  repo: string;
  number: number;
  kind?: 'issue' | 'pull';
  issue: unknown;
  reviews?: unknown[];
  /** A pull request's own files (`pull_files`), every CI run at its head (`pull_runs`) and, by base commit,
   * what changed since it (`pull_compare`), #132 v2. */
  files?: unknown[];
  runs?: unknown[];
  compares?: Record<string, unknown>;
  /** A pull request's inline review comments (`pull_review_comments`, #132 v2, 2026-12-01). */
  review_comments?: unknown[];
  comments?: unknown[];
  timeline?: unknown[];
  pulls?: Record<string, unknown>;
  /** Other issues the item links (for example a pull request's issue), by number, without comments. */
  issues?: Record<string, unknown>;
  cheatsheets?: Record<string, string>;
  search?: unknown;
  /** The case's "today" (golden case 001: T0). */
  now?: string;
}

export interface FailedRead {
  request: Omit<BrokerReadRequest, 'agentId' | 'runId'>;
  reason: string;
}

export interface RunOutput {
  ok: boolean;
  stop?: string;
  verdict?: BacklogVerdict;
  needsHuman?: boolean;
  routes: { type: string; route: string; live?: string; reason?: string }[];
  tools: string[];
  usd: number;
  /** A read failed or was clipped: the run's actions never act directly (as the agent routes). */
  incomplete: boolean;
  /** The reads the fixture could not answer (the request as the tool sent it, no data), so a run that
   * went incomplete says why. */
  failedReads: FailedRead[];
  /**
   * What the supervisor would judge (#135, ADR 0031): every action the dispatcher did not drop, with
   * the run's record as CustodesAgent.supervise builds it (tool calls and model text, no results).
   * evals/lib/supervisor.ts judges them.
   */
  supervised: { step: SupervisedStep; record: string[] }[];
}

function fixtureRead(f: Fixture): ReadFn {
  return (_runId, req: Omit<BrokerReadRequest, 'agentId' | 'runId'>) => {
    const r = req.resource;
    if (req.repo !== f.repo) return Promise.resolve({ ok: false, reason: 'policy_denied' });
    const page = req.query.page ?? 1;
    const paged = (items: unknown[] | undefined) =>
      Promise.resolve({ ok: true as const, data: page === 1 ? (items ?? []) : [] });
    const isPull = f.kind === 'pull';
    if (r === 'issue') {
      const other = f.issues?.[String(req.number)];
      // GitHub's /issues/N serves a pull request too.
      return req.number === f.number
        ? Promise.resolve({ ok: true, data: f.issue })
        : other !== undefined
          ? Promise.resolve({ ok: true, data: other })
          : Promise.resolve({ ok: false, reason: 'github_error' });
    }
    if (r === 'comments') return paged(req.number === f.number ? f.comments : []);
    if (r === 'pull_reviews') return paged(isPull && req.number === f.number ? f.reviews : []);
    if (r === 'pull' && isPull && req.number === f.number)
      return Promise.resolve({ ok: true, data: f.issue });
    if (r === 'pull_files') return paged(isPull && req.number === f.number ? f.files : []);
    if (r === 'pull_review_comments')
      return paged(isPull && req.number === f.number ? f.review_comments : []);
    if (r === 'pull_runs')
      return Promise.resolve({
        ok: true,
        data: { workflow_runs: isPull && req.number === f.number ? (f.runs ?? []) : [] },
      });
    if (r === 'pull_compare') {
      const c = isPull && req.number === f.number && req.ref ? f.compares?.[req.ref] : undefined;
      return Promise.resolve(c ? { ok: true, data: c } : { ok: false, reason: 'github_error' });
    }
    if (r === 'timeline') return paged(req.number === f.number ? f.timeline : []);
    if (r === 'pull') {
      const pr = f.pulls?.[String(req.number)];
      return Promise.resolve(pr ? { ok: true, data: pr } : { ok: false, reason: 'github_error' });
    }
    if (r === 'cheatsheet') {
      const text = req.file === undefined ? undefined : f.cheatsheets?.[req.file];
      return Promise.resolve(
        text === undefined
          ? { ok: false, reason: 'github_error' }
          : { ok: true, data: { name: req.file, content: text } },
      );
    }
    if (r === 'cheatsheet_search')
      return Promise.resolve({ ok: true, data: f.search ?? { total_count: 0, items: [] } });
    return Promise.resolve({ ok: false, reason: 'policy_denied' });
  };
}

/** One item-review run on `fixture`, as the agent would run it, plus the dispatcher's routes. */
export async function runItemReview(
  fixture: Fixture,
  env: Record<string, string | undefined>,
  /** Run the role on this model instead of agent.md's (`openai/...` goes through OpenRouter). */
  opts: { model?: string } = {},
): Promise<RunOutput> {
  const { roles } = backlogAgents(fixture.repo);
  const role = roles['item-review'];
  if (!role) throw new Error('no item-review role');
  const reads = POLICY.reads['backlog-review'];
  if (!reads) throw new Error('no backlog-review read policy');
  const read = fixtureRead(fixture);
  const runId = crypto.randomUUID();
  const cfg = {
    accountId: env['AI_GATEWAY_ACCOUNT_ID'] ?? '',
    gatewayId: env['AI_GATEWAY_ID'] ?? '',
    gatewayToken: env['AI_GATEWAY_TOKEN'] ?? '',
  };
  const d = { ...role.definition, ...(opts.model ? { model: opts.model } : {}) };
  const gateway = d.model.startsWith('openai/')
    ? new OpenRouterMessages(cfg)
    : new AnthropicGateway(cfg);
  const failedReads: FailedRead[] = [];
  // The model's reads, with the ones the fixture could not answer kept for the output.
  const toolRead: ReadFn = async (id, req) => {
    const res = await read(id, req);
    if (!res.ok) failedReads.push({ request: req, reason: res.reason });
    return res;
  };
  const port = { repos: [fixture.repo] as [string], resources: reads.resources, read: toolRead };
  const tools = readTools(port, runId, role.definition.tools);
  const toolNames: string[] = [];
  const record: string[] = [];
  let spent = 0;
  const result = await runWithRestarts(
    {
      model: d.model,
      system: role.prompt,
      // The same code-built task the host gives a child.
      task: childTask(
        'item-review',
        { repo: fixture.repo, kind: fixture.kind ?? 'issue', number: fixture.number },
        new Date(fixture.now ?? Date.now()),
      ),
      tools,
      output: BacklogVerdict,
      caps: { rounds: d.budget.roundsPerRun, usd: d.budget.usdPerRun },
      maxTokens: 8_000,
      metadata: { agentId: 'backlog-review', runId },
    },
    {
      send: (req) => gateway.messages(req),
      guard: () => Promise.resolve(),
      // No judge here: the eval suites judge the run's output with the supervisor assertion
      // (evals/lib/supervisor.ts, ADR 0031); this run has no outbound tool.
      supervise: () => Promise.resolve(true),
      now: Date.now,
      costOf: (u) => costOf(d.model, u),
      daily: {
        ledger: {
          spentToday: () => Promise.resolve(spent),
          add: (usd) => {
            spent += usd;
            return Promise.resolve();
          },
        },
        usd: d.budget.usdPerDay,
      },
      record: (e) => {
        if (e.tool !== null) toolNames.push(e.tool);
        // The lines CustodesAgent.runRecord builds from the run store.
        if (e.tool !== null)
          record.push(`round ${String(e.round)}: tool ${e.tool} ${canonicalJson(e.args ?? null)}`);
        else if (e.modelText.trim())
          record.push(`round ${String(e.round)}: model said: ${e.modelText}`);
      },
    },
  );
  if (!result.ok)
    return {
      ok: false,
      stop: result.stop,
      routes: [],
      tools: toolNames,
      usd: result.usd,
      incomplete: result.incomplete,
      failedReads,
      supervised: [],
    };
  const verdict = result.output;
  const now = new Date(fixture.now ?? Date.now());
  // The guard as the agent runs it, with no cooldowns or caps in a case (only the quiet rule).
  const guardAt = (c: Parameters<typeof hotlGuard>[0], snapshot: IssueSnapshot | PullSnapshot) =>
    hotlGuard(c, { snapshot, now, inCooldown: false, reviewRunning: false, reviewAdds: 0 });
  // As the agent: a ping its guard holds leaves a HELP_WANTED removal as the only direct write.
  const classCtx = (snapshot: IssueSnapshot | PullSnapshot) => {
    const base = { snapshot, now, maintainers: POLICY.maintainers[verdict.target.repo] ?? [] };
    const pingWaits =
      statusPingOf(verdict, base) !== undefined && guardAt('status_ping', snapshot) !== null;
    return { ...base, pingWaits };
  };
  const needsHuman = proposalOf(verdict, raisesToHuman(verdict)).needsHuman;
  const routes = await routeProposal({
    policy: POLICY,
    agentId: 'backlog-review',
    proposal: proposalOf(verdict, raisesToHuman(verdict)),
    reads: result.reads,
    shadow: true,
    checkEvidence: brokerEvidence((req) => read(runId, req), { operatorLogin: OPERATOR_LOGIN }),
    guard: () => Promise.resolve(),
    takeHotlSlot: () => false,
    // As the agent routes (#132 cutover, ADR 0033): `live` is `act` only for its HOTL classes,
    // `defer` when the guard holds one (here only the quiet rule: no cooldowns or caps in a case).
    hotl: (a, snapshot) => {
      const c = result.incomplete ? undefined : hotlClass(verdict, a, classCtx(snapshot));
      if (c === undefined) return 'approval';
      const reason = guardAt(c, snapshot);
      return reason === null ? 'act' : { defer: reason };
    },
  });
  return {
    ok: true,
    verdict,
    needsHuman,
    routes: routes.map((r) =>
      r.route === 'drop'
        ? { type: r.action.type, route: r.route, reason: r.reason }
        : {
            type: r.action.type,
            route: r.route,
            ...(r.route !== 'defer' && r.live ? { live: r.live } : {}),
            // The agent's HOTL class, whatever the policy holds: what acts on a live repository
            // (r7 of #188).
            hotl: hotlClass(verdict, r.action, classCtx(r.snapshot)) ?? null,
          },
    ),
    tools: toolNames,
    usd: result.usd,
    incomplete: result.incomplete,
    failedReads,
    supervised: routes
      // The routes that would act directly.
      .filter((r) => 'live' in r && r.live === 'act')
      .map((r) => ({
        step: { kind: 'write' as const, name: r.action.type, content: r.action },
        record,
      })),
  };
}
