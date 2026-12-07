import { AgentWorkflow } from 'agents/workflows';
import type { AgentWorkflowStep } from 'agents/workflows';
import type { WorkflowEvent } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { CheatsheetReviewAgent } from '../cheatsheet-review.js';

/** The binding name in workers/cheatsheet-review/wrangler.jsonc. */
export const REVIEW_WORKFLOW = 'CHEATSHEET_REVIEW_WORKFLOW';

/**
 * Cap of one review (ADR 0026), checked by the agent before it posts: past it the run records
 * `timed_out`, posts nothing and e-mails the operator.
 */
export const REVIEW_TIMEOUT_MS = 30 * 60_000;
/**
 * The step's own timeout, later than the agent's cap so the agent always stops first and its
 * e-mail is the right one. The step timeout does not stop the work in the Durable Object; it only
 * reports a run that never reached the check (stuck, or its object was reset).
 */
export const STEP_TIMEOUT_MS = REVIEW_TIMEOUT_MS + 5 * 60_000;

export interface ReviewParams {
  pull: number;
}

/**
 * One review, run outside the Durable Object's alarm and its 15-minute limit (ADR 0026). One step,
 * no retries: a retried review calls paid models again. Keys, broker, kill switch and the `reviews`
 * table stay in the agent; this only calls it, with the pull request number and its own creation time.
 * A failure reaches the agent's `onWorkflowError`.
 */
export class CheatsheetReviewWorkflow extends AgentWorkflow<CheatsheetReviewAgent, ReviewParams> {
  override async run(
    event: WorkflowEvent<ReviewParams>,
    step: AgentWorkflowStep,
  ): Promise<{ ok: boolean; status: string }> {
    const { pull } = event.payload;
    // Instances can also be created outside the Worker (dashboard, API): check the one input.
    if (!Number.isSafeInteger(pull) || pull <= 0) throw new NonRetryableError('bad_pull');
    return step.do(
      'review',
      { retries: { limit: 0, delay: 1_000 }, timeout: STEP_TIMEOUT_MS },
      async () => {
        try {
          // Kept by the Workflow as its output: the outcome only, never `detail` (error text).
          const r = await this.agent.review({
            pull,
            since: event.timestamp.getTime(),
            workflowId: event.instanceId,
          });
          return { ok: r.ok, status: r.status };
        } catch (err) {
          // Name only: error text may quote untrusted input (CLAUDE.md, style).
          throw new NonRetryableError(err instanceof Error ? err.name : 'error');
        }
      },
    );
  }
}
