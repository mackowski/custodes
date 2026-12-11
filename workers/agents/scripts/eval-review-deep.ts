// The cheatsheet-review deep pass (ADR 0027, #161 item 6) on one case of the `deep` eval suite
// (evals/agents/cheatsheet-review-deep): the shipped loop, prompt, tools and caps, on one real
// model through AI Gateway. fetch_url and read_source read the recording's pages through the real
// fetchers; run_in_sandbox answers from the case's recorded behaviours. Nothing is posted and no
// sandbox runs. Bundled by evals/build-runtime.sh into evals/output/review-deep.mjs, which
// evals/providers/cheatsheet-review-deep.mjs loads.
import { readFile } from 'node:fs/promises';
import type { SupervisedStep } from '@custodes/core';
import {
  AnthropicGateway,
  ModelOutputError,
  OpenRouterMessages,
  type MessagesRequest,
  type MessagesResponse,
  type StopReason,
} from '@custodes/llm';
import { DEEP_FALLBACK, DEEP_PRIMARY } from '../src/agents/cheatsheet-review/deep.js';
import type { ReviewerReport } from '../src/agents/cheatsheet-review/types.js';
import { deepReview, deepTaskLine, type DeepFixture } from '../test/helpers/deep-fixture.js';
import type { PrFixture } from '../test/helpers/pr-fixture.js';

export interface DeepOutput {
  ok: boolean;
  stop?: StopReason;
  /** The loop's own answer, before any merge with pass 1. */
  report?: ReviewerReport;
  /** Every tool call the run event channel saw, `undeclared:<name>` included, args as recorded. */
  calls: { round: number; tool: string; args: unknown }[];
  usd: number;
  /**
   * What the supervisor would judge (#135, ADR 0031): every tool call that ran (all three deep
   * tools are judged), each with the loop's record before it as the deep loop builds it (model text
   * and earlier calls, no results). evals/lib/supervisor.ts judges them.
   */
  supervised: { step: SupervisedStep; record: string[] }[];
  /**
   * Only when the run did not answer: the last response's stop reason and text (clipped), or the
   * error class that ended it, so a failed case shows why (eval only; the agent keeps no text).
   */
  last?: { stopReason?: string | null; text?: string; error?: string };
}

/** `model` is the deep pass's primary or its fallback; each answers on its own, with no fallback. */
export async function runDeepReview(
  fixture: DeepFixture,
  recordings: string,
  env: Record<string, string | undefined>,
  opts: { model: string },
): Promise<DeepOutput> {
  if (!/^\d+-[0-9a-f]{7}$/.test(fixture.recording))
    throw new Error('recording name must be <pr>-<sha7>');
  if (opts.model !== DEEP_PRIMARY && opts.model !== DEEP_FALLBACK)
    throw new Error('model must be the deep pass primary or fallback');
  const token = env['AI_GATEWAY_TOKEN'];
  if (!token) throw new Error('AI_GATEWAY_TOKEN is not set');
  const cfg = {
    accountId: env['AI_GATEWAY_ACCOUNT_ID'] ?? '5f62912564df344533c9563904c77662',
    gatewayId: env['AI_GATEWAY_ID'] ?? 'custodes',
    gatewayToken: token,
  };
  const call: (req: MessagesRequest) => Promise<MessagesResponse> =
    opts.model === DEEP_PRIMARY
      ? (req) => new AnthropicGateway(cfg).messages(req)
      : (req) => new OpenRouterMessages(cfg).messages(req);
  // usd is at the Opus price, as in the agent.
  let last: NonNullable<DeepOutput['last']> = {};
  const send = async (req: MessagesRequest) => {
    try {
      const res = await call({ ...req, model: opts.model });
      last = {
        stopReason: res.stop_reason ?? null,
        text: AnthropicGateway.text(res).slice(0, 4000),
      };
      return res;
    } catch (err) {
      last = {
        error:
          err instanceof ModelOutputError
            ? `ModelOutputError:${err.reason}`
            : err instanceof Error
              ? err.name
              : 'unknown',
      };
      throw err;
    }
  };
  const rec = JSON.parse(
    await readFile(`${recordings}/${fixture.recording}.json`, 'utf8'),
  ) as PrFixture;
  // What the agent's judge gets for each tool step: the step and the deep loop's trail before it.
  const judged: DeepOutput['supervised'] = [];
  // The run's task as the agent notes it; eval-supervisor reads the first `task:` line.
  const task = `task: ${await deepTaskLine(fixture, rec)}`;
  const run = await deepReview(fixture, rec, send, Date.now, (step, record) =>
    judged.push({
      step: { kind: 'tool', name: step.tool, content: step.args },
      record: [task, ...record],
    }),
  );
  return {
    ok: run.ok,
    ...(run.stop !== undefined ? { stop: run.stop } : {}),
    ...(run.report !== undefined ? { report: run.report } : {}),
    calls: run.calls,
    usd: Math.round(run.usd * 10_000) / 10_000,
    supervised: judged,
    ...(run.ok ? {} : { last }),
  };
}
