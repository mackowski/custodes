import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AUTOMATION_TRIGGER_LABELS,
  mayAddTriggerLabel,
  Policy as PolicySchema,
  type BrokerRequest,
  type Policy,
} from '@custodes/schema';
import { evaluatePolicy, needsApproval } from '../src/policy-eval.js';

const policy: Policy = {
  version: 1,
  maintainers: {},
  reads: {},
  agents: {
    triage: {
      tokenBinding: 'PAT_TRIAGE',
      tier: 'T1',
      mode: 'hotl',
      repos: ['OWASP/CheatSheetSeries', 'mackowski/custodes-sandbox'],
      actions: ['issue.comment', 'issue.label.add'],
      requiresApproval: ['issue.label.add'],
      requiresApprovalOn: { 'mackowski/custodes-sandbox': ['issue.comment'] },
      rateLimitPerHour: 60,
      trailer: 'visible',
      bundleOnly: false,
    },
  },
};
const base = {
  agentId: 'triage',
  agentVersion: '0.1.0',
  runId: '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44',
  triggeredBy: { kind: 'schedule' as const },
};

describe('evaluatePolicy', () => {
  it('allows a permitted action without approval', () => {
    const req: BrokerRequest = {
      ...base,
      action: { type: 'issue.comment', repo: 'OWASP/CheatSheetSeries', issue: 1, body: 'x' },
    };
    expect(evaluatePolicy(policy, req)).toEqual({ allow: true, needsApproval: false });
  });
  it('flags approval-required actions', () => {
    const req: BrokerRequest = {
      ...base,
      action: {
        type: 'issue.label.add',
        repo: 'OWASP/CheatSheetSeries',
        issue: 1,
        labels: ['bug'],
      },
    };
    expect(evaluatePolicy(policy, req)).toEqual({ allow: true, needsApproval: true });
  });
  it('asks for an approval on every action of a hitl agent (invariant 3)', () => {
    // No agent in policy.json is hitl today; new agents start hitl until their evals pass.
    const hitl: Policy = {
      ...policy,
      agents: {
        triage: {
          ...policy.agents['triage']!,
          mode: 'hitl',
          requiresApproval: [],
          requiresApprovalOn: {},
        },
      },
    };
    const req: BrokerRequest = {
      ...base,
      action: { type: 'issue.comment', repo: 'OWASP/CheatSheetSeries', issue: 1, body: 'x' },
    };
    expect(evaluatePolicy(hitl, req)).toEqual({ allow: true, needsApproval: true });
  });
  it('denies other repos, other actions and unknown agents', () => {
    expect(
      evaluatePolicy(policy, {
        ...base,
        action: { type: 'issue.comment', repo: 'evil/repo', issue: 1, body: 'x' },
      }),
    ).toMatchObject({ allow: false, code: 'policy_denied' });
    expect(
      evaluatePolicy(policy, {
        ...base,
        action: {
          type: 'pr.review',
          repo: 'OWASP/CheatSheetSeries',
          pull: 1,
          event: 'APPROVE',
          body: 'x',
        },
      }),
    ).toMatchObject({ allow: false, code: 'policy_denied' });
    expect(
      evaluatePolicy(policy, {
        ...base,
        agentId: 'ghost',
        action: { type: 'issue.comment', repo: 'OWASP/CheatSheetSeries', issue: 1, body: 'x' },
      }),
    ).toMatchObject({ allow: false, code: 'unknown_agent' });
  });
});

describe('evaluatePolicy: approval per repository', () => {
  const comment = (repo: string): BrokerRequest => ({
    ...base,
    action: { type: 'issue.comment', repo, issue: 1, body: 'x' },
  });

  it('asks for an approval only on the repository that lists the action', () => {
    expect(evaluatePolicy(policy, comment('mackowski/custodes-sandbox'))).toEqual({
      allow: true,
      needsApproval: true,
    });
    expect(evaluatePolicy(policy, comment('OWASP/CheatSheetSeries'))).toEqual({
      allow: true,
      needsApproval: false,
    });
  });

  it('never allows a repository just because it has an approval entry', () => {
    const p: Policy = {
      ...policy,
      agents: {
        triage: {
          ...policy.agents['triage']!,
          requiresApprovalOn: { 'other/repo': ['issue.comment'] },
        },
      },
    };
    expect(evaluatePolicy(p, comment('other/repo'))).toMatchObject({ allow: false });
  });

  it('refuses a policy whose per-repository approval names an action the agent lacks', () => {
    const bad = {
      version: 1,
      agents: {
        a: {
          tokenBinding: 'PAT_A',
          tier: 'T1',
          mode: 'hotl',
          repos: ['o/r'],
          actions: ['issue.comment'],
          requiresApprovalOn: { 'o/r': ['pr.close'] },
        },
      },
    };
    expect(PolicySchema.safeParse(bad).success).toBe(false);
  });
});

describe('evaluatePolicy for read-only agents', () => {
  it('denies every action even when the policy lists it', () => {
    const ro: Policy = {
      version: 1,
      maintainers: {},
      reads: {},
      agents: {
        watcher: {
          tokenBinding: 'PAT_WATCHER',
          tier: 'T1',
          mode: 'readonly',
          repos: ['OWASP/CheatSheetSeries'],
          actions: ['issue.comment'],
          requiresApproval: [],
          requiresApprovalOn: {},
          rateLimitPerHour: 60,
          trailer: 'visible',
          bundleOnly: false,
        },
      },
    };
    const req: BrokerRequest = {
      agentId: 'watcher',
      agentVersion: '0.1.0',
      runId: '9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44',
      triggeredBy: { kind: 'schedule' },
      action: { type: 'issue.comment', repo: 'OWASP/CheatSheetSeries', issue: 1, body: 'x' },
    };
    expect(evaluatePolicy(ro, req)).toMatchObject({ allow: false, code: 'policy_denied' });
  });
});

describe('evaluatePolicy for pr-gate (real broker policy)', () => {
  const real = PolicySchema.parse(
    JSON.parse(
      readFileSync(
        new URL('../../../workers/github-broker/policy/policy.json', import.meta.url),
        'utf8',
      ),
    ),
  );
  const gate = {
    ...base,
    agentId: 'pr-gate',
  };
  it('lets pr-gate close pull requests on CheatSheetSeries without human approval (hotl)', () => {
    expect(
      evaluatePolicy(real, {
        ...gate,
        action: { type: 'pr.close', repo: 'OWASP/CheatSheetSeries', pull: 7, body: 'x' },
      }),
    ).toEqual({ allow: true, needsApproval: false });
  });
  it('lets backlog-review skip approval only for its four HOTL actions, on the sandbox and OWASP (#132 cutover, ADR 0030, ADR 0033)', () => {
    const entry = real.agents['backlog-review'];
    if (!entry) throw new Error('fixture');
    const direct = (repo: string) =>
      entry.actions.filter((type) => !needsApproval(entry, repo, type)).sort();
    // The broker narrows each to its classes (workers/github-broker/src/hotl.ts).
    const hotl = ['issue.comment', 'issue.label.add', 'issue.label.remove', 'pr.ci.approve'];
    expect(direct('mackowski/custodes-sandbox')).toEqual(hotl);
    expect(direct('OWASP/CheatSheetSeries')).toEqual(hotl);
  });
  it('refuses a retired action even when a policy lists it', () => {
    const gateEntry = real.agents['pr-gate'];
    if (!gateEntry) throw new Error('fixture');
    const widened = {
      ...real,
      agents: {
        ...real.agents,
        'pr-gate': { ...gateEntry, actions: [...gateEntry.actions, 'pr.review' as const] },
      },
    };
    const repo = gateEntry.repos[0] ?? '';
    expect(
      evaluatePolicy(widened, {
        ...gate,
        action: { type: 'pr.review', repo, pull: 7, event: 'APPROVE', body: 'x' },
      }),
    ).toMatchObject({ allow: false, code: 'policy_denied', reason: 'action pr.review is retired' });
  });

  it('denies pr-gate commenting, reviewing and closing on other repositories', () => {
    expect(
      evaluatePolicy(real, {
        ...gate,
        action: { type: 'pr.comment', repo: 'OWASP/CheatSheetSeries', pull: 7, body: 'x' },
      }),
    ).toMatchObject({ allow: false, code: 'policy_denied' });
    expect(
      evaluatePolicy(real, {
        ...gate,
        action: {
          type: 'pr.review',
          repo: 'OWASP/CheatSheetSeries',
          pull: 7,
          event: 'APPROVE',
          body: 'x',
        },
      }),
    ).toMatchObject({ allow: false, code: 'policy_denied' });
    expect(
      evaluatePolicy(real, {
        ...gate,
        action: { type: 'pr.close', repo: 'evil/repo', pull: 7, body: 'x' },
      }),
    ).toMatchObject({ allow: false, code: 'policy_denied' });
  });
  it('does not let other agents close pull requests', () => {
    expect(
      evaluatePolicy(real, {
        ...base,
        agentId: 'cheatsheet-review',
        action: { type: 'pr.close', repo: 'OWASP/CheatSheetSeries', pull: 7, body: 'x' },
      }),
    ).toMatchObject({ allow: false, code: 'policy_denied' });
  });
});

describe('evaluatePolicy for cheatsheet-review (real broker policy)', () => {
  const real = PolicySchema.parse(
    JSON.parse(
      readFileSync(
        new URL('../../../workers/github-broker/policy/policy.json', import.meta.url),
        'utf8',
      ),
    ),
  );
  const reviewer = { ...base, agentId: 'cheatsheet-review' };
  const review = {
    type: 'pr.review.inline' as const,
    repo: 'mackowski/custodes-sandbox',
    pull: 7,
    commitId: '0123456789abcdef0123456789abcdef01234567',
    event: 'REQUEST_CHANGES' as const,
    body: 'x',
    comments: [],
  };

  it('lets cheatsheet-review post an inline review and remove its label on the sandbox without an approval', () => {
    expect(evaluatePolicy(real, { ...reviewer, action: review })).toEqual({
      allow: true,
      needsApproval: false,
    });
    expect(
      evaluatePolicy(real, {
        ...reviewer,
        action: {
          type: 'issue.label.remove',
          repo: 'mackowski/custodes-sandbox',
          issue: 7,
          labels: ['custodes_cheatsheet_review'],
        },
      }),
    ).toEqual({ allow: true, needsApproval: false });
  });
  it('posts on OWASP only with the operator approval, and removes its label there without one (ADR 0017 amendment)', () => {
    expect(
      evaluatePolicy(real, { ...reviewer, action: { ...review, repo: 'OWASP/CheatSheetSeries' } }),
    ).toEqual({ allow: true, needsApproval: true });
    expect(
      evaluatePolicy(real, {
        ...reviewer,
        action: { ...review, repo: 'OWASP/CheatSheetSeries', event: 'COMMENT' },
      }),
    ).toEqual({ allow: true, needsApproval: true });
    expect(
      evaluatePolicy(real, {
        ...reviewer,
        action: {
          type: 'issue.label.remove',
          repo: 'OWASP/CheatSheetSeries',
          issue: 7,
          labels: ['custodes_cheatsheet_review'],
        },
      }),
    ).toEqual({ allow: true, needsApproval: false });
  });
  it('denies cheatsheet-review every other action, and every other repository', () => {
    expect(
      evaluatePolicy(real, { ...reviewer, action: { ...review, repo: 'OWASP/wstg' } }),
    ).toMatchObject({ allow: false, code: 'policy_denied' });
    for (const action of [
      { type: 'pr.close' as const, repo: 'mackowski/custodes-sandbox', pull: 7, body: 'x' },
      { type: 'pr.comment' as const, repo: 'mackowski/custodes-sandbox', pull: 7, body: 'x' },
      {
        type: 'pr.review' as const,
        repo: 'mackowski/custodes-sandbox',
        pull: 7,
        event: 'APPROVE' as const,
        body: 'x',
      },
      {
        type: 'issue.label.add' as const,
        repo: 'mackowski/custodes-sandbox',
        issue: 7,
        labels: ['x'],
      },
    ]) {
      for (const repo of ['mackowski/custodes-sandbox', 'OWASP/CheatSheetSeries'])
        expect(
          evaluatePolicy(real, { ...reviewer, action: { ...action, repo } }),
          `${action.type} ${repo}`,
        ).toMatchObject({ allow: false, code: 'policy_denied' });
    }
  });
  it('may remove only its trigger label, on both repositories', () => {
    for (const repo of ['mackowski/custodes-sandbox', 'OWASP/CheatSheetSeries']) {
      const remove = (labels: string[]) =>
        evaluatePolicy(real, {
          ...reviewer,
          action: { type: 'issue.label.remove', repo, issue: 7, labels },
        });
      expect(remove(['custodes_cheatsheet_review'])).toMatchObject({ allow: true });
      expect(remove(['ACK_WAITING'])).toMatchObject({ allow: false, code: 'policy_denied' });
      expect(remove(['custodes_cheatsheet_review', 'bug'])).toMatchObject({
        allow: false,
        code: 'policy_denied',
      });
    }
  });

  it('lets no agent add a label that starts automation from the operator account', () => {
    // triage-apply (ADR 0019) may add labels, but never these: its PAT is the operator's account,
    // so its label counts as the operator's trigger (cheatsheet-review; Google Jules on OWASP).
    expect(AUTOMATION_TRIGGER_LABELS).toEqual(['custodes_cheatsheet_review', 'jules']);
    for (const [id, a] of Object.entries(real.agents)) {
      if (!a.actions.includes('issue.label.add')) continue;
      // triage-apply (ADR 0019) and backlog-review (#132). Only a TRIGGER_LABEL_GRANTS entry lets
      // an agent add a trigger label: backlog-review's custodes_cheatsheet_review handoff (ADR 0024,
      // used from #132 v2); never jules, never triage-apply.
      // cheatsheet-review (#161 item 3) adds WAITING_UPDATE only (labelsToAdd); its own trigger
      // label is in `labels` for removal and can never be added.
      expect(['triage-apply', 'backlog-review', 'cheatsheet-review']).toContain(id);
      // GitHub label names are case-insensitive.
      const allowed = (a.labelsToAdd ?? a.labels ?? []).map((l) => l.toLowerCase());
      for (const trigger of AUTOMATION_TRIGGER_LABELS) {
        if (mayAddTriggerLabel(id, trigger)) {
          expect([id, trigger]).toEqual(['backlog-review', 'custodes_cheatsheet_review']);
          for (const repo of a.repos)
            expect(
              evaluatePolicy(real, {
                ...base,
                agentId: id,
                action: { type: 'issue.label.add', repo, issue: 1, labels: [trigger] },
              }).allow,
              `${id} ${trigger} on ${repo}`,
            ).toBe(true);
          continue;
        }
        expect(allowed, `${id} ${trigger}`).not.toContain(trigger.toLowerCase());
        for (const repo of a.repos)
          expect(
            evaluatePolicy(real, {
              ...base,
              agentId: id,
              action: { type: 'issue.label.add', repo, issue: 1, labels: [trigger] },
            }).allow,
            `${id} ${trigger} on ${repo}`,
          ).toBe(false);
      }
    }
  });
  it('does not let other agents post inline reviews', () => {
    for (const agentId of ['pr-gate', 'triage']) {
      expect(evaluatePolicy(real, { ...base, agentId, action: review })).toMatchObject({
        allow: false,
      });
    }
  });
  it('refuses a trigger label for an agent without a grant even if its labels list has it (ADR 0024)', () => {
    // Built directly, bypassing the Policy schema that would refuse this file.
    const agent = {
      tokenBinding: 'PAT_X',
      tier: 'T1' as const,
      mode: 'hotl' as const,
      repos: ['mackowski/custodes-sandbox'],
      actions: ['issue.label.add' as const],
      requiresApproval: [],
      requiresApprovalOn: {},
      rateLimitPerHour: 60,
      trailer: 'visible' as const,
      bundleOnly: false,
      labels: [
        'custodes_cheatsheet_review',
        'CUSTODES_CHEATSHEET_REVIEW',
        'Custodes_CheatSheet_Review',
        'jules',
        'docker',
      ],
    };
    const p: Policy = {
      version: 1,
      maintainers: {},
      reads: {},
      agents: { 'some-agent': agent, 'backlog-review': agent },
    };
    const add = (agentId: string, labels: string[]) =>
      evaluatePolicy(p, {
        ...base,
        agentId,
        action: { type: 'issue.label.add', repo: 'mackowski/custodes-sandbox', issue: 1, labels },
      });
    expect(add('some-agent', ['custodes_cheatsheet_review'])).toEqual({
      allow: false,
      code: 'policy_denied',
      reason: 'label custodes_cheatsheet_review starts automation',
    });
    expect(add('some-agent', ['docker', 'Custodes_CheatSheet_Review'])).toMatchObject({
      allow: false,
      code: 'policy_denied',
    });
    expect(add('some-agent', ['jules'])).toMatchObject({ allow: false });
    expect(add('some-agent', ['docker'])).toMatchObject({ allow: true });
    // The granted agent may add its label, in any case, but never jules.
    expect(add('backlog-review', ['custodes_cheatsheet_review'])).toMatchObject({ allow: true });
    expect(add('backlog-review', ['CUSTODES_CHEATSHEET_REVIEW'])).toMatchObject({ allow: true });
    expect(add('backlog-review', ['jules'])).toMatchObject({ allow: false });
  });
});

describe('labelsToAdd (#161 item 3)', () => {
  const real = PolicySchema.parse(
    JSON.parse(
      readFileSync(
        new URL('../../../workers/github-broker/policy/policy.json', import.meta.url),
        'utf8',
      ),
    ),
  );
  const cr = real.agents['cheatsheet-review'];
  const ask = (type: 'issue.label.add' | 'issue.label.remove', label: string, repo: string) =>
    evaluatePolicy(real, {
      ...base,
      agentId: 'cheatsheet-review',
      action: { type, repo, issue: 1, labels: [label] },
    });

  it('cheatsheet-review adds only WAITING_UPDATE, and only with an approval on OWASP', () => {
    expect(cr?.labelsToAdd).toEqual(['WAITING_UPDATE']);
    expect(ask('issue.label.add', 'WAITING_UPDATE', 'OWASP/CheatSheetSeries')).toMatchObject({
      allow: true,
      needsApproval: true,
    });
    expect(ask('issue.label.add', 'WAITING_UPDATE', 'mackowski/custodes-sandbox')).toMatchObject({
      allow: true,
      needsApproval: false,
    });
    expect(
      ask('issue.label.add', 'custodes_cheatsheet_review', 'OWASP/CheatSheetSeries'),
    ).toMatchObject({
      allow: false,
    });
    expect(ask('issue.label.add', 'ACK_OBTAINED', 'OWASP/CheatSheetSeries').allow).toBe(false);
  });

  it('still removes its own trigger label, but never WAITING_UPDATE beyond the allow-list', () => {
    expect(
      ask('issue.label.remove', 'custodes_cheatsheet_review', 'OWASP/CheatSheetSeries').allow,
    ).toBe(true);
    expect(ask('issue.label.remove', 'ACK_OBTAINED', 'OWASP/CheatSheetSeries').allow).toBe(false);
  });

  it('the schema refuses labelsToAdd outside labels, and a trigger label in labelsToAdd', () => {
    const withAgent = (over: Record<string, unknown>) =>
      PolicySchema.safeParse({
        ...real,
        agents: { ...real.agents, 'cheatsheet-review': { ...cr, ...over } },
      }).success;
    expect(withAgent({})).toBe(true);
    expect(withAgent({ labelsToAdd: ['NEW_LABEL'] })).toBe(false);
    expect(withAgent({ labelsToAdd: ['custodes_cheatsheet_review'] })).toBe(false);
    expect(withAgent({ labelsToAdd: undefined })).toBe(false);
  });
});

describe('pr.draft.create (#133, ADR 0029)', () => {
  const load = (name: string) =>
    PolicySchema.parse(
      JSON.parse(
        readFileSync(
          new URL(`../../../workers/github-broker/policy/${name}`, import.meta.url),
          'utf8',
        ),
      ),
    );
  const draft = (repo = 'mackowski/custodes'): BrokerRequest['action'] => ({
    type: 'pr.draft.create',
    repo,
    title: 't',
    body: 'b',
    files: [{ path: 'docs/agents/a.md', content: 'x' }],
  });

  it('is granted to self-improvement alone, on mackowski/custodes alone, in policy and boundary', () => {
    for (const name of ['policy.json', 'boundary.json']) {
      const p = load(name);
      const holders = Object.entries(p.agents)
        .filter(([, a]) => a.actions.includes('pr.draft.create'))
        .map(([id, a]) => [id, a.repos, a.mode, a.tier]);
      expect(holders, name).toEqual([['self-improvement', ['mackowski/custodes'], 'hotl', 'T2']]);
    }
  });

  it('lets self-improvement open a draft without an approval, on its repository only', () => {
    const real = load('policy.json');
    const req = { ...base, agentId: 'self-improvement' };
    expect(evaluatePolicy(real, { ...req, action: draft() })).toEqual({
      allow: true,
      needsApproval: false,
    });
    expect(evaluatePolicy(real, { ...req, action: draft('OWASP/CheatSheetSeries') })).toMatchObject(
      { allow: false },
    );
  });

  it('refuses any other agent even when a policy grants it', () => {
    const p: Policy = {
      ...policy,
      agents: {
        triage: {
          ...policy.agents['triage']!,
          tier: 'T2',
          repos: ['mackowski/custodes'],
          actions: ['pr.draft.create'],
          requiresApproval: [],
          requiresApprovalOn: {},
        },
      },
    };
    expect(evaluatePolicy(p, { ...base, action: draft() })).toEqual({
      allow: false,
      code: 'policy_denied',
      reason: 'action pr.draft.create is only for self-improvement on mackowski/custodes',
    });
  });

  it('cannot be granted on another repository (policy schema)', () => {
    const entry = {
      tokenBinding: 'PAT_SELF_IMPROVEMENT',
      mode: 'hotl',
      tier: 'T2',
      repos: ['mackowski/custodes', 'OWASP/CheatSheetSeries'],
      actions: ['pr.draft.create'],
    };
    expect(
      PolicySchema.safeParse({ version: 1, agents: { 'self-improvement': entry } }).success,
    ).toBe(false);
    expect(
      PolicySchema.safeParse({
        version: 1,
        agents: { 'self-improvement': { ...entry, repos: ['mackowski/custodes'] } },
      }).success,
    ).toBe(true);
  });
});
