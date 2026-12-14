import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Policy, type AgentPolicy } from '@custodes/schema';
import { boundaryViolations } from '../src/policy-boundary.js';

const load = (name: string): Policy =>
  Policy.parse(
    JSON.parse(
      readFileSync(
        new URL(`../../../workers/github-broker/policy/${name}`, import.meta.url),
        'utf8',
      ),
    ),
  );
const boundary = load('boundary.json');
const live = load('policy.json');

const agent: AgentPolicy = {
  tokenBinding: 'PAT_X',
  mode: 'hotl',
  tier: 'T1',
  repos: ['o/a', 'o/b'],
  actions: ['issue.comment', 'issue.label.add'],
  requiresApproval: [],
  requiresApprovalOn: { 'o/b': ['issue.comment'] },
  rateLimitPerHour: 10,
  labels: ['bug'],
  approvalTtlHours: 48,
  trailer: 'visible',
  bundleOnly: false,
};
const ceiling: Policy = {
  version: 1,
  maintainers: {},
  agents: { x: agent },
  reads: { x: { tokenBinding: 'PAT_READONLY', repos: ['o/a'], resources: ['issue', 'comments'] } },
};
const withAgent = (over: Partial<AgentPolicy>): Policy => ({
  ...ceiling,
  agents: { x: { ...agent, ...over } },
});

describe('boundaryViolations (ADR 0022)', () => {
  it('finds the live policy inside the live boundary', () => {
    expect(boundaryViolations(boundary, live)).toEqual([]);
  });

  it("holds backlog-review's approvals to bundles, 72 hours and 20 an hour (ADR 0032)", () => {
    const b = boundary.agents['backlog-review']!;
    const p = live.agents['backlog-review']!;
    expect(p).toMatchObject({ bundleOnly: true, approvalTtlHours: 72, rateLimitPerHour: 20 });
    expect(b).toMatchObject({ bundleOnly: true, approvalTtlHours: 72, rateLimitPerHour: 30 });
    const widened: Policy = {
      ...live,
      agents: {
        ...live.agents,
        'backlog-review': { ...p, bundleOnly: false, approvalTtlHours: 168, rateLimitPerHour: 31 },
      },
    };
    expect(boundaryViolations(boundary, widened)).toEqual([
      'agents.backlog-review: rateLimitPerHour 31 above 30',
      'agents.backlog-review: approvalTtlHours 168 above 72',
      'agents.backlog-review: bundleOnly off, boundary says on',
    ]);
  });

  it('accepts the boundary itself and any narrowing', () => {
    expect(boundaryViolations(ceiling, ceiling)).toEqual([]);
    const narrower = withAgent({
      repos: ['o/a'],
      actions: ['issue.comment'],
      rateLimitPerHour: 5,
      mode: 'hitl',
      approvalTtlHours: 24,
    });
    expect(boundaryViolations(ceiling, narrower)).toEqual([]);
  });

  it('reports every kind of widening', () => {
    const cases: [Partial<AgentPolicy>, RegExp][] = [
      [{ repos: ['o/a', 'o/c'] }, /repo o\/c/],
      [{ actions: ['issue.comment', 'issue.label.add', 'pr.close'] }, /action pr.close/],
      [{ tier: 'T2', actions: ['pr.review.inline'] }, /tier T2/],
      [{ rateLimitPerHour: 11 }, /rateLimitPerHour/],
      [{ requiresApprovalOn: {} }, /issue.comment on o\/b needs an approval/],
      [{ labels: ['bug', 'jules'] }, /label jules/],
      [{ approvalTtlHours: 72 }, /approvalTtlHours/],
      [{ maxPendingApprovals: 21 }, /maxPendingApprovals/],
      [{ tokenBinding: 'PAT_Y' }, /tokenBinding/],
    ];
    for (const [over, re] of cases) {
      const found = boundaryViolations(ceiling, withAgent(over));
      expect(
        found.some((m) => re.test(m)),
        `${JSON.stringify(over)} → ${found.join('; ')}`,
      ).toBe(true);
    }
  });

  it('treats a removed label allow-list as a widening', () => {
    const { labels: _labels, ...noLabels } = agent;
    const p: Policy = { ...ceiling, agents: { x: noLabels } };
    expect(boundaryViolations(ceiling, p)).toContain(
      'agents.x: labels allow-list removed (every label allowed)',
    );
  });

  it('treats a wider or removed labelsToAdd as a widening (#161 item 3)', () => {
    const b: Policy = {
      ...ceiling,
      agents: { x: { ...agent, labels: ['bug', 'own'], labelsToAdd: ['bug'] } },
    };
    const p = (over: Partial<AgentPolicy>): Policy => ({
      ...ceiling,
      agents: { x: { ...agent, labels: ['bug', 'own'], ...over } },
    });
    expect(boundaryViolations(b, p({ labelsToAdd: ['bug'] }))).toEqual([]);
    // Without labelsToAdd every label in `labels` is addable, `own` included.
    expect(boundaryViolations(b, p({}))).toContain(
      'agents.x: label own not addable in the boundary',
    );
    expect(boundaryViolations(b, p({ labelsToAdd: ['own'] }))).toContain(
      'agents.x: label own not addable in the boundary',
    );
  });

  it('treats hotl under a hitl boundary, a hidden trailer and dropped bundleOnly as widenings', () => {
    const strict: Policy = {
      ...ceiling,
      agents: { x: { ...agent, mode: 'hitl', trailer: 'visible', bundleOnly: true } },
    };
    const loose = withAgent({ mode: 'hotl', bundleOnly: false });
    const found = boundaryViolations(strict, loose);
    expect(found).toContain('agents.x: mode hotl is looser than hitl');
    expect(found).toContain('agents.x: bundleOnly off, boundary says on');
  });

  it('treats executesCode under a boundary without it as a widening (ADR 0027)', () => {
    const t3 = withAgent({ tier: 'T3', executesCode: true });
    expect(boundaryViolations(ceiling, t3)).toContain(
      'agents.x: executesCode on, boundary says off (ADR 0027)',
    );
    expect(boundaryViolations(t3, ceiling)).toEqual([]);
  });

  it('ranks the llm disclosure between hidden and visible (ADR 0032)', () => {
    const withTrailer = (trailer: AgentPolicy['trailer']): Policy => ({
      ...ceiling,
      agents: { x: { ...agent, mode: 'hitl', trailer, bundleOnly: true } },
    });
    expect(boundaryViolations(withTrailer('visible'), withTrailer('llm'))).toEqual([
      'agents.x: trailer llm, boundary says visible',
    ]);
    expect(boundaryViolations(withTrailer('llm'), withTrailer('hidden'))).toEqual([
      'agents.x: trailer hidden, boundary says llm',
    ]);
    expect(boundaryViolations(withTrailer('llm'), withTrailer('visible'))).toEqual([]);
    expect(live.agents['backlog-review']?.trailer).toBe('llm');
  });

  it('treats a hidden trailer under a visible boundary as a widening', () => {
    const strict: Policy = {
      ...ceiling,
      agents: { x: { ...agent, mode: 'hitl', trailer: 'visible', bundleOnly: true } },
    };
    const hidden: Policy = {
      ...ceiling,
      agents: { x: { ...agent, mode: 'hitl', trailer: 'hidden', bundleOnly: true } },
    };
    expect(boundaryViolations(strict, hidden)).toEqual([
      'agents.x: trailer hidden, boundary says visible',
    ]);
  });

  it('treats hitl under a readonly boundary as a widening', () => {
    const ro: Policy = { ...ceiling, agents: { x: { ...agent, mode: 'readonly' } } };
    expect(boundaryViolations(ro, withAgent({ mode: 'hitl' }))).toContain(
      'agents.x: mode hitl is looser than readonly',
    );
  });

  it('reports a read moved to another token, and an agent named like an Object property', () => {
    const p: Policy = {
      ...ceiling,
      agents: { ...ceiling.agents, constructor: agent },
      reads: { x: { tokenBinding: 'PAT_TRIAGE_APPLY', repos: ['o/a'], resources: ['issue'] } },
    };
    expect(boundaryViolations(ceiling, p)).toEqual([
      'agents.constructor: not in the boundary',
      'reads.x: tokenBinding differs',
    ]);
  });

  it('reports a new agent and read widenings', () => {
    const p: Policy = {
      ...ceiling,
      agents: { ...ceiling.agents, y: agent },
      reads: {
        x: { tokenBinding: 'PAT_READONLY', repos: ['o/a', 'o/b'], resources: ['issue', 'pulls'] },
        z: { tokenBinding: 'PAT_READONLY', repos: ['o/a'], resources: ['issue'] },
      },
    };
    expect(boundaryViolations(ceiling, p)).toEqual([
      'agents.y: not in the boundary',
      'reads.x: repo o/b not in the boundary',
      'reads.x: resource pulls not in the boundary',
      'reads.z: not in the boundary',
    ]);
  });

  it('reports a history grant the boundary does not list (#133)', () => {
    const b: Policy = {
      ...ceiling,
      reads: { x: { ...ceiling.reads['x']!, history: ['pr-gate'] } },
    };
    expect(boundaryViolations(b, b)).toEqual([]);
    expect(boundaryViolations(b, ceiling)).toEqual([]);
    expect(
      boundaryViolations(b, {
        ...b,
        reads: { x: { ...b.reads['x']!, history: ['pr-gate', 'triage'] } },
      }),
    ).toEqual(['reads.x: history of triage not in the boundary']);
    expect(boundaryViolations(ceiling, b)).toEqual([
      'reads.x: history of pr-gate not in the boundary',
    ]);
  });

  it('reports a maintainer the boundary does not list (ADR 0024), case-insensitively', () => {
    const b: Policy = { ...ceiling, maintainers: { 'o/a': ['Alice'] } };
    expect(boundaryViolations(b, { ...b, maintainers: { 'o/a': ['alice'] } })).toEqual([]);
    expect(
      boundaryViolations(b, { ...b, maintainers: { 'o/a': ['alice', 'bob'], 'o/b': ['carol'] } }),
    ).toEqual([
      'maintainers.o/a: bob not in the boundary',
      'maintainers.o/b: carol not in the boundary',
    ]);
  });
});
