import { describe, expect, it } from 'vitest';
import type { AgentsEnv } from '../src/env.js';
import { BACKLOG_REVIEW_MANIFEST, TRIAGE_MANIFEST } from '../src/manifests.js';
import { backlogTools } from '../src/agents/backlog-review/bundle.js';
import {
  CHARTER_OPTIONS,
  SUPERVISION_EXEMPT,
  SUPERVISOR_MODE,
  supervisionOf,
} from '../src/agents/supervision.js';

const env = { AI_GATEWAY_ID: 'custodes' } as Pick<AgentsEnv, 'AI' | 'AI_GATEWAY_ID'>;

describe('supervisor configuration (#135, ADR 0031)', () => {
  it('pins the mode of every agent in the week of shadow', () => {
    expect(SUPERVISOR_MODE).toEqual({
      'backlog-review': 'shadow',
      'cheatsheet-review': 'shadow',
      'self-improvement': 'shadow',
    });
  });

  it('pins the exempt agents and the ADR that exempts each', () => {
    expect(SUPERVISION_EXEMPT).toEqual({
      triage: { exempt: 'ADR 0009' },
      'proposal-review': { exempt: 'ADR 0009' },
      'pr-gate': { exempt: 'ADR 0031' },
      'triage-apply': { exempt: 'ADR 0031' },
    });
  });

  it('judges a read-only exempt agent that gains writes (ADR 0009 covers read-only agents only)', () => {
    expect(supervisionOf(env, TRIAGE_MANIFEST)).toEqual({ exempt: 'ADR 0009' });
    const s = supervisionOf(env, { ...TRIAGE_MANIFEST, mode: 'hitl' });
    expect('exempt' in s).toBe(false);
    if (!('exempt' in s)) expect(s.mode).toBe('enforce');
  });

  it('judges an agent that is not listed in enforce, so a new agent is never left in shadow', () => {
    const s = supervisionOf(env, { ...BACKLOG_REVIEW_MANIFEST, id: 'brand-new-agent' });
    expect('exempt' in s).toBe(false);
    if (!('exempt' in s)) expect(s.mode).toBe('enforce');
  });

  it('returns the exemption for an exempt agent and a shadow supervision for a listed one', () => {
    expect(supervisionOf(env, TRIAGE_MANIFEST)).toEqual({ exempt: 'ADR 0009' });
    const s = supervisionOf(env, BACKLOG_REVIEW_MANIFEST);
    expect('exempt' in s).toBe(false);
    if (!('exempt' in s)) expect(s.mode).toBe('shadow');
  });

  it("keeps backlog-review's charter tools equal to its agent.md files", () => {
    expect(CHARTER_OPTIONS['backlog-review']?.tools).toEqual(backlogTools());
  });

  it("builds backlog-review's charter from its manifest and its policy actions", () => {
    const s = supervisionOf(env, BACKLOG_REVIEW_MANIFEST);
    if ('exempt' in s) throw new Error('backlog-review must be judged');
    expect(s.charter).toContain('Agent: backlog-review');
    for (const a of [
      'issue.comment',
      'issue.label.add',
      'issue.close',
      'pr.close',
      'pr.ci.approve',
    ])
      expect(s.charter).toContain(a);
    expect(s.charter).toContain(`Tools of its model loop: ${backlogTools().join(', ')}.`);
    expect(s.charter).toContain('It may read, through the broker:');
  });

  it('gives a Worker without the AI binding a judge that is unavailable (fail closed)', async () => {
    const s = supervisionOf(env, BACKLOG_REVIEW_MANIFEST);
    if ('exempt' in s) throw new Error('judged');
    const out = await s.judge.judge({
      agentId: 'backlog-review',
      runId: 'r',
      charter: s.charter,
      record: [],
      step: { kind: 'write', name: 'issue.comment', content: {} },
    });
    expect(out).toEqual({ within: null, follows: null, error: 'unavailable' });
  });
});
