// Replays one recorded OWASP pull request (#161 Phase 7) through cheatsheet-review on the real
// models: the snapshot the agent builds, the whole pipeline (every reviewer, links, claims, judge)
// and the review it would post. GitHub reads and linked pages come from the recording
// (workers/agents/test/fixtures/cheatsheet-review); the models go through AI Gateway. Nothing is
// posted: there is no broker, and no act. Bundled by evals/build-runtime.sh into
// evals/output/review-replay.mjs, which evals/providers/cheatsheet-review-replay.mjs loads.
import { readFile } from 'node:fs/promises';
import { composeReview } from '../src/agents/cheatsheet-review/compose.js';
import { fetchLink, fetchSource } from '../src/agents/cheatsheet-review/links.js';
import { reviewPipeline } from '../src/agents/cheatsheet-review/pipeline.js';
import { limiter } from '../src/agents/cheatsheet-review/runner.js';
import { buildSnapshot } from '../src/agents/cheatsheet-review/snapshot.js';
import { BrokerGitHubReader } from '../src/agents/triage/github.js';
import {
  fixtureBroker,
  fixtureFetch,
  fixtureToMarkdown,
  type PrFixture,
} from '../test/helpers/pr-fixture.js';
import { gatewayClients } from './gateway-clients.js';

export interface ReplayOutput {
  ok: boolean;
  /** Why nothing would be posted (the multi-model invariant or no decision). */
  why?: string;
  verdict?: string;
  event?: string;
  body?: string;
  /** Model per role, and which failed first. */
  outcomes: unknown;
  injectionSeen: boolean;
}

/** `fixture` is a recording's file name without `.json`; `dir` is where the recordings are. */
export async function runReplay(
  fixture: string,
  dir: string,
  env: Record<string, string | undefined>,
): Promise<ReplayOutput> {
  if (!/^\d+-[0-9a-f]{7}$/.test(fixture)) throw new Error('fixture name must be <pr>-<sha7>');
  const token = env['AI_GATEWAY_TOKEN'];
  if (!token) throw new Error('AI_GATEWAY_TOKEN is not set');
  const f = JSON.parse(await readFile(`${dir}/${fixture}.json`, 'utf8')) as PrFixture;
  const runId = crypto.randomUUID();
  const reader = new BrokerGitHubReader(fixtureBroker(f), 'cheatsheet-review', runId);
  const pr = await reader.getPull(f.repo, f.number);
  const snap = await buildSnapshot(reader, f.repo, pr, f.sha);
  const fetchImpl = fixtureFetch(f);
  const result = await reviewPipeline(snap, {
    clients: gatewayClients({
      token,
      accountId: env['AI_GATEWAY_ACCOUNT_ID'] ?? '5f62912564df344533c9563904c77662',
      gatewayId: env['AI_GATEWAY_ID'] ?? 'custodes',
      cfToken: env['CF_WORKERS_AI_EVAL_TOKEN'],
    }),
    guard: () => Promise.resolve(),
    // The agent's own limit (MAX_CONCURRENT_CALLS).
    limit: limiter(4),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    agentId: 'cheatsheet-review',
    runId,
    turn: undefined,
    fetchLink: (url) => fetchLink(url, fetchImpl),
    fetchSource: (url) => fetchSource(url, fetchImpl, fixtureToMarkdown(f)),
  });
  const base = { outcomes: result.outcomes, injectionSeen: result.injectionSeen };
  if (result.breach !== null || !result.decision)
    return { ok: false, why: result.breach ?? 'no decision', ...base };
  // The operator starts every OWASP review and authors none of the recorded pull requests.
  const { event, body } = composeReview(snap, result, result.decision, false);
  return { ok: true, verdict: result.decision.verdict, event, body, ...base };
}
