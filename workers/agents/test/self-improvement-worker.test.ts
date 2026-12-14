import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { getAgentByName } from 'agents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import wranglerText from '../../self-improvement/wrangler.jsonc?raw';
import migration from '../../backlog-review/migrations/0001_verdicts.sql?raw';
import worker, { allowedPath } from '../src/self-improvement-worker.js';
import { CRON_SELF_IMPROVEMENT } from '../src/crons.js';
import type { AgentsEnv } from '../src/env.js';
import {
  SELF_IMPROVEMENT_INSTANCE,
  type SelfImprovementAgent,
} from '../src/agents/self-improvement.js';
import { ReadOnlyBacklog } from '../src/agents/self-improvement/store.js';
import { testKillSwitch, withHaltState } from './helpers/halt-state.js';
import { passSupervisor } from './helpers/passing-judge.js';

/**
 * The custodes-self-improvement entry point and the agent's Durable Object (#133): the weekly cron,
 * routing, the e-mail in every outcome, guard() before the broker act, and the read-only D1 reader.
 * Deterministic: fixed `now`, a fake broker and a scripted model, no network.
 */
const testEnv = env as AgentsEnv;
const NOW = new Date('2026-12-14T06:00:00.000Z');
const OWASP = 'OWASP/CheatSheetSeries';
const P1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const PROMPT = 'workers/agents/src/agents/specialists/proposal-system.md';

const DB = () => {
  if (!testEnv.BACKLOG_READ) throw new Error('BACKLOG_READ not bound');
  return testEnv.BACKLOG_READ;
};

beforeEach(async () => {
  await DB().exec('DROP TABLE IF EXISTS verdict_actions; DROP TABLE IF EXISTS verdicts;');
  for (const stmt of migration
    .replace(/--.*$/gm, '')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean))
    await DB().exec(stmt);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await testKillSwitch().resume('self-improvement');
});

const tick = (cron: string) =>
  worker.scheduled({ cron, scheduledTime: 0, noRetry: () => undefined }, testEnv);

describe('custodes-self-improvement Worker', () => {
  it('has exactly the cron its scheduled() handler accepts (weekly, Monday 06:00 UTC)', () => {
    expect(CRON_SELF_IMPROVEMENT).toBe('0 6 * * 1');
    expect(wranglerText).toContain(`"triggers": { "crons": ["${CRON_SELF_IMPROVEMENT}"] }`);
    // Read-only D1: the digest without its migrations (custodes-backlog-review owns the schema).
    expect(wranglerText).toContain('"binding": "BACKLOG_READ"');
    expect(wranglerText).not.toContain('"migrations_dir"');
  });

  it('ignores unknown crons', async () => {
    const warn = vi.spyOn(console, 'warn');
    await tick('* * * * *');
    expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'cron.unknown', cron: '* * * * *' }));
  });

  it('runs the one instance through the kill switch, and a halted run sends no e-mail', async () => {
    await testKillSwitch().halt('self-improvement', 'test', 'tester');
    const log = vi.spyOn(console, 'log');
    await tick(CRON_SELF_IMPROVEMENT);
    const lines = log.mock.calls
      .map(([l]) => String(l))
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.find((l) => l['event'] === 'cron')).toMatchObject({
      agent: 'self-improvement',
      outcome: 'failed',
      code: 'halted',
    });
  });

  it('routes only its own class and instance', () => {
    expect(allowedPath(`/agents/self-improvement-agent/${SELF_IMPROVEMENT_INSTANCE}/run`)).toBe(
      true,
    );
    expect(allowedPath('/agents/self-improvement-agent/other/run')).toBe(false);
    expect(allowedPath('/agents/keyholder/default')).toBe(false);
    expect(allowedPath('/agents//self-improvement-agent')).toBe(false);
  });
});

describe('ReadOnlyBacklog', () => {
  it('reads verdicts with their actions, and refuses anything but one SELECT', async () => {
    await DB().exec(
      "INSERT INTO verdicts (repo, issue, issue_updated_at, at, status, state, reason, root_run_id, run_id, agent_version) VALUES ('OWASP/CheatSheetSeries', 7, 'x', '2026-11-20T00:00:00.000Z', 'ok', 'close', 'r', 'a', 'b', '0.3.0')",
    );
    await DB().exec(
      "INSERT INTO verdict_actions (verdict_id, position, action, route, live, detail) VALUES (1, 0, '{}', 'digest', 'act', 'd')",
    );
    const rows = await new ReadOnlyBacklog(DB()).verdicts(
      '2026-11-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
    );
    expect(rows).toHaveLength(1);
    // The stored action JSON is nested as an object, not a string inside the string.
    expect(JSON.parse(rows[0]?.actions ?? '[]')).toEqual([
      { action: {}, route: 'digest', live: 'act' },
    ]);
    const select = (
      new ReadOnlyBacklog(DB()) as unknown as { select(sql: string): Promise<unknown> }
    ).select.bind(new ReadOnlyBacklog(DB()));
    expect(() => select('DELETE FROM verdicts')).toThrow(/SELECT/);
    expect(() => select('SELECT 1; DELETE FROM verdicts')).toThrow(/SELECT/);
  });
});

// ---------------------------------------------------------------------------------------------
// The Durable Object, end to end with a fake broker and a scripted model.
// ---------------------------------------------------------------------------------------------

const lessonAnswer = {
  lessons: [{ proposal: P1, event: '777', thread: `${OWASP}#100`, mismatch: 'removed' }],
  injectionDetected: false,
};
const draftAnswer = {
  changes: [{ path: PROMPT, content: 'new prompt\n\n[[UNTRUSTED_DATA_RULES]]\n', lessons: [P1] }],
  cases: [
    {
      proposal: P1,
      description: 'typo is not a bug',
      expect: [{ path: 'addLabels', excludes: 'bug' }],
    },
  ],
  injectionDetected: false,
};

function chat(value: unknown): unknown {
  return {
    id: 'c',
    usage: { prompt_tokens: 1_000, completion_tokens: 500 },
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }],
  };
}

interface Internals {
  env: AgentsEnv;
  modelFetch: typeof fetch | undefined;
}

async function inAgent(
  answers: unknown[],
  fn: (
    agent: SelfImprovementAgent,
    calls: string[],
    mail: { subject: string; text: string }[],
  ) => Promise<void>,
  /** The open pull requests of mackowski/custodes the `pulls` read answers. */
  pulls: unknown[] = [],
): Promise<void> {
  const stub = await getAgentByName(testEnv.SelfImprovementAgent!, SELF_IMPROVEMENT_INSTANCE);
  await runInDurableObject(stub, async (agent: SelfImprovementAgent) => {
    const i = agent as unknown as Internals;
    const calls: string[] = [];
    const mail: { subject: string; text: string }[] = [];
    const broker = {
      fetch: (url: string, init: RequestInit): Promise<Response> => {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        if (url.endsWith('/v1/state')) calls.push('state');
        const fake = withHaltState({
          fetch: (u: string, _init: RequestInit) => {
            if (u.endsWith('/v1/history')) {
              calls.push(`history:${String(body['agentId'])}`);
              return Response.json({
                entries:
                  body['agentId'] === 'triage-apply'
                    ? [
                        {
                          kind: 'audit',
                          id: P1,
                          at: '2026-11-20T10:00:00.000Z',
                          agentId: 'triage-apply',
                          actionType: 'issue.label.add',
                          repo: OWASP,
                          status: 'allowed',
                          action: {
                            type: 'issue.label.add',
                            repo: OWASP,
                            issue: 100,
                            labels: ['bug'],
                          },
                        },
                      ]
                    : [],
              });
            }
            if (u.endsWith('/v1/act')) {
              calls.push('act');
              return Response.json({
                ok: true,
                attestationId: '99999999-0000-4000-8000-000000000000',
                githubUrl: 'https://github.com/mackowski/custodes/pull/301',
              });
            }
            const r = body['resource'];
            calls.push(`read:${String(r)}`);
            if (r === 'timeline')
              return Response.json({
                ok: true,
                data: [
                  {
                    id: 777,
                    event: 'unlabeled',
                    actor: { login: 'jmanico' },
                    created_at: '2026-11-21T09:00:00Z',
                    label: { name: 'bug' },
                  },
                ],
              });
            if (r === 'pulls') return Response.json({ ok: true, data: pulls });
            if (r === 'issue')
              return Response.json({
                ok: true,
                data: {
                  number: 100,
                  title: 'Typo in a cheat sheet',
                  body: 'A typo.',
                  user: { login: 'reporter' },
                  created_at: '2026-11-18T00:00:00Z',
                },
              });
            if (r === 'contents' && body['path'] === PROMPT)
              return Response.json({
                ok: true,
                data: {
                  path: PROMPT,
                  sha: 'abc',
                  text: 'old prompt\n\n[[UNTRUSTED_DATA_RULES]]\n',
                },
              });
            if (r === 'contents' && body['path'] === 'evals/agents/proposal-review/cases.yaml')
              return Response.json({
                ok: true,
                data: { path: body['path'], sha: 'def', text: '- description: a\n' },
              });
            return Response.json({
              ok: false,
              code: 'github_error',
              reason: 'GitHub 404',
              status: 404,
            });
          },
        });
        return Promise.resolve(fake.fetch(url, init));
      },
    };
    passSupervisor(agent);
    const script = [...answers];
    const original = i.env;
    i.env = Object.create(original, {
      BROKER: { value: broker },
      EMAIL: { value: { send: (m: { subject: string; text: string }) => void mail.push(m) } },
    }) as AgentsEnv;
    i.modelFetch = () => {
      const next = script.shift();
      return Promise.resolve(
        next === undefined ? new Response('out', { status: 500 }) : Response.json(chat(next)),
      );
    };
    try {
      await fn(agent, calls, mail);
    } finally {
      i.env = original;
      i.modelFetch = undefined;
    }
  });
}

describe('SelfImprovementAgent', () => {
  it('opens the draft through the broker after the kill switch, and e-mails the link', async () => {
    await inAgent([lessonAnswer, draftAnswer], async (agent, calls, mail) => {
      const out = await agent.improve({ kind: 'manual', ref: 't' }, NOW);
      expect(out).toMatchObject({ kind: 'pr', lessons: 1 });
      expect(calls.filter((c) => c === 'act')).toHaveLength(1);
      expect(calls[calls.indexOf('act') - 1]).toBe('state');
      expect(mail).toHaveLength(1);
      expect(mail[0]?.text).toContain('https://github.com/mackowski/custodes/pull/301');
      // Ids and counts only: no GitHub text, model text or file content.
      expect(mail[0]?.text).not.toMatch(/removed|prompt|typo/);
      expect(
        mail[0]?.text
          .trimEnd()
          .endsWith('Stop agents: https://custodes.work/admin/kill-switch/page'),
      ).toBe(true);
    });
  });

  it('e-mails "no lessons" with the count when the model finds none', async () => {
    await inAgent([{ lessons: [], injectionDetected: false }], async (agent, calls, mail) => {
      expect(await agent.improve({ kind: 'manual' }, NOW)).toEqual({
        kind: 'no_lessons',
        proposals: 1,
      });
      expect(calls).not.toContain('act');
      expect(mail[0]?.subject).toContain('no lessons');
      expect(mail[0]?.text).toContain('1 proposal(s) checked');
    });
  });

  it('e-mails the failure code when the model answer breaks the schema', async () => {
    await inAgent([{ nonsense: true }], async (agent, calls, mail) => {
      expect(await agent.improve({ kind: 'manual' }, NOW)).toEqual({
        kind: 'failed',
        code: 'model_output_lessons',
      });
      expect(calls).not.toContain('act');
      expect(mail[0]?.subject).toContain('model_output_lessons');
    });
  });

  it('stops before any model call while an agent pull request is open, and e-mails open_pr', async () => {
    const open = [
      { head: { ref: 'custodes/self-improvement/x', repo: { full_name: 'mackowski/custodes' } } },
    ];
    await inAgent(
      [lessonAnswer, draftAnswer],
      async (agent, calls, mail) => {
        expect(await agent.improve({ kind: 'manual' }, NOW)).toEqual({ kind: 'open_pr' });
        expect(calls.filter((c) => c !== 'state')).toEqual(['read:pulls']);
        expect(mail[0]?.subject).toContain('open_pr');
      },
      open,
    );
  });

  it('halted: no read, no model call, no act, no e-mail', async () => {
    await testKillSwitch().halt('self-improvement', 'test', 'tester');
    await inAgent([lessonAnswer, draftAnswer], async (agent, calls, mail) => {
      expect(await agent.improve({ kind: 'manual' }, NOW)).toEqual({
        kind: 'failed',
        code: 'halted',
      });
      expect(calls.filter((c) => c !== 'state')).toEqual([]);
      expect(mail).toEqual([]);
    });
  });
});
