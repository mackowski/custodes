import { describe, expect, it, vi } from 'vitest';
import type { AgentPolicy, BrokerAction, Policy, Proposal, TargetRead } from '@custodes/schema';
import {
  MAX_HOTL_WRITES_PER_TREE,
  routeProposal,
  type DispatchInput,
  type EvidenceChecker,
} from '../src/runtime/dispatcher.js';

const REPO = 'mackowski/custodes-sandbox';
const SNAP = {
  state: 'open' as const,
  labels: [],
  assignees: [],
  comments: 1,
  updatedAt: '2026-11-25T10:00:00Z',
  commentsDigest: 'b'.repeat(64),
};
const target = { repo: REPO, kind: 'issue' as const, number: 7 };
const read: TargetRead = { target, snapshot: SNAP };
const PULL_SNAP = { ...SNAP, headSha: 'a'.repeat(40), reviewsDigest: 'c'.repeat(64) };
const pullTarget = { repo: REPO, kind: 'pull' as const, number: 7 };

const agent = (over: Partial<AgentPolicy> = {}): AgentPolicy => ({
  tokenBinding: 'PAT_X',
  tier: 'T1',
  mode: 'hotl',
  repos: [REPO],
  actions: ['issue.comment', 'issue.label.add'],
  requiresApproval: [],
  requiresApprovalOn: {},
  rateLimitPerHour: 60,
  labels: ['docs'],
  trailer: 'visible',
  bundleOnly: false,
  ...over,
});
const policyWith = (a: AgentPolicy): Policy => ({
  version: 1,
  reads: {},
  maintainers: {},
  agents: { br: a },
});

const comment: BrokerAction = { type: 'issue.comment', repo: REPO, issue: 7, body: 'ping' };
const label: BrokerAction = { type: 'issue.label.add', repo: REPO, issue: 7, labels: ['docs'] };

const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  target,
  actions: [comment],
  evidence: [],
  reason: 'stale',
  needsHuman: false,
  ...over,
});

const ok: EvidenceChecker = () => Promise.resolve({ ok: true });
const noop = () => Promise.resolve();

/** A tree-wide slot counter like RunStore.takeHotlSlot's. */
function slots(used = 0) {
  let n = used;
  return () => (n < MAX_HOTL_WRITES_PER_TREE ? (n++, true) : false);
}

function run(over: Partial<DispatchInput> = {}) {
  return routeProposal({
    policy: policyWith(agent()),
    agentId: 'br',
    proposal: proposal(),
    reads: [read],
    shadow: false,
    checkEvidence: ok,
    guard: noop,
    takeHotlSlot: slots(),
    ...over,
  });
}

describe('routeProposal', () => {
  it('sends a hotl action that needs no approval to act, with the snapshot of the run', async () => {
    expect(await run()).toEqual([{ action: comment, route: 'act', snapshot: SNAP }]);
  });

  describe("the agent's HOTL classes and guards (#132 cutover, ADR 0033)", () => {
    const pol = policyWith(agent({ requiresApproval: ['issue.label.add'] }));
    const both = proposal({ actions: [comment, label] });

    it('sends hitl actions to an approval and hotl ones to act', async () => {
      expect(await run({ policy: pol, proposal: both })).toEqual([
        { action: comment, route: 'act', snapshot: SNAP },
        { action: label, route: 'approval', snapshot: SNAP },
      ]);
    });

    it('raises an action outside the HOTL classes, and never lowers one', async () => {
      const r = await run({ policy: pol, proposal: both, hotl: () => 'approval' });
      expect(r.map((x) => x.route)).toEqual(['approval', 'approval']);
      // A class that says yes cannot lift the policy's approval of label.add.
      const up = await run({ policy: pol, proposal: both, hotl: () => 'act' });
      expect(up[1]).toMatchObject({ route: 'approval' });
      // Nor needsHuman, nor can a deferral lower it.
      const raised = await run({
        policy: pol,
        proposal: { ...both, needsHuman: true },
        hotl: () => ({ defer: 'cooldown' }),
      });
      expect(raised.map((x) => x.route)).toEqual(['approval', 'approval']);
    });

    it('defers a HOTL action its guard holds, with the reason, and asks for nothing', async () => {
      const take = vi.fn(() => true);
      expect(
        await run({ policy: pol, hotl: () => ({ defer: 'not_quiet' }), takeHotlSlot: take }),
      ).toEqual([{ action: comment, route: 'defer', snapshot: SNAP, reason: 'not_quiet' }]);
      expect(take).not.toHaveBeenCalled();
    });

    it('defers a HOTL action when no slot is left (daily_cap); without HOTL classes it asks', async () => {
      expect(await run({ policy: pol, hotl: () => 'act', takeHotlSlot: () => false })).toEqual([
        { action: comment, route: 'defer', snapshot: SNAP, reason: 'daily_cap' },
      ]);
      expect(await run({ policy: pol, takeHotlSlot: () => false })).toEqual([
        { action: comment, route: 'approval', snapshot: SNAP },
      ]);
    });

    it('checks the kill switch before taking a slot: a halt routes nothing', async () => {
      const take = vi.fn(() => true);
      let calls = 0;
      const guard = () => (++calls > 1 ? Promise.reject(new Error('halted')) : Promise.resolve());
      await expect(run({ policy: pol, guard, takeHotlSlot: take })).rejects.toThrow('halted');
      expect(take).not.toHaveBeenCalled();
    });

    it('shows the HOTL decision as the live route in shadow', async () => {
      const r = await run({ policy: pol, proposal: both, shadow: true, hotl: () => 'approval' });
      expect(r.map((x) => ('live' in x ? x.live : undefined))).toEqual(['approval', 'approval']);
      const d = await run({
        policy: pol,
        shadow: true,
        hotl: () => ({ defer: 'cooldown' }),
      });
      expect(d).toEqual([{ action: comment, route: 'digest', snapshot: SNAP, live: 'defer' }]);
    });
  });

  it('drops an action on an item not read in this run (cross-item injection)', async () => {
    const other = { ...target, number: 8 };
    const r = await run({
      proposal: proposal({ target: other, actions: [{ ...comment, issue: 8 }] }),
    });
    expect(r[0]).toMatchObject({ route: 'drop', reason: 'target was not read in this run' });
  });

  it('drops an action whose target differs from the proposal target', async () => {
    const r = await run({ proposal: proposal({ actions: [{ ...comment, issue: 8 }] }) });
    expect(r[0]).toMatchObject({ route: 'drop' });
  });

  it('attaches the latest read of the target, never a snapshot from the model', async () => {
    const newer = { target, snapshot: { ...SNAP, comments: 2 } };
    expect((await run({ reads: [read, newer] }))[0]).toMatchObject({
      route: 'act',
      snapshot: newer.snapshot,
    });
  });

  it('a pull request read does not count for an issue with the same number', async () => {
    const pullRead: TargetRead = { target: pullTarget, snapshot: PULL_SNAP };
    expect((await run({ reads: [pullRead] }))[0]).toMatchObject({ route: 'drop' });
  });

  it('routes a pull request action with the pull snapshot, head SHA included (ADR 0024)', async () => {
    const pullRead: TargetRead = { target: pullTarget, snapshot: PULL_SNAP };
    const routes = await run({
      reads: [pullRead],
      proposal: { ...proposal(), target: pullTarget },
    });
    expect(routes[0]).toMatchObject({ route: 'act', snapshot: { headSha: 'a'.repeat(40) } });
  });

  it('drops a pull request target read without a head SHA, and a close of the wrong kind', async () => {
    const badRead = { target: pullTarget, snapshot: SNAP } as unknown as TargetRead;
    expect(
      (await run({ reads: [badRead], proposal: { ...proposal(), target: pullTarget } }))[0],
    ).toMatchObject({ route: 'drop', reason: 'snapshot does not match the target kind' });
    const issueClose: BrokerAction = {
      type: 'issue.close',
      repo: REPO,
      issue: 7,
      body: 'Closing.',
      stateReason: 'completed',
    };
    const pullRead: TargetRead = { target: pullTarget, snapshot: PULL_SNAP };
    const routes = await run({
      reads: [pullRead],
      policy: policyWith(agent({ actions: ['issue.comment', 'issue.close'] })),
      proposal: { ...proposal(), target: pullTarget, actions: [issueClose] },
    });
    expect(routes[0]).toMatchObject({
      route: 'drop',
      reason: 'closing action does not match the target kind',
    });
  });

  it('takes CI approval only for the head read in this run (#132 v2)', async () => {
    const pol: Policy = policyWith(agent({ actions: ['pr.ci.approve'] }));
    const pullRead: TargetRead = { target: pullTarget, snapshot: PULL_SNAP };
    const ci = (headSha: string): BrokerAction => ({
      type: 'pr.ci.approve',
      repo: REPO,
      pull: 7,
      headSha,
    });
    const onPull = (a: BrokerAction) =>
      run({
        reads: [pullRead],
        policy: pol,
        proposal: { ...proposal(), target: pullTarget, actions: [a] },
      });
    expect((await onPull(ci('a'.repeat(40))))[0]).not.toMatchObject({ route: 'drop' });
    expect((await onPull(ci('b'.repeat(40))))[0]).toMatchObject({
      route: 'drop',
      reason: 'CI approval is not for the head read in this run',
    });
  });

  it('takes an approving review only for the head read in this run (ADR 0033)', async () => {
    const pol: Policy = policyWith(
      agent({ actions: ['pr.review.approve'], requiresApproval: ['pr.review.approve'] }),
    );
    const pullRead: TargetRead = { target: pullTarget, snapshot: PULL_SNAP };
    const approve = (commitId: string): BrokerAction => ({
      type: 'pr.review.approve',
      repo: REPO,
      pull: 7,
      commitId,
      body: 'Looks good.',
    });
    const onPull = (a: BrokerAction) =>
      run({
        reads: [pullRead],
        policy: pol,
        proposal: { ...proposal(), target: pullTarget, actions: [a] },
      });
    expect((await onPull(approve('a'.repeat(40))))[0]).not.toMatchObject({ route: 'drop' });
    expect((await onPull(approve('b'.repeat(40))))[0]).toMatchObject({
      route: 'drop',
      reason: 'approving review is not for the head read in this run',
    });
  });

  it('takes a trigger label only as an add on a pull request (security review of #180)', async () => {
    // A policy where the label passes rule 2, so only the kind rule can drop it.
    // backlog-review holds the ADR 0024 grant, so the policy rule passes the label.
    const pol: Policy = {
      ...policyWith(agent()),
      agents: {
        'backlog-review': agent({
          actions: ['issue.label.add', 'issue.label.remove'],
          labels: ['custodes_cheatsheet_review'],
        }),
      },
    };
    const add: BrokerAction = {
      type: 'issue.label.add',
      repo: REPO,
      issue: 7,
      labels: ['custodes_cheatsheet_review'],
    };
    const remove: BrokerAction = { ...add, type: 'issue.label.remove' };
    const pullRead: TargetRead = { target: pullTarget, snapshot: PULL_SNAP };
    const onPull = (a: BrokerAction) =>
      run({
        reads: [pullRead],
        policy: pol,
        agentId: 'backlog-review',
        proposal: { ...proposal(), target: pullTarget, actions: [a] },
      });
    const onIssue = (a: BrokerAction) =>
      run({ policy: pol, agentId: 'backlog-review', proposal: { ...proposal(), actions: [a] } });
    const why = 'trigger label only as an add on a pull request';
    expect((await onPull(add))[0]).not.toMatchObject({ route: 'drop' });
    // Since the policy refuses removing a granted trigger label (#180), rule 2 drops it first.
    expect((await onPull(remove))[0]).toMatchObject({
      route: 'drop',
      reason: 'label custodes_cheatsheet_review may only be added',
    });
    expect((await onIssue(add))[0]).toMatchObject({ route: 'drop', reason: why });
  });

  it("drops an action the policy does not grant, with the broker's own reason", async () => {
    const close: BrokerAction = { type: 'pr.close', repo: REPO, pull: 7, body: 'x' };
    const r = await run({ proposal: proposal({ actions: [close] }) });
    expect(r[0]).toMatchObject({ route: 'drop', reason: 'action pr.close not allowed' });
  });

  it('drops a retired action even if a policy lists it', async () => {
    const review: BrokerAction = {
      type: 'pr.review',
      repo: REPO,
      pull: 7,
      event: 'APPROVE',
      body: 'x',
    };
    const r = await run({
      policy: policyWith(agent({ actions: ['issue.comment', 'issue.label.add', 'pr.review'] })),
      proposal: proposal({ actions: [review] }),
    });
    expect(r[0]).toMatchObject({ route: 'drop', reason: 'action pr.review is retired' });
  });

  it('drops a label outside the allow-list, such as an automation trigger', async () => {
    const trigger: BrokerAction = { ...label, labels: ['docs', 'custodes_cheatsheet_review'] };
    const routes = await run({ proposal: proposal({ actions: [label, trigger] }) });
    expect(routes.map((r) => r.route)).toEqual(['act', 'drop']);
    expect(routes[1]).toMatchObject({ reason: 'label custodes_cheatsheet_review not allowed' });
  });

  it('refuses an ungranted trigger label with the broker reason, whatever its case (ADR 0024)', async () => {
    const trigger: BrokerAction = { ...label, labels: ['Custodes_CheatSheet_Review'] };
    const routes = await run({
      policy: policyWith(agent({ labels: ['docs', 'Custodes_CheatSheet_Review'] })),
      proposal: proposal({ actions: [trigger] }),
    });
    expect(routes[0]).toMatchObject({
      route: 'drop',
      reason: 'label Custodes_CheatSheet_Review starts automation',
    });
  });

  it('drops an action whose evidence does not hold', async () => {
    const checkEvidence = vi.fn<EvidenceChecker>(() =>
      Promise.resolve({ ok: false, reason: 'no merged PR references the issue' }),
    );
    const r = await run({ checkEvidence });
    expect(r[0]).toMatchObject({ route: 'drop', reason: 'no merged PR references the issue' });
    expect(checkEvidence).toHaveBeenCalledOnce();
  });

  it('routes to approval when the policy needs one, or the model asks for a human', async () => {
    expect((await run({ policy: policyWith(agent({ mode: 'hitl' })) }))[0]?.route).toBe('approval');
    expect(
      (await run({ policy: policyWith(agent({ requiresApproval: ['issue.comment'] })) }))[0]?.route,
    ).toBe('approval');
    expect((await run({ proposal: proposal({ needsHuman: true }) }))[0]?.route).toBe('approval');
  });

  it('caps hotl writes per run tree and raises the rest to approval', async () => {
    const r = await run({
      proposal: proposal({ actions: [label, comment] }),
      takeHotlSlot: slots(MAX_HOTL_WRITES_PER_TREE - 1),
    });
    expect(r.map((x) => x.route)).toEqual(['act', 'approval']);
  });

  it('a child after ten tree-wide writes gets approval, whatever its own count', async () => {
    const tree = slots();
    for (let i = 0; i < MAX_HOTL_WRITES_PER_TREE; i++)
      expect((await run({ takeHotlSlot: tree }))[0]?.route).toBe('act');
    expect((await run({ takeHotlSlot: tree }))[0]?.route).toBe('approval');
  });

  it('only reports in shadow, for a readonly agent, or without a policy entry', async () => {
    expect((await run({ shadow: true }))[0]?.route).toBe('digest');
    expect((await run({ policy: policyWith(agent({ mode: 'readonly' })) }))[0]?.route).toBe(
      'digest',
    );
    expect((await run({ agentId: 'unknown' }))[0]?.route).toBe('digest');
  });

  it('records on a shadow digest route where the action would go live (#132)', async () => {
    expect((await run({ shadow: true }))[0]).toMatchObject({ route: 'digest', live: 'act' });
    expect(
      (await run({ shadow: true, policy: policyWith(agent({ mode: 'hitl' })) }))[0],
    ).toMatchObject({ route: 'digest', live: 'approval' });
    expect(
      (await run({ shadow: true, proposal: proposal({ needsHuman: true }) }))[0],
    ).toMatchObject({ route: 'digest', live: 'approval' });
    // Not live at all: no live route to record.
    expect((await run({ agentId: 'unknown', shadow: true }))[0]).not.toHaveProperty('live');
  });

  it('applies the policy, label and evidence checks in shadow too, so the digest is what live would do', async () => {
    expect((await run({ shadow: true, reads: [] }))[0]?.route).toBe('drop');
    const trigger: BrokerAction = { ...label, labels: ['custodes_cheatsheet_review'] };
    expect(
      (await run({ shadow: true, proposal: proposal({ actions: [trigger] }) }))[0]?.route,
    ).toBe('drop');
    const bad: EvidenceChecker = () => Promise.resolve({ ok: false, reason: 'PR #12 is open' });
    expect((await run({ shadow: true, checkEvidence: bad }))[0]).toMatchObject({
      route: 'drop',
      reason: 'PR #12 is open',
    });
  });

  it('checks the run guard before routing and before each direct write (a killed tree never routes to act)', async () => {
    const killed = () => Promise.reject(new Error('run killed'));
    await expect(run({ guard: killed })).rejects.toThrow('run killed');
    let calls = 0;
    const killAfterFirst = () => (++calls > 1 ? Promise.reject(new Error('run killed')) : noop());
    await expect(run({ guard: killAfterFirst })).rejects.toThrow('run killed');
    // The approval route needs no guard: the broker checks halts before an approval runs.
    calls = 0;
    expect(
      (await run({ guard: killAfterFirst, proposal: proposal({ needsHuman: true }) }))[0]?.route,
    ).toBe('approval');
  });
});
