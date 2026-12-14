import { z } from 'zod';
import { BrokerAction } from './actions.js';
import type { IssueSnapshot, PullSnapshot } from './snapshots.js';
import { AgentId, GitHubRepo } from './agent.js';
import { Tier } from './tiers.js';

/**
 * Ceilings no agent.md may exceed (ADR 0023). An orchestrator is an agent with `agents:`; its
 * per-run spend is bounded by the tree's daily budget. One definition: the zod maxima below and the
 * CI check (`checkAgentDefinitions`) both use it.
 */
export const BUDGET_CEILINGS = {
  orchestratorRounds: 40,
  childRounds: 20,
  /** $0.15 until 2026-11-30: Sonnet's harder cases needed more (ADR 0023 update, #178). */
  childUsdPerRun: 0.3,
  usdPerDay: 3,
} as const;

/**
 * The frontmatter of an `agent.md` (ADR 0023). The body is the system prompt. Bundled at build
 * time; nothing here widens policy, the broker decides.
 */
export const AgentDefinition = z.strictObject({
  id: AgentId,
  /** Checked in CI against the tier derived from policy (ADR 0022). */
  tier: Tier,
  triggers: z.array(z.enum(['schedule', 'webhook', 'manual', 'delegate'])).min(1),
  model: z.string().min(1).max(100),
  /** Tool names: reads from the agent's read policy plus runtime tools. */
  tools: z
    .array(z.string().regex(/^[a-z][a-z0-9_]{1,40}$/))
    .min(1)
    .max(30),
  /** Roles this agent may delegate to (depth 1). */
  agents: z.array(AgentId).max(10).default([]),
  /** SOP files bundled with the agent, relative to its directory. */
  context: z
    .array(z.string().regex(/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*\.md$/))
    .max(20)
    .default([]),
  /** Name of a zod schema exported by `packages/schema`. */
  outputSchema: z.string().regex(/^[A-Z][A-Za-z0-9]{1,60}$/),
  budget: z.strictObject({
    roundsPerRun: z.number().int().min(1).max(BUDGET_CEILINGS.orchestratorRounds),
    usdPerRun: z.number().positive().max(BUDGET_CEILINGS.usdPerDay),
    usdPerDay: z.number().positive().max(BUDGET_CEILINGS.usdPerDay),
  }),
});
export type AgentDefinition = z.infer<typeof AgentDefinition>;

/** The issue or pull request a proposal is about. */
export const ProposalTarget = z.strictObject({
  repo: GitHubRepo,
  kind: z.enum(['issue', 'pull']),
  number: z.number().int().positive(),
});
export type ProposalTarget = z.infer<typeof ProposalTarget>;

/**
 * A machine-checkable reason for an action: numbers, ids and times, never prose. `ref` is a short
 * constrained string (a number, a thread id or a check name), not a channel for text: it reaches
 * a parent run through `delegate` (security review of #140, L3).
 */
export const Evidence = z.strictObject({
  type: z.enum(['merged_pr', 'unresolved_thread', 'ci_fail', 'last_activity', 'review']),
  /** A PR or issue number (`#12`), a thread id or a check name. */
  ref: z.string().regex(/^#?[A-Za-z0-9._-]{1,40}$/),
  at: z.iso.datetime({ offset: true }).optional(),
});
export type Evidence = z.infer<typeof Evidence>;

/**
 * What one run proposes for one target (ADR 0023). Routed by the dispatcher, never run as-is. It
 * carries no snapshot: the dispatcher attaches the one code built from this run's read.
 */
export const Proposal = z.strictObject({
  target: ProposalTarget,
  actions: z.array(BrokerAction).max(7),
  evidence: z.array(Evidence).max(20),
  /** Shown to the operator as untrusted model text. */
  reason: z.string().max(2000),
  /** The model may raise every action to an approval, never lower one. */
  needsHuman: z.boolean(),
});
export type Proposal = z.infer<typeof Proposal>;

/**
 * backlog-review's item states (#132, golden case 001), plus `unknown`: an item that maps to no
 * known state goes to a human. Scored against the golden case; never decides a write.
 */
export const BacklogState = z.enum([
  'close',
  'needs_full_review',
  'needs_rereview',
  'waiting_author',
  'waiting_maintainer',
  'ready_to_merge',
  'needs_fix_by_us',
  'untriaged_leave_to_triage',
  'no_action',
  'unknown',
]);
export type BacklogState = z.infer<typeof BacklogState>;

/** Why a verdict is not certain (#132 update 2): a fixed enum, never free text. */
export const UncertainBecause = z.enum([
  'conflicting_reviews',
  'scope_judgment',
  'author_disagrees',
  'security_tradeoff',
  'unclear_ownership',
  'possible_injection',
]);

/**
 * Why a verdict that needs a human carries no action (ADR 0032): the move is one no agent action
 * can make. A fixed enum, checked by code against the broker's reads before the e-mail shows it.
 * - `ci_not_markdown`: runs are held at the head of a pull request that changes a file other than
 *   Markdown; only a maintainer approves them, by hand.
 * - `already_approved`: a `ready_to_merge` pull request the operator already approved at its head;
 *   merging is the maintainers' call.
 */
export const ByHand = z.enum(['ci_not_markdown', 'already_approved']);
export type ByHand = z.infer<typeof ByHand>;

/**
 * backlog-review's `item-review` answer (#132 v1): a `Proposal` plus the item's state and the
 * model's confidence. The dispatcher sees only the `Proposal` fields; anything below `high`
 * confidence, any `uncertainBecause` or `unknown` raises `needsHuman` in code, never lowers it.
 * A verdict whose `needsHuman` the model set, or a `ready_to_merge` one, carries a ready proposal
 * (at least one action) or names why the move is by hand (`byHand`); anything else does not parse
 * (ADR 0032: the operator approves from the e-mail, so a bare "a human should look" is no answer).
 */
export const BacklogVerdict = Proposal.extend({
  state: BacklogState,
  confidence: z.enum(['high', 'medium', 'low']),
  uncertainBecause: z.array(UncertainBecause).max(6),
  byHand: ByHand.optional(),
}).refine(
  (v) =>
    !(v.needsHuman || v.state === 'ready_to_merge') ||
    v.actions.length > 0 ||
    v.byHand !== undefined,
  {
    error:
      'needsHuman and ready_to_merge need at least one action, or byHand when no action can make the move',
    path: ['actions'],
  },
);
export type BacklogVerdict = z.infer<typeof BacklogVerdict>;

/** An orchestrator's answer: several proposals, one per target (ADR 0023). A child answers one. */
export const ProposalList = z.strictObject({ proposals: z.array(Proposal).max(10) });
export type ProposalList = z.infer<typeof ProposalList>;

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** One tool call as code recorded it. Hashes only: no argument or result text. */
export const ToolCallRecord = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
  argsHash: Sha256,
  resultHash: Sha256,
});
export type ToolCallRecord = z.infer<typeof ToolCallRecord>;

/**
 * Carried into a fresh run after a cap (ADR 0023). Computed by code and free of text, so an
 * injection in a read cannot survive the restart. Items already delegated are remembered by the
 * `delegate` tool itself, which outlives the restart.
 */
export const ProgressState = z.strictObject({
  calls: z.array(ToolCallRecord).max(500),
  restarts: z.number().int().min(0).max(2),
});
export type ProgressState = z.infer<typeof ProgressState>;

/**
 * A read of one target in this run, with the snapshot code built from it: an issue's, or a pull
 * request's with its head SHA and reviews (ADR 0024), so a push after the read turns the write
 * into a no-op.
 */
export type TargetRead =
  | { target: ProposalTarget & { kind: 'issue' }; snapshot: IssueSnapshot }
  | { target: ProposalTarget & { kind: 'pull' }; snapshot: PullSnapshot };

/**
 * One event of the runtime's event channel as the agent's run route returns it (ADR 0023). Model
 * text and arguments are untrusted data: capped and redacted by the store, never tool results.
 */
export const RunEvent = z.object({
  runId: z.uuid(),
  parentRunId: z.uuid().nullable(),
  round: z.number().int(),
  /** Null for a model turn that called no tool. */
  tool: z.string().nullable(),
  /** Canonical JSON of the arguments, capped and redacted. */
  args: z.string(),
  resultSize: z.number().int(),
  /** Capped and redacted. */
  modelText: z.string(),
  at: z.string(),
});
export type RunEvent = z.infer<typeof RunEvent>;

/** `GET …/runs/:runId/events`: a run's events and its children's, marked untrusted. */
export const RunEventsResponse = z.object({
  runId: z.uuid(),
  untrusted: z.literal(true),
  events: z.array(RunEvent),
});
export type RunEventsResponse = z.infer<typeof RunEventsResponse>;

/** `POST …/runs/:runId/kill`: how many runs of the tree were marked killed. */
export const RunKilledResponse = z.object({ runId: z.uuid(), killed: z.number().int() });
export type RunKilledResponse = z.infer<typeof RunKilledResponse>;
