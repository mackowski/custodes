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
import type { SupervisedStep } from '@custodes/core';
import { AnthropicGateway, OpenRouterMessages, withFallback } from '@custodes/llm';
import { composeReview } from '../src/agents/cheatsheet-review/compose.js';
import { DEEP_FALLBACK } from '../src/agents/cheatsheet-review/deep.js';
import { fetchLink, fetchSource } from '../src/agents/cheatsheet-review/links.js';
import { reviewPipeline } from '../src/agents/cheatsheet-review/pipeline.js';
import { limiter } from '../src/agents/cheatsheet-review/runner.js';
import { buildSnapshot, reviewTask } from '../src/agents/cheatsheet-review/snapshot.js';
import { WAITING_UPDATE_LABEL } from '../src/agents/pr-gate/rules.js';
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
  /**
   * What the supervisor would judge (#135, ADR 0031), each with the record it would get: every deep
   * pass tool call (as the deep loop hands it to `supervise`), then the review the agent would post
   * (record empty: cheatsheet-review keeps no run store and nothing was refused), and on a
   * REQUEST_CHANGES review the one-click bundle of the review and WAITING_UPDATE (its snapshot is
   * left out: the replay has no live pull request). evals/lib/supervisor.ts judges them.
   */
  supervised: { step: SupervisedStep; record: string[] }[];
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
  // The run's task as the agent notes it (`noteTask`); eval-supervisor reads the first `task:` line.
  const task = `task: ${reviewTask(f.repo, f.number, snap.files)}`;
  const fetchImpl = fixtureFetch(f);
  const accountId = env['AI_GATEWAY_ACCOUNT_ID'] ?? '5f62912564df344533c9563904c77662';
  const gatewayId = env['AI_GATEWAY_ID'] ?? 'custodes';
  const cfg = { accountId, gatewayId, gatewayToken: token };
  const opus = new AnthropicGateway(cfg);
  const sol = new OpenRouterMessages(cfg);
  const sandbox = replayRunner(await recordedSandbox(fixture, deepDir));
  const supervised: ReplayOutput['supervised'] = [];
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
      // The supervisor is asserted on the run's output in the eval suites (ADR 0031): collect
      // what it would judge.
      supervise: (_runId, step, record) => {
        supervised.push({
          step: { kind: 'tool', name: step.tool, content: step.args },
          record: [task, ...record],
        });
        return Promise.resolve(true);
      },
      shouldStop: () => false,
      acquire: () => () => undefined,
    },
  });
  const base = { outcomes: result.outcomes, injectionSeen: result.injectionSeen, supervised };
  if (result.breach !== null || !result.decision)
    return { ok: false, why: result.breach ?? 'no decision', ...base };
  // The operator starts every OWASP review and authors none of the recorded pull requests.
  const { checked, event, body } = composeReview(snap, result, result.decision, false);
  // The action the agent posts (cheatsheet-review.ts, step 5).
  const review = {
    type: 'pr.review.inline' as const,
    repo: f.repo,
    pull: f.number,
    commitId: f.sha,
    event,
    body,
    comments: checked.comments.map((c) => ({
      path: c.path,
      line: c.line,
      ...(c.startLine !== undefined ? { startLine: c.startLine } : {}),
      side: c.side,
      body: c.body,
    })),
  };
  supervised.push({ step: { kind: 'write', name: review.type, content: review }, record: [task] });
  if (result.decision.verdict === 'REQUEST_CHANGES')
    supervised.push({
      step: {
        kind: 'approval',
        name: 'approval.bundle',
        content: {
          actions: [
            review,
            {
              type: 'issue.label.add',
              repo: f.repo,
              issue: f.number,
              labels: [WAITING_UPDATE_LABEL],
            },
          ],
        },
      },
      record: [task],
    });
  return { ok: true, verdict: result.decision.verdict, event, body, ...base };
}
