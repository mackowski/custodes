import { z } from 'zod';
import { AgentId, SemVer } from './agent.js';
import { BrokerResponse, ModelId, Trigger } from './broker.js';
import { BrokerAction, BrokerActionType } from './actions.js';
import { IssueSnapshot, PullSnapshot } from './snapshots.js';
import { WrongVerdictRecord } from './backlog-state.js';

export const ApprovalStatus = z.enum(['pending', 'approved', 'rejected', 'expired']);

/**
 * Actions a bundle may hold, in the order they run (ADR 0024): idempotent state first, then the
 * comment, then the action that closes the thread, which is always last.
 */
export const BUNDLE_ORDER = [
  // #161 item 3: cheatsheet-review's review first, then WAITING_UPDATE, in one approval.
  'pr.review.inline',
  // ADR 0032: backlog-review's approving review, before any label change in the same bundle.
  'pr.review.approve',
  'issue.assign',
  'issue.unassign',
  // ADR 0032: CI approval before label changes, so backlog-review's direct CI approval runs
  // before a full-review label in the same verdict (the label is deferred to the next run).
  'pr.ci.approve',
  'issue.label.add',
  'issue.label.remove',
  'issue.comment',
  'issue.close',
  'pr.close',
] as const;

/** The issue or pull request number an action is about; null for `pr.draft.create`, which opens one. */
export function numberOf(a: BrokerAction): number | null {
  return 'pull' in a ? a.pull : 'issue' in a ? a.issue : null;
}

/**
 * cheatsheet-review's review followed only by label adds (#161 item 3, operator decision
 * 2026-12-02): the broker holds it to the head commit and the open state only, and the approval
 * page says so. One rule for both (lean review of #184).
 */
export function isReviewFirstBundle(
  agentId: string,
  actions: readonly { type: string }[],
): boolean {
  return (
    agentId === 'cheatsheet-review' &&
    actions[0]?.type === 'pr.review.inline' &&
    actions.slice(1).every((a) => a.type === 'issue.label.add')
  );
}

/**
 * Several actions on one issue or pull request under one approval (ADR 0019, generalised by
 * ADR 0024): approved or rejected together, run in BUNDLE_ORDER (each type at most once), and only
 * if the target still matches `snapshot`. A `PullSnapshot` makes the target a pull request.
 */
export const ApprovalBundle = z
  .object({
    actions: z.array(BrokerAction).min(1).max(BUNDLE_ORDER.length),
    // Pull first: the issue snapshot is strict, so the order only decides which error is shown.
    snapshot: z.union([PullSnapshot, IssueSnapshot]),
  })
  .refine(
    (b) => {
      const types = b.actions.map((a) => a.type);
      const order = types.map((t) => (BUNDLE_ORDER as readonly string[]).indexOf(t));
      return order.every((i, k) => i >= 0 && (k === 0 || i > (order[k - 1] ?? -1)));
    },
    { error: 'bundle actions must be in BUNDLE_ORDER, each at most once' },
  )
  .refine(
    (b) => {
      const first = b.actions[0];
      return (
        first !== undefined &&
        b.actions.every((a) => a.repo === first.repo && numberOf(a) === numberOf(first))
      );
    },
    { error: 'every bundle action must target the same issue or pull request' },
  )
  .refine(
    (b) => {
      const pull = 'headSha' in b.snapshot;
      // An issue is closed with issue.close, a pull request with pr.close; never the other way.
      // CI runs and reviews belong to a pull request only (#132 v2, ADR 0032).
      return b.actions.every((a) =>
        pull
          ? a.type !== 'issue.close'
          : a.type !== 'pr.close' && a.type !== 'pr.ci.approve' && a.type !== 'pr.review.approve',
      );
    },
    { error: 'the closing action must match the target kind' },
  )
  .refine(
    (b) =>
      b.actions.every(
        (a) =>
          (a.type !== 'pr.review.inline' && a.type !== 'pr.review.approve') ||
          ('headSha' in b.snapshot && a.commitId === b.snapshot.headSha),
      ),
    { error: 'a review in a bundle must be on the head commit of the snapshot' },
  );
export type ApprovalBundle = z.infer<typeof ApprovalBundle>;

/** Whether a bundle is about a pull request (it carries a `PullSnapshot`). */
export function isPullBundle(b: ApprovalBundle): b is ApprovalBundle & { snapshot: PullSnapshot } {
  return 'headSha' in b.snapshot;
}

/** An agent asking for one approval of a bundle (POST /v1/approvals/bundle, ADR 0019). */
export const BundleApprovalAsk = z.object({
  request: z.object({
    agentId: AgentId,
    agentVersion: SemVer,
    runId: z.uuid(),
    triggeredBy: Trigger,
    /** The model whose answer proposed the bundle, for the `llm` disclosure (ADR 0032). */
    model: ModelId.optional(),
    bundle: ApprovalBundle,
  }),
  rationale: z.string().max(4000),
});
export type BundleApprovalAsk = z.infer<typeof BundleApprovalAsk>;

export const ApprovalRequest = z.object({
  id: z.uuid(),
  agentId: AgentId,
  runId: z.uuid(),
  action: BrokerAction,
  /** Human-readable rationale produced by the agent. Untrusted: may contain model output. */
  rationale: z.string().max(4000),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  status: ApprovalStatus,
  decidedBy: z.string().optional(),
  decidedAt: z.iso.datetime().optional(),
  /** Set for a bundle (ADR 0019); `action` is then its first action. */
  bundle: ApprovalBundle.optional(),
  /** Set when the operator rejected it as a wrong verdict (ADR 0032). */
  feedback: WrongVerdictRecord.optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

/** `<approval id>.<expiry>.<mac>`: the token in an approval link. One definition for every check. */
export const ApprovalToken = z.string().regex(/^[0-9a-f-]{36}\.\d{1,12}\.[A-Za-z0-9_-]{20,100}$/);

/** The broker's answer to an agent asking for an approval: the request and its link token. */
export const ApprovalCreated = z.object({
  approval: ApprovalRequest,
  /** `<approvalId>.<exp>.<hmac>`, bound to this approval's exact action (ADR 0017 amendment). */
  token: ApprovalToken,
});
export type ApprovalCreated = z.infer<typeof ApprovalCreated>;

/** One action of an approved bundle, as it ran (or did not). */
export const BundleStep = z.object({
  type: BrokerActionType,
  outcome: z.enum(['done', 'failed', 'not_run']),
  code: z.string().optional(),
  githubUrl: z.string().optional(),
});
export type BundleStep = z.infer<typeof BundleStep>;

/**
 * The broker's answer to a decision on an approval (the link page and the CLI's reject). The
 * gateway parses it: a reply that is not one of these is an unknown outcome, never "nothing done".
 */
export const DecideOutcome = z.union([
  // `halted`: the agent's kill switch is on, nothing was decided (ADR 0032).
  z.object({ result: z.enum(['not_found', 'not_pending', 'expired', 'rate_limited', 'halted']) }),
  z.object({ result: z.literal('ok'), decision: z.literal('rejected') }),
  z.object({
    result: z.literal('ok'),
    decision: z.literal('approved'),
    executed: BrokerResponse,
    steps: z.array(BundleStep).optional(),
  }),
]);
export type DecideOutcome = z.infer<typeof DecideOutcome>;

export const HaltRequest = z.object({ reason: z.string().min(3).max(500) });

export const AdminActor = z.object({
  /** Email from the Cloudflare Access JWT, or `service:<token-name>` for service tokens. */
  subject: z.string(),
  via: z.enum(['access-user', 'access-service-token']),
});
export type AdminActor = z.infer<typeof AdminActor>;
