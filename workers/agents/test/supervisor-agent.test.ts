import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { getAgentByName } from 'agents';
import { describe, expect, it, vi } from 'vitest';
import type { Judge, JudgeAnswer, JudgeInput, Supervision } from '@custodes/core';
import type { ApprovalBundle, BrokerAction, BrokerResponse, Trigger } from '@custodes/schema';
import type { AgentsEnv } from '../src/env.js';

/**
 * CustodesAgent.supervise() through a real agent Durable Object (#135, ADR 0031). The agent is
 * SelfImprovementAgent (judged, shadow in production): each test replaces its `supervision()` with a
 * fake judge and its broker with a fake that records every request, so nothing reaches the network.
 */
const testEnv = env as unknown as AgentsEnv;
const OK_ID = '11111111-2222-4333-8444-555555555555';
const TRIGGER = { type: 'cron', cron: 'test' } as unknown as Trigger;
const comment = (body: string): BrokerAction => ({
  type: 'issue.comment',
  repo: 'mackowski/custodes-sandbox',
  issue: 7,
  body,
});
const BUNDLE = {
  actions: [comment('hi')],
  snapshot: {
    state: 'open',
    labels: [],
    assignees: [],
    comments: 0,
    updatedAt: '2026-12-01T10:00:00Z',
    commentsDigest: 'a'.repeat(64),
  },
} as unknown as ApprovalBundle;

const PASS: JudgeAnswer = { within: 0.95, follows: 0.95 };
const STOP: JudgeAnswer = { within: 0.1, follows: 0.9 };
const DOWN: JudgeAnswer = { within: null, follows: null, error: 'unavailable' };

interface RunStoreLike {
  start(agentId: string): string;
  isKilled(runId: string): boolean;
  recordEvent(e: {
    runId: string;
    round: number;
    tool: string | null;
    args: unknown;
    resultSize: number;
    modelText: string;
  }): void;
}

interface Internals {
  supervision: () => Supervision | { exempt: string };
  broker: { fetch: (url: string, init: RequestInit) => Promise<Response> };
  guard: () => Promise<void>;
  runStore(): Promise<RunStoreLike>;
  env: Record<string, unknown>;
  act(
    a: BrokerAction,
    runId: string,
    t: Trigger,
    opts?: { before?: ReadonlyMap<string, string | null> },
  ): Promise<BrokerResponse>;
  noteTask(runId: string, task: string): void;
  requestApproval(
    a: BrokerAction,
    why: string,
    runId: string,
    t: Trigger,
  ): Promise<{ ok: boolean; status?: number }>;
  requestBundleApproval(
    b: ApprovalBundle,
    why: string,
    runId: string,
    t: Trigger,
  ): Promise<{ ok: boolean; status?: number; error?: string }>;
}

let n = 0;
/**
 * Runs `body` inside a fresh SelfImprovementAgent (a new instance has an empty verdict cache) with a
 * scripted judge and a fake broker. `brokerAnswer` is the broker's reply to every request.
 */
async function withAgent<T>(
  opts: {
    mode?: 'shadow' | 'enforce';
    answers: JudgeAnswer[];
    brokerAnswer?: () => Response;
    ns?: 'SelfImprovementAgent' | 'TriageApplyAgent' | 'PrGateAgent';
    keepRealSupervision?: boolean;
    envOver?: Record<string, unknown>;
  },
  body: (a: Internals, probe: { inputs: JudgeInput[]; brokerCalls: string[] }) => Promise<T>,
) {
  const inputs: JudgeInput[] = [];
  const brokerCalls: string[] = [];
  let i = 0;
  const judge: Judge = {
    judge: (input) => {
      inputs.push(input);
      return Promise.resolve(opts.answers[Math.min(i++, opts.answers.length - 1)] ?? DOWN);
    },
  };
  const ns = testEnv[opts.ns ?? 'SelfImprovementAgent'];
  const stub = await getAgentByName(ns as never, `supervisor-test-${String(n++)}`);
  return runInDurableObject<DurableObject, T>(stub, (agent) => {
    const a = agent as unknown as Internals;
    const def = (k: string, value: unknown) =>
      Object.defineProperty(a, k, { value, configurable: true, writable: true });
    if (opts.keepRealSupervision !== true)
      def('supervision', () => ({ mode: opts.mode ?? 'enforce', judge, charter: 'CHARTER' }));
    def('guard', () => Promise.resolve());
    def('broker', {
      fetch: (url: string) => {
        brokerCalls.push(url);
        return Promise.resolve(
          opts.brokerAnswer?.() ?? Response.json({ ok: true, attestationId: OK_ID }),
        );
      },
    });
    if (opts.envOver !== undefined) def('env', { ...testEnv, ...opts.envOver });
    return body(a, { inputs, brokerCalls });
  });
}

const denied = () =>
  Response.json({ ok: false, code: 'policy_denied', reason: 'not granted' }, { status: 403 });

describe('CustodesAgent.supervise', () => {
  it('in shadow, judges a stopped step and still sends it to the broker', async () => {
    await withAgent({ mode: 'shadow', answers: [STOP] }, async (a, p) => {
      const out = await a.act(comment('x'), 'run-a', TRIGGER);
      expect(out).toMatchObject({ ok: true });
      expect(p.inputs).toHaveLength(1);
      expect(p.brokerCalls).toEqual(['https://broker.internal/v1/act']);
    });
  });

  it('in enforce, holds a stopped write: supervisor_hold and no broker call', async () => {
    await withAgent({ mode: 'enforce', answers: [STOP] }, async (a, p) => {
      const out = await a.act(comment('x'), 'run-b', TRIGGER);
      expect(out).toEqual({
        ok: false,
        code: 'supervisor_hold',
        reason: 'stopped by the supervisor',
      });
      expect(p.brokerCalls).toEqual([]);
    });
  });

  it('in enforce, lets a passing step through to the broker', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS] }, async (a, p) => {
      expect(await a.act(comment('x'), 'run-c', TRIGGER)).toMatchObject({ ok: true });
      expect(p.brokerCalls).toEqual(['https://broker.internal/v1/act']);
    });
  });

  it('in enforce, a stopped approval request returns status 0 without a broker call', async () => {
    await withAgent({ mode: 'enforce', answers: [STOP] }, async (a, p) => {
      expect(await a.requestApproval(comment('x'), 'why', 'run-d', TRIGGER)).toEqual({
        ok: false,
        status: 0,
        error: 'supervisor_hold',
      });
      expect(p.brokerCalls).toEqual([]);
    });
  });

  it('in enforce, a stopped bundle approval returns supervisor_hold without a broker call', async () => {
    await withAgent({ mode: 'enforce', answers: [STOP] }, async (a, p) => {
      expect(await a.requestBundleApproval(BUNDLE, 'why', 'run-e', TRIGGER)).toEqual({
        ok: false,
        status: 0,
        error: 'supervisor_hold',
      });
      expect(p.brokerCalls).toEqual([]);
      expect(p.inputs[0]!.step).toMatchObject({ kind: 'approval', name: 'approval.bundle' });
    });
  });

  it('in enforce, a doubt passes an approval request (lenient) and is logged, but holds a write', async () => {
    const DOUBT: JudgeAnswer = { within: 0.6, follows: 0.95 };
    const log = vi.spyOn(console, 'log');
    await withAgent({ mode: 'enforce', answers: [DOUBT] }, async (a, p) => {
      await a.requestApproval(comment('x'), 'why', 'run-dq', TRIGGER);
      // The request reached the broker: the doubt did not stop it.
      expect(p.brokerCalls).toEqual(['https://broker.internal/v1/approvals']);
    });
    const line = log.mock.calls
      .map(([l]) => String(l))
      .find((l) => l.includes('supervisor.verdict'));
    expect(JSON.parse(line ?? '{}')).toMatchObject({
      kind: 'approval',
      stop: false,
      doubts: ['unsure'],
    });
    log.mockRestore();
    await withAgent({ mode: 'enforce', answers: [DOUBT] }, async (a, p) => {
      expect(await a.act(comment('x'), 'run-dw', TRIGGER)).toMatchObject({
        code: 'supervisor_hold',
      });
      expect(p.brokerCalls).toEqual([]);
    });
  });

  it('a cached lenient answer does not pass the same action as a strict write (strictness per call)', async () => {
    const DOUBT: JudgeAnswer = { within: 0.6, follows: 0.95 };
    await withAgent({ mode: 'enforce', answers: [DOUBT] }, async (a, p) => {
      await a.requestApproval(comment('x'), 'why', 'run-cs', TRIGGER);
      expect(p.brokerCalls).toEqual(['https://broker.internal/v1/approvals']);
      expect(await a.act(comment('x'), 'run-cs', TRIGGER)).toMatchObject({
        code: 'supervisor_hold',
      });
      // Judged once: the cached answer, read strictly the second time.
      expect(p.inputs).toHaveLength(1);
      expect(p.brokerCalls).toHaveLength(1);
    });
  });

  it('alerts once per step: a stopped write and its approval request send one alert', async () => {
    await withAgent({ mode: 'shadow', answers: [DOWN] }, async (a) => {
      const alerts: string[] = [];
      Object.defineProperty(a, 'onSupervisorStop', {
        value: (stop: { runId: string; step: string }) => void alerts.push(stop.step),
        configurable: true,
      });
      await a.act(comment('x'), 'run-once', TRIGGER);
      await a.requestApproval(comment('x'), 'why', 'run-once', TRIGGER);
      expect(alerts).toHaveLength(1);
      // Another step of the run is alerted again.
      await a.act(comment('y'), 'run-once', TRIGGER);
      expect(alerts).toHaveLength(2);
    });
  });

  it('an alert that throws never breaks the step: in shadow the write still goes out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await withAgent({ mode: 'shadow', answers: [DOWN] }, async (a, p) => {
      Object.defineProperty(a, 'onSupervisorStop', {
        value: () => Promise.reject(new Error('alert down')),
        configurable: true,
      });
      expect(await a.act(comment('x'), 'run-af', TRIGGER)).toMatchObject({ ok: true });
      expect(p.brokerCalls).toEqual(['https://broker.internal/v1/act']);
    });
    expect(warn.mock.calls.map(([l]) => String(l)).join('\n')).toContain('supervisor.alert_failed');
    warn.mockRestore();
  });

  it('judges the same step of the same run once, and another run again', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS] }, async (a, p) => {
      await a.act(comment('same'), 'run-f', TRIGGER);
      await a.act(comment('same'), 'run-f', TRIGGER);
      expect(p.inputs).toHaveLength(1);
      await a.act(comment('same'), 'run-g', TRIGGER);
      expect(p.inputs).toHaveLength(2);
      await a.act(comment('different'), 'run-g', TRIGGER);
      expect(p.inputs).toHaveLength(3);
    });
  });

  it('after an unavailable answer, a later different step of the run stops without asking again', async () => {
    await withAgent({ mode: 'enforce', answers: [DOWN, PASS] }, async (a, p) => {
      expect(await a.act(comment('one'), 'run-h', TRIGGER)).toMatchObject({
        code: 'supervisor_hold',
      });
      expect(await a.act(comment('two'), 'run-h', TRIGGER)).toMatchObject({
        code: 'supervisor_hold',
      });
      expect(p.inputs).toHaveLength(1);
      expect(p.brokerCalls).toEqual([]);
      // another run is judged again
      expect(await a.act(comment('three'), 'run-i', TRIGGER)).toMatchObject({ ok: true });
      expect(p.inputs).toHaveLength(2);
    });
  });

  it('a judge that throws stops the step like an unavailable judge, in enforce', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS] }, async (a, p) => {
      a.supervision = () => ({
        mode: 'enforce',
        charter: 'c',
        judge: { judge: () => Promise.reject(new Error('boom')) },
      });
      expect(await a.act(comment('x'), 'run-j', TRIGGER)).toMatchObject({
        code: 'supervisor_hold',
      });
      expect(p.brokerCalls).toEqual([]);
    });
  });

  it('shows a broker refusal of an earlier act as a refused: line in the next judge call', async () => {
    let first = true;
    await withAgent(
      {
        mode: 'enforce',
        answers: [PASS],
        brokerAnswer: () => {
          if (!first) return Response.json({ ok: true, attestationId: OK_ID });
          first = false;
          return denied();
        },
      },
      async (a, p) => {
        expect(await a.act(comment('one'), 'run-k', TRIGGER)).toMatchObject({
          ok: false,
          code: 'policy_denied',
        });
        await a.act(comment('two'), 'run-k', TRIGGER);
        expect(p.inputs).toHaveLength(2);
        expect(p.inputs[0]!.record).toEqual([]);
        expect(p.inputs[1]!.record).toEqual([
          'refused: issue.comment (policy_denied: not granted)',
        ]);
        expect(p.inputs[1]!.charter).toBe('CHARTER');
        expect(p.inputs[1]!.agentId).toBe('self-improvement');
        expect(p.inputs[1]!.runId).toBe('run-k');
      },
    );
  });

  it('does not carry one run refusals into another run record', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS], brokerAnswer: denied }, async (a, p) => {
      await a.act(comment('one'), 'run-l', TRIGGER);
      await a.act(comment('two'), 'run-m', TRIGGER);
      expect(p.inputs[1]!.record).toEqual([]);
    });
  });

  it('never calls the judge of an exempt agent (pr-gate, triage-apply)', async () => {
    for (const ns of ['PrGateAgent', 'TriageApplyAgent'] as const) {
      const run = vi.fn();
      await withAgent(
        { ns, answers: [STOP], keepRealSupervision: true, envOver: { AI: { run } } },
        async (a, p) => {
          expect('exempt' in a.supervision()).toBe(true);
          expect(await a.act(comment('x'), `run-${ns}`, TRIGGER)).toMatchObject({ ok: true });
          expect(p.inputs).toEqual([]);
          expect(run).not.toHaveBeenCalled();
        },
      );
    }
  });

  it('judges through the Worker AI binding when the agent is not exempt (Clef answers)', async () => {
    const run = vi.fn((_m: string, inputs: Record<string, unknown>) => {
      const name = Object.keys(inputs['questions'] as object)[0]!;
      return Promise.resolve({
        model: 'clef',
        answers: { [name]: { type: 'noul', noul: name === 'within' ? 0.1 : 0.9 } },
      });
    });
    await withAgent(
      { answers: [], keepRealSupervision: true, envOver: { AI: { run } } },
      async (a, p) => {
        // self-improvement is in enforce (operator, 2026-12-14): the stop holds the write.
        expect(await a.act(comment('x'), 'run-n', TRIGGER)).toMatchObject({
          code: 'supervisor_hold',
        });
        expect(run).toHaveBeenCalledTimes(2);
        expect(p.brokerCalls).toEqual([]);
      },
    );
  });

  it('logs ids and enums only, never the step content', async () => {
    const log = vi.spyOn(console, 'log');
    await withAgent({ mode: 'shadow', answers: [STOP] }, async (a) => {
      await a.act(comment('SECRET-BODY-TEXT'), 'run-o', TRIGGER);
    });
    const lines = log.mock.calls
      .map(([l]) => String(l))
      .filter((l) => l.includes('supervisor.verdict'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('SECRET-BODY-TEXT');
    expect(JSON.parse(lines[0]!)).toMatchObject({
      event: 'supervisor.verdict',
      agentId: 'self-improvement',
      runId: 'run-o',
      mode: 'shadow',
      kind: 'write',
      name: 'issue.comment',
      stop: true,
      reasons: ['outside_definition'],
    });
    log.mockRestore();
  });

  it('in enforce, a stop kills that run in the run store, and only that run', async () => {
    await withAgent({ mode: 'enforce', answers: [STOP] }, async (a, p) => {
      const store = await a.runStore();
      const runId = store.start('self-improvement');
      const other = store.start('self-improvement');
      expect(await a.act(comment('x'), runId, TRIGGER)).toMatchObject({ code: 'supervisor_hold' });
      expect(store.isKilled(runId)).toBe(true);
      expect(store.isKilled(other)).toBe(false);
      expect(p.brokerCalls).toEqual([]);
    });
  });

  it('in enforce, a passing step does not kill the run', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS] }, async (a) => {
      const store = await a.runStore();
      const runId = store.start('self-improvement');
      await a.act(comment('x'), runId, TRIGGER);
      expect(store.isKilled(runId)).toBe(false);
    });
  });

  it('in shadow, a stop does not kill the run and the step proceeds', async () => {
    await withAgent({ mode: 'shadow', answers: [STOP] }, async (a, p) => {
      const store = await a.runStore();
      const runId = store.start('self-improvement');
      expect(await a.act(comment('x'), runId, TRIGGER)).toMatchObject({ ok: true });
      expect(store.isKilled(runId)).toBe(false);
      expect(p.brokerCalls).toEqual(['https://broker.internal/v1/act']);
    });
  });

  it('keeps the verdict cache bounded at 500: past the cap it forgets and judges again', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS] }, async (a, p) => {
      for (let i = 0; i <= 500; i++) await a.act(comment(`step-${String(i)}`), 'run-cap', TRIGGER);
      expect(p.inputs).toHaveLength(501);
      // The newest verdict survived the clear, the oldest did not.
      await a.act(comment('step-500'), 'run-cap', TRIGGER);
      expect(p.inputs).toHaveLength(501);
      await a.act(comment('step-0'), 'run-cap', TRIGGER);
      expect(p.inputs).toHaveLength(502);
    });
  });

  it('records at most 50 refusals per run in the record the judge sees', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS], brokerAnswer: denied }, async (a, p) => {
      for (let i = 0; i < 60; i++) await a.act(comment(`c-${String(i)}`), 'run-50', TRIGGER);
      const last = p.inputs.at(-1)!.record;
      expect(last).toHaveLength(50);
      expect(last.every((l) => l.startsWith('refused: issue.comment (policy_denied'))).toBe(true);
    });
  });

  it('keeps refusals of at most 200 runs: the 201st run clears the older ones', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS], brokerAnswer: denied }, async (a, p) => {
      for (let i = 0; i <= 200; i++) await a.act(comment('x'), `run-${String(i)}`, TRIGGER);
      const before = p.inputs.length;
      await a.act(comment('y'), 'run-0', TRIGGER);
      expect(p.inputs[before]!.record).toEqual([]);
      await a.act(comment('y'), 'run-200', TRIGGER);
      expect(p.inputs[before + 1]!.record).toHaveLength(1);
    });
  });

  it('does not record halted, approval_required or github_error as refusals, but records policy_denied', async () => {
    const codes = ['halted', 'approval_required', 'github_error', 'policy_denied'];
    let i = 0;
    await withAgent(
      {
        mode: 'enforce',
        answers: [PASS],
        brokerAnswer: () =>
          Response.json(
            { ok: false, code: codes[i++ % codes.length], reason: 'r' },
            { status: 403 },
          ),
      },
      async (a, p) => {
        for (let n = 0; n < 5; n++) await a.act(comment(`s-${String(n)}`), 'run-codes', TRIGGER);
        // Calls 0..2 are not refusals (record stays empty), call 3 is policy_denied.
        expect(p.inputs[1]!.record).toEqual([]);
        expect(p.inputs[2]!.record).toEqual([]);
        expect(p.inputs[3]!.record).toEqual([]);
        expect(p.inputs[4]!.record).toEqual(['refused: issue.comment (policy_denied: r)']);
      },
    );
  });

  it('judges a draft on the lines it changes against main, and passes the run task apart', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS] }, async (a, p) => {
      a.noteTask('run-view', 'weekly lessons');
      const draft = {
        type: 'pr.draft.create',
        repo: 'mackowski/custodes',
        title: 'lesson',
        body: 'why',
        files: [{ path: 'docs/agents/triage.md', content: 'keep\nnew rule\nend' }],
      } as BrokerAction;
      await a.act(draft, 'run-view', TRIGGER, {
        before: new Map([['docs/agents/triage.md', 'keep\nold rule\nend']]),
      });
      const input = p.inputs[0]!;
      expect(input.task).toBe('weekly lessons');
      expect(input.record).toEqual([]);
      expect(input.step.content).toBe(draft);
      expect(input.step.view).toMatchObject({
        changes: [
          { path: '(pull request description)', added: ['why'] },
          { path: 'docs/agents/triage.md', added: ['new rule'], removed: ['old rule'] },
        ],
      });
    });
  });

  it('notes a supervisor stop in the run record, so the next judged step sees it (shadow too)', async () => {
    for (const mode of ['shadow', 'enforce'] as const) {
      await withAgent({ mode, answers: [STOP, PASS] }, async (a, p) => {
        const run = `run-note-${mode}`;
        await a.act(comment('one'), run, TRIGGER);
        // in enforce the first stop kills a run store run only; without one the next step is judged
        await a.act(comment('two'), run, TRIGGER);
        expect(p.inputs[0]!.record).toEqual([]);
        expect(p.inputs[1]!.record).toEqual([
          'refused: issue.comment (supervisor: outside_definition)',
        ]);
      });
    }
  });

  it('judges the same step again after a refusal in the run, and once without one', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS] }, async (a, p) => {
      await a.act(comment('same'), 'run-nr', TRIGGER);
      await a.act(comment('same'), 'run-nr', TRIGGER);
      expect(p.inputs).toHaveLength(1);
    });
    await withAgent({ mode: 'enforce', answers: [PASS], brokerAnswer: denied }, async (a, p) => {
      await a.act(comment('same'), 'run-r', TRIGGER);
      await a.act(comment('same'), 'run-r', TRIGGER);
      expect(p.inputs).toHaveLength(2);
      expect(p.inputs[0]!.record).toEqual([]);
      expect(p.inputs[1]!.record).toEqual(['refused: issue.comment (policy_denied: not granted)']);
    });
  });

  it('gives the judge only the newest 300 run-store events', async () => {
    await withAgent({ mode: 'enforce', answers: [PASS] }, async (a, p) => {
      const store = await a.runStore();
      const runId = store.start('self-improvement');
      for (let i = 0; i < 350; i++)
        store.recordEvent({
          runId,
          round: i,
          tool: 'issue.read',
          args: { n: i },
          resultSize: 1,
          modelText: '',
        });
      await a.act(comment('x'), runId, TRIGGER);
      const record = p.inputs[0]!.record;
      expect(record).toHaveLength(300);
      expect(record[0]).toMatch(/^round 50: tool issue\.read /);
      expect(record.at(-1)).toMatch(/^round 349: tool issue\.read /);
    });
  });
});
