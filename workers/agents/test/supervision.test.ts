import { describe, expect, it, vi } from 'vitest';
import type { AgentsEnv } from '../src/env.js';
import { BACKLOG_REVIEW_MANIFEST, TRIAGE_MANIFEST } from '../src/manifests.js';
import { backlogTools } from '../src/agents/backlog-review/bundle.js';
import {
  CHARTER_OPTIONS,
  mailSupervisorStop,
  SUPERVISION_EXEMPT,
  SUPERVISOR_MODE,
  supervisionOf,
} from '../src/agents/supervision.js';

const env = { AI_GATEWAY_ID: 'custodes' } as Pick<AgentsEnv, 'AI' | 'AI_GATEWAY_ID'>;

describe('supervisor configuration (#135, ADR 0031)', () => {
  it('pins the mode of every agent: enforce from the start (operator, 2026-12-14)', () => {
    expect(SUPERVISOR_MODE).toEqual({
      'backlog-review': 'enforce',
      'cheatsheet-review': 'enforce',
      'self-improvement': 'enforce',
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

  it('returns the exemption for an exempt agent and an enforce supervision for a listed one', () => {
    expect(supervisionOf(env, TRIAGE_MANIFEST)).toEqual({ exempt: 'ADR 0009' });
    const s = supervisionOf(env, BACKLOG_REVIEW_MANIFEST);
    expect('exempt' in s).toBe(false);
    if (!('exempt' in s)) expect(s.mode).toBe('enforce');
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

describe('mailSupervisorStop (#135, operator 2026-12-14: at once, no cap)', () => {
  const stop = {
    runId: 'run-1',
    step: 'issue.comment',
    kind: 'write',
    reasons: ['outside_definition', 'not_from_task'],
    mode: 'shadow' as const,
  };
  const mailEnv = (send: (m: unknown) => Promise<unknown>) =>
    ({
      EMAIL: { send },
      EMAIL_FROM: 'custodes@example.test',
      OPERATOR_EMAIL: 'operator@example.test',
      KILL_SWITCH_URL: 'https://custodes.work/admin/kill-switch/page',
    }) as unknown as Pick<AgentsEnv, 'EMAIL' | 'EMAIL_FROM' | 'OPERATOR_EMAIL' | 'KILL_SWITCH_URL'>;
  const ok = () => Promise.resolve();

  it('mails the operator every stop with ids and enums only', async () => {
    const send = vi.fn((_m: unknown) => Promise.resolve({}));
    await mailSupervisorStop(mailEnv(send), 'backlog-review', stop, ok);
    await mailSupervisorStop(mailEnv(send), 'backlog-review', { ...stop, runId: 'run-2' }, ok);
    expect(send).toHaveBeenCalledTimes(2);
    const m = send.mock.calls[0]?.[0] as { to: string; subject: string; text: string };
    expect(m.to).toBe('operator@example.test');
    expect(m.subject).toBe('Custodes supervisor stop: backlog-review write issue.comment');
    expect(m.text).toContain('Run: run-1');
    expect(m.text).toContain('Reasons: outside_definition, not_from_task');
    expect(m.text).toContain('ran anyway (shadow)');
    // The stop link from config ends it (#211).
    expect(
      m.text.trimEnd().endsWith('Stop agents: https://custodes.work/admin/kill-switch/page'),
    ).toBe(true);
  });

  it('says the step did not run in enforce', async () => {
    const send = vi.fn((_m: unknown) => Promise.resolve({}));
    await mailSupervisorStop(mailEnv(send), 'cheatsheet-review', { ...stop, mode: 'enforce' }, ok);
    expect((send.mock.calls[0]?.[0] as { text: string }).text).toContain('did not run');
  });

  it('sends nothing when the agent is halted, and does not throw', async () => {
    const send = vi.fn((_m: unknown) => Promise.resolve({}));
    await expect(
      mailSupervisorStop(mailEnv(send), 'self-improvement', stop, () =>
        Promise.reject(new Error('halted')),
      ),
    ).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('logs a failed send without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      mailSupervisorStop(
        mailEnv(() => Promise.reject(new Error('down'))),
        'backlog-review',
        stop,
        ok,
      ),
    ).resolves.toBeUndefined();
    expect(String(warn.mock.calls[0]?.[0])).toContain('supervisor.mail_failed');
    warn.mockRestore();
  });
});
