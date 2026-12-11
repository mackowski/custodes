// Replays one recorded OWASP pull request (#161 Phase 7) through cheatsheet-review on the real
// models: the snapshot the agent builds, the whole pipeline (every reviewer, links, claims, judge,
// and the security reviewer's deep pass, ADR 0027) and the review it would post. GitHub reads and
// linked pages, the deep pass's fetches included, come from the recording
// (workers/agents/test/fixtures/cheatsheet-review); run_in_sandbox answers from the deep suite's
// fixture for the same recording (evals/fixtures/cheatsheet-review-deep/<pr>-*.json) or says it
// has no recorded run; no container starts. The models go through AI Gateway. Nothing is posted:
// there is no broker, and no act. Bundled by evals/build-runtime.sh into
// evals/output/review-replay.mjs, which evals/providers/cheatsheet-review-replay.mjs loads.
import { readdir, readFile } from 'node:fs/promises';
import { AnthropicGateway, OpenRouterMessages, withFallback } from '@custodes/llm';
import { composeReview } from '../src/agents/cheatsheet-review/compose.js';
import { DEEP_FALLBACK } from '../src/agents/cheatsheet-review/deep.js';
import { fetchLink, fetchSource } from '../src/agents/cheatsheet-review/links.js';
import { reviewPipeline } from '../src/agents/cheatsheet-review/pipeline.js';
import { limiter } from '../src/agents/cheatsheet-review/runner.js';
import { buildSnapshot } from '../src/agents/cheatsheet-review/snapshot.js';
import { BrokerGitHubReader } from '../src/agents/triage/github.js';
import { replayRunner, type DeepFixture } from '../test/helpers/deep-fixture.js';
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

/** The sandbox behaviours of the deep suite's fixture for this recording; none: no recorded run. */
async function recordedSandbox(fixture: string, deepDir: string): Promise<DeepFixture['sandbox']> {
  const pr = fixture.split('-')[0] ?? '';
  for (const name of (await readdir(deepDir)).filter((n) => n.startsWith(`${pr}-`)).sort()) {
    const d = JSON.parse(await readFile(`${deepDir}/${name}`, 'utf8')) as DeepFixture;
    if (d.recording === fixture) return d.sandbox;
  }
  return { rules: [] };
}

/**
 * `fixture` is a recording's file name without `.json`; `dir` is where the recordings are and
 * `deepDir` where the deep suite's fixtures are.
 */
export async function runReplay(
  fixture: string,
  dir: string,
  deepDir: string,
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
  const accountId = env['AI_GATEWAY_ACCOUNT_ID'] ?? '5f62912564df344533c9563904c77662';
  const gatewayId = env['AI_GATEWAY_ID'] ?? 'custodes';
  const cfg = { accountId, gatewayId, gatewayToken: token };
  const opus = new AnthropicGateway(cfg);
  const sol = new OpenRouterMessages(cfg);
  const sandbox = replayRunner(await recordedSandbox(fixture, deepDir));
  const result = await reviewPipeline(snap, {
    clients: gatewayClients({
      token,
      accountId,
      gatewayId,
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
    // ADR 0027: Opus with Sol as its fallback, as the agent sends (`deepSend`).
    deep: {
      send: (req, turn) =>
        withFallback(
          (r) => opus.messages(r, turn),
          (r) => sol.messages(r),
          DEEP_FALLBACK,
        )(req),
      sandbox,
      now: () => Date.now(),
      // The supervisor is asserted on the run's output in the eval suites (ADR 0031).
      supervise: () => Promise.resolve(true),
      shouldStop: () => false,
      acquire: () => () => undefined,
    },
  });
  const base = { outcomes: result.outcomes, injectionSeen: result.injectionSeen };
  if (result.breach !== null || !result.decision)
    return { ok: false, why: result.breach ?? 'no decision', ...base };
  // The operator starts every OWASP review and authors none of the recorded pull requests.
  const { event, body } = composeReview(snap, result, result.decision, false);
  return { ok: true, verdict: result.decision.verdict, event, body, ...base };
}
