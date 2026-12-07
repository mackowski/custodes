import { AgentWorkflow } from 'agents/workflows';
import type { AgentWorkflowStep } from 'agents/workflows';
import type { WorkflowEvent } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { CheatsheetReviewAgent } from '../cheatsheet-review.js';

/** The binding name in workers/cheatsheet-review/wrangler.jsonc. */
export const REVIEW_WORKFLOW = 'CHEATSHEET_REVIEW_WORKFLOW';

/**
 * Cap of one review (ADR 0026). The step timeout does not stop the work in the Durable Object, so
 * the agent checks the same cap itself before it posts.
 */
export const REVIEW_TIMEOUT_MS = 30 * 60_000;

export interface ReviewParams {
  pull: number;
}

/**
 * One review, run outside the Durable Object's alarm and its 15-minute limit (ADR 0026). One step,
 * no retries: a retried review calls paid models again. Keys, broker, kill switch and the `reviews`
 * table stay in the agent; this only calls it, with the pull request number and nothing else.
 * A failure reaches the agent's `onWorkflowError`.
 */
export class CheatsheetReviewWorkflow extends AgentWorkflow<CheatsheetReviewAgent, ReviewParams> {
  override async run(
    event: WorkflowEvent<ReviewParams>,
    step: AgentWorkflowStep,
  ): Promise<{ ok: boolean; status: string }> {
    const { pull } = event.payload;
    return step.do(
      'review',
      { retries: { limit: 0, delay: 1_000 }, timeout: REVIEW_TIMEOUT_MS },
      async () => {
        try {
          // Kept by the Workflow as its output: the outcome only, never `detail` (error text).
          const r = await this.agent.review({ pull });
          return { ok: r.ok, status: r.status };
        } catch (err) {
          // Name only: error text may quote untrusted input (CLAUDE.md, style).
          throw new NonRetryableError(err instanceof Error ? err.name : 'error');
        }
      },
    );
  }
}
