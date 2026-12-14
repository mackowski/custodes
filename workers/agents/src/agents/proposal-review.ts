import { SpecialistAgent, type SpecialistJob } from './specialists/agent.js';
import { supervisionOf } from './supervision.js';
import { ProposalReview, reviewProposal } from './specialists/proposal.js';
import type { SpecialistDeps } from './specialists/run.js';

export { PROPOSAL_REVIEW_MANIFEST } from '../manifests.js';
import { PROPOSAL_REVIEW_MANIFEST } from '../manifests.js';

export class ProposalReviewAgent extends SpecialistAgent {
  readonly manifest = PROPOSAL_REVIEW_MANIFEST;

  /** The supervisor (#135, ADR 0031): judged or exempt, as `supervision.ts` lists it. */
  protected supervision() {
    return supervisionOf(this.env, this.manifest);
  }

  protected run(repo: string, issue: number, deps: SpecialistDeps): Promise<unknown> {
    return reviewProposal(repo, issue, deps);
  }

  /** Reviewed again when the author's 2 days end with no reply (ADR 0019). */
  protected override recheckAt(result: unknown): string | null {
    const parsed = ProposalReview.safeParse(result);
    return parsed.success ? parsed.data.recheckAt : null;
  }

  /** Reviewed once per issue version. */
  protected isFresh(stored: { issueUpdatedAt: string }, job: SpecialistJob): boolean {
    return stored.issueUpdatedAt === job.issueUpdatedAt;
  }
}
