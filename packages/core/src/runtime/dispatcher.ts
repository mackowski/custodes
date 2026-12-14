import type {
  BrokerAction,
  IssueSnapshot,
  Policy,
  Proposal,
  PullSnapshot,
  TargetRead,
} from '@custodes/schema';
import { isTriggerLabel, numberOf } from '@custodes/schema';
import { actionDenial, needsApproval } from '../policy-eval.js';

/**
 * Where one proposed action goes (ADR 0023). Deterministic: the model's only say is `needsHuman`,
 * which can raise an action to an approval and never lower one. A routed action carries the
 * snapshot code built from this run's read of the target; the model never writes one.
 */
export type Route =
  | {
      action: BrokerAction;
      route: 'digest' | 'approval' | 'act';
      snapshot: IssueSnapshot | PullSnapshot;
      /**
       * On a digest route: the action's mode, by policy, `needsHuman` and the agent's own HOTL
       * classes (#132: agreement per action class before HOTL). In shadow, where it would go live
       * (the HOTL caps not counted); live, with `approvals: 'digest'`, `act` means a cap held it.
       */
      live?: 'approval' | 'act';
    }
  | { action: BrokerAction; route: 'drop'; reason: string };

/** Re-verifies the evidence an action needs through the broker (e.g. a merged PR for a close). */
export type EvidenceChecker = (
  action: BrokerAction,
  proposal: Proposal,
) => Promise<{ ok: true } | { ok: false; reason: string }>;

/** HOTL writes one run tree may make; later ones wait for an approval (ADR 0023). */
export const MAX_HOTL_WRITES_PER_TREE = 10;

export interface DispatchInput {
  policy: Policy;
  agentId: string;
  proposal: Proposal;
  /** Every target read by a tool in this run, in order. */
  reads: readonly TargetRead[];
  /** Shadow runs (#132 v1) only report. */
  shadow: boolean;
  checkEvidence: EvidenceChecker;
  /** The run guard (`runGuard`): throws when the run, its tree, the agent or the fleet is halted. */
  guard: () => Promise<void>;
  /**
   * Takes one of the run tree's MAX_HOTL_WRITES_PER_TREE direct-write slots, counted on the root
   * run in the store (`RunStore.takeHotlSlot`); false once the tree has used them all.
   */
  takeHotlSlot: () => boolean | Promise<boolean>;
  /**
   * Where an action that needs a human goes (#132 cutover, decisions 2026-12-03): `broker` (the
   * default) asks the broker for an approval link; `digest` records it in the agent's own digest,
   * where the operator acts by hand. No link and no e-mail is made for it.
   */
  approvals?: 'broker' | 'digest';
  /**
   * The agent's own HOTL classes, decided by code from typed fields (never model text): an action
   * the policy lets act directly but this refuses needs a human. It can only raise, never lower.
   * Gets the snapshot code built from this run's read of the target (its age, its assignees).
   */
  hotl?: (action: BrokerAction, snapshot: IssueSnapshot | PullSnapshot) => boolean;
}

/**
 * Routes each action of one proposal, in order. Shadow runs go through every check a live run
 * does before they reach the digest, so the shadow digest is what live would do (ADR 0021).
 */
export async function routeProposal(input: DispatchInput): Promise<Route[]> {
  await input.guard();
  const { proposal, policy } = input;
  const t = proposal.target;
  const lastRead = [...input.reads]
    .reverse()
    .find(
      (r) => r.target.repo === t.repo && r.target.kind === t.kind && r.target.number === t.number,
    );
  const agent = policy.agents[input.agentId];
  const live = agent !== undefined && agent.mode !== 'readonly';
  const routes: Route[] = [];

  for (const action of proposal.actions) {
    const drop = (reason: string) => routes.push({ action, route: 'drop', reason });
    // 1. The target was read in this run, and the action is about that target.
    if (!lastRead) {
      drop('target was not read in this run');
      continue;
    }
    if (action.repo !== t.repo || numberOf(action) !== t.number) {
      drop('action is about another item than the proposal target');
      continue;
    }
    const snapshot = lastRead.snapshot;
    // A pull request needs its head SHA in the snapshot (ADR 0024); an issue never has one.
    if ((t.kind === 'pull') !== 'headSha' in snapshot) {
      drop('snapshot does not match the target kind');
      continue;
    }
    // 2. The broker's own policy rules (repos, actions, labels, retired actions).
    if (live) {
      const denial = actionDenial(input.agentId, agent, action);
      if (denial !== undefined) {
        drop(denial);
        continue;
      }
    }
    // GitHub's issue endpoints also take a pull request number, so the closing action must match
    // the kind (checked after the policy, so a refused action keeps the broker's own reason).
    if (
      (action.type === 'issue.close' && t.kind !== 'issue') ||
      (action.type === 'pr.close' && t.kind !== 'pull')
    ) {
      drop('closing action does not match the target kind');
      continue;
    }
    // CI approval (#132 v2) only for the head this run read: an approval for another commit would
    // run code the agent never looked at.
    if (
      action.type === 'pr.ci.approve' &&
      (t.kind !== 'pull' || !('headSha' in snapshot) || snapshot.headSha !== action.headSha)
    ) {
      drop('CI approval is not for the head read in this run');
      continue;
    }
    // An approving review (ADR 0032) only on the head this run read, like the CI approval.
    if (
      action.type === 'pr.review.approve' &&
      (t.kind !== 'pull' || !('headSha' in snapshot) || snapshot.headSha !== action.commitId)
    ) {
      drop('approving review is not for the head read in this run');
      continue;
    }
    // A trigger label (ADR 0024) only as an add on a pull request: on an issue it spends the daily
    // cap for nothing, and removing it cancels a review someone started (security review of #180).
    if (
      (action.type === 'issue.label.add' || action.type === 'issue.label.remove') &&
      action.labels.some(isTriggerLabel) &&
      !(action.type === 'issue.label.add' && t.kind === 'pull')
    ) {
      drop('trigger label only as an add on a pull request');
      continue;
    }
    // 3. Evidence the action needs, checked again by code.
    const evidence = await input.checkEvidence(action, proposal);
    if (!evidence.ok) {
      drop(evidence.reason);
      continue;
    }
    // 4. Mode from policy; needsHuman and the agent's HOTL classes only raise.
    const mode =
      live &&
      !proposal.needsHuman &&
      !needsApproval(agent, action.repo, action.type) &&
      (input.hotl?.(action, snapshot) ?? true)
        ? 'act'
        : 'approval';
    if (input.shadow || !live) {
      routes.push(
        input.shadow && live
          ? { action, route: 'digest', snapshot, live: mode }
          : { action, route: 'digest', snapshot },
      );
      continue;
    }
    // At most MAX_HOTL_WRITES_PER_TREE direct writes (and the agent's daily cap, if it has one).
    let route: 'act' | 'approval' = mode;
    if (mode === 'act') {
      await input.guard();
      if (!(await input.takeHotlSlot())) route = 'approval';
    }
    routes.push(
      route === 'approval' && input.approvals === 'digest'
        ? { action, route: 'digest', snapshot, live: mode }
        : { action, route, snapshot },
    );
  }
  return routes;
}
