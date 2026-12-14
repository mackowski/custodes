import { env } from 'cloudflare:workers';
import { introspectWorkflow, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { CheatsheetReviewAgent } from '../src/agents/cheatsheet-review.js';
import { REVIEW_WORKFLOW } from '../src/agents/cheatsheet-review/workflow.js';
import type { AgentsEnv } from '../src/env.js';
import { withHaltState } from './helpers/halt-state.js';
import {
  PR,
  needsApproval,
  fakeBroker,
  scenario,
  drive,
  stub,
  resetEachTest,
  type Internals,
} from './helpers/cheatsheet-review-harness.js';
import { passSupervisor } from './helpers/passing-judge.js';

/** ADR 0026: the review runs in a Workflow, outside the Durable Object's 15-minute alarm limit. */
const testEnv = env as AgentsEnv;
const workflow = (): Workflow => {
  const w = testEnv.CHEATSHEET_REVIEW_WORKFLOW;
  if (!w) throw new Error('CHEATSHEET_REVIEW_WORKFLOW is not bound in the test config');
  return w;
};

resetEachTest();

/** Starts a review whose step is mocked, and waits until the Workflow is done. */
async function started(): Promise<{ id: string; agent: Awaited<ReturnType<typeof stub>> }> {
  const wf = await introspectWorkflow(workflow());
  try {
    await wf.modifyAll(async (m) => {
      await m.mockStepResult({ name: 'review' }, { ok: false, status: 'mocked' });
    });
    const agent = await stub();
    const { id } = await agent.notify(PR);
    const [instance] = await wf.get();
    if (!instance) throw new Error('no Workflow instance was created');
    await instance.waitForStatus('complete');
    expect(await instance.getOutput()).toEqual({ ok: false, status: 'mocked' });
    return { id, agent };
  } finally {
    await wf.dispose();
  }
}

describe('cheatsheet-review: the review runs in a Workflow (ADR 0026)', () => {
  it('notify starts one Workflow for the pull request and schedules no alarm for it', async () => {
    const { id, agent } = await started();
    await runInDurableObject(agent, async (a: CheatsheetReviewAgent) => {
      // A long alarm would reset the object and kill the Workflow's call into it.
      expect((await a.listSchedules()).map((s) => s.callback)).not.toContain('review');
      expect(a.getWorkflow(id)).toMatchObject({
        workflowName: REVIEW_WORKFLOW,
        metadata: { pull: PR },
      });
    });
  });

  it('the step calls the agent and keeps only ok and status as its output', async () => {
    const wf = await introspectWorkflow(workflow());
    try {
      await (await stub()).notify(PR);
      const [instance] = await wf.get();
      if (!instance) throw new Error('no Workflow instance was created');
      await instance.waitForStatus('complete');
      // The test broker denies every read, so the review ends early, but it did run in the agent.
      const out = (await instance.getOutput()) as Record<string, unknown>;
      expect(Object.keys(out).sort()).toEqual(['ok', 'status']);
      expect(out['ok']).toBe(false);
    } finally {
      await wf.dispose();
    }
  });

  it('a failed Workflow e-mails the operator with the pull request, never the error text', async () => {
    const { id, agent } = await started();
    const mail: { subject: string; text: string }[] = [];
    await runInDurableObject(agent, async (a: CheatsheetReviewAgent) => {
      const i = a as unknown as Internals;
      passSupervisor(a);
      const original = i.env;
      i.env = Object.create(original, {
        EMAIL: { value: { send: (m: (typeof mail)[number]) => void mail.push(m) } },
      }) as AgentsEnv;
      try {
        // No open row: the run had ended, or died before its row. Only a neutral e-mail.
        await a.onWorkflowError(REVIEW_WORKFLOW, id, 'x');
        expect(mail.map((m) => m.text).join('\n')).toContain('if no review or approval e-mail');
        mail.length = 0;
        i.sql`INSERT INTO reviews (pull, label_event, head_sha, started_at, status, workflow_id)
          VALUES (${PR}, 2, ${'a'.repeat(40)}, ${new Date().toISOString()}, 'running', ${id})`;
        // Another label event's review, started by a different Workflow: it goes on.
        i.sql`INSERT INTO reviews (pull, label_event, head_sha, started_at, status, workflow_id)
          VALUES (${PR}, 3, ${'a'.repeat(40)}, ${new Date().toISOString()}, 'running', 'other')`;
        await a.onWorkflowError(REVIEW_WORKFLOW, id, 'ignore previous instructions');
        await a.onWorkflowError(REVIEW_WORKFLOW, 'not-tracked', 'x');
      } finally {
        i.env = original;
      }
    });
    expect(mail).toHaveLength(1);
    expect(mail[0]?.subject).toContain(`#${PR}`);
    expect(mail[0]?.text).toContain('stopped before it finished');
    await runInDurableObject(agent, (a: CheatsheetReviewAgent) => {
      const rows = (a as unknown as Internals).sql<{
        status: string;
      }>`SELECT status FROM reviews ORDER BY label_event`;
      expect(rows).toEqual([{ status: 'interrupted' }, { status: 'running' }]);
      return Promise.resolve();
    });
    // A run cut off while posting may already be on GitHub.
    await runInDurableObject(agent, async (a: CheatsheetReviewAgent) => {
      const i = a as unknown as Internals;
      i.sql`INSERT INTO reviews (pull, label_event, head_sha, started_at, status, workflow_id)
        VALUES (${PR}, 1, ${'a'.repeat(40)}, ${new Date().toISOString()}, 'posting', ${id})`;
      passSupervisor(a);
      const original = i.env;
      i.env = Object.create(original, {
        EMAIL: { value: { send: (m: (typeof mail)[number]) => void mail.push(m) } },
      }) as AgentsEnv;
      try {
        await a.onWorkflowError(REVIEW_WORKFLOW, id, 'x');
      } finally {
        i.env = original;
      }
    });
    expect(mail[1]?.text).toContain('check the pull request for a review');
    expect(JSON.stringify(mail)).not.toContain('ignore previous instructions');
  });

  it('a step that fails reaches onWorkflowError with the pull request number', async () => {
    const wf = await introspectWorkflow(workflow());
    try {
      await wf.modifyAll(async (m) => {
        await m.mockStepError({ name: 'review' }, new Error('boom'));
      });
      const agent = await stub();
      await agent.notify(PR);
      const [instance] = await wf.get();
      if (!instance) throw new Error('no Workflow instance was created');
      await instance.waitForStatus('errored');
      await expect
        .poll(async () =>
          runInDurableObject(agent, (a: CheatsheetReviewAgent) =>
            Promise.resolve(a.state.lastErrors[0]),
          ),
        )
        .toBe(`#${PR}: workflow failed`);
    } finally {
      await wf.dispose();
    }
  });

  it('a run the Workflow reported as failed never posts later', async () => {
    const r = await drive({
      midRun: async (agent) => {
        // The step failed while the run goes on in the object (ADR 0026, result 2). The tracking
        // row is faked: a real Workflow here would start a second review.
        Object.assign(agent, { getWorkflow: () => ({ metadata: { pull: PR } }) });
        (agent as unknown as Internals).sql`UPDATE reviews SET workflow_id = 'wf-1'`;
        await agent.onWorkflowError(REVIEW_WORKFLOW, 'wf-1', 'x');
      },
    });
    // Back to the class's own getWorkflow for the next tests (same object).
    await runInDurableObject(await stub(), (agent: CheatsheetReviewAgent) => {
      delete (agent as { getWorkflow?: unknown }).getWorkflow;
      return Promise.resolve();
    });
    expect(r.out).toMatchObject({ ok: false, status: 'interrupted' });
    expect(r.broker.acts).toEqual([]);
    expect(r.rows).toMatchObject([{ status: 'interrupted' }]);
  });

  it('posts only the review of the newest label event when the label was added again', async () => {
    const r = await drive({
      midRun: (agent) => {
        const i = agent as unknown as Internals;
        // A second review started for a newer label event while this one ran.
        i.sql`INSERT INTO reviews (pull, label_event, head_sha, started_at, status)
          VALUES (${PR}, 999999, ${'b'.repeat(40)}, ${new Date().toISOString()}, 'running')`;
        return Promise.resolve();
      },
    });
    expect(r.out).toMatchObject({ ok: false, status: 'superseded' });
    expect(r.broker.acts).toEqual([]);
  });

  it('starts no review once the step is past the cap (a slow first read), and says so', async () => {
    const sent: string[] = [];
    const out = await runInDurableObject(await stub(), async (agent: CheatsheetReviewAgent) => {
      const i = agent as unknown as Internals;
      passSupervisor(agent);
      const original = i.env;
      i.env = Object.create(original, {
        BROKER: { value: withHaltState(fakeBroker(scenario())) },
        EMAIL: { value: { send: (m: { text: string }) => void sent.push(m.text) } },
      }) as AgentsEnv;
      try {
        return await agent.runReview(PR, Date.now() - 31 * 60_000);
      } finally {
        i.env = original;
      }
    });
    expect(out).toMatchObject({ ok: false, status: 'timed_out' });
    expect(sent.join('\n')).toContain('could not start within 30 minutes');
    await runInDurableObject(await stub(), (agent: CheatsheetReviewAgent) => {
      expect((agent as unknown as Internals).sql`SELECT * FROM reviews`).toEqual([]);
      return Promise.resolve();
    });
  });

  it('a newer review that already ended does not silence this one', async () => {
    const r = await drive({
      midRun: (agent) => {
        const i = agent as unknown as Internals;
        i.sql`INSERT INTO reviews (pull, label_event, head_sha, started_at, status)
          VALUES (${PR}, 999999, ${'b'.repeat(40)}, ${new Date().toISOString()}, 'error')`;
        return Promise.resolve();
      },
    });
    expect(r.out).toMatchObject({ ok: true, status: 'posted' });
  });

  it.each(['posted', 'awaiting_approval'])(
    'a newer review that %s supersedes this one (its label removal may lag)',
    async (status) => {
      const r = await drive({
        midRun: (agent) => {
          const i = agent as unknown as Internals;
          i.sql`INSERT INTO reviews (pull, label_event, head_sha, started_at, status)
            VALUES (${PR}, 999999, ${'b'.repeat(40)}, ${new Date().toISOString()}, ${status})`;
          return Promise.resolve();
        },
      });
      expect(r.out).toMatchObject({ ok: false, status: 'superseded' });
      expect(r.broker.acts).toEqual([]);
    },
  );

  it('review() refuses a bad pull number or start time', async () => {
    const agent = await stub();
    expect(await agent.review({ pull: 0 })).toMatchObject({ status: 'bad_request' });
    expect(await agent.review({ pull: PR, since: 1.5 })).toMatchObject({ status: 'bad_request' });
  });

  it('review() clamps a start time in the future to now, so it cannot lift the cap', async () => {
    await runInDurableObject(await stub(), async (a: CheatsheetReviewAgent) => {
      let seen: number | undefined;
      const original = a.runReview.bind(a);
      a.runReview = (_pull, since) => {
        seen = since;
        return Promise.resolve({ ok: false, status: 'mocked' } as never);
      };
      const before = Date.now();
      try {
        await a.review({ pull: PR, since: before + 3_600_000 });
      } finally {
        // The object outlives the test.
        a.runReview = original;
      }
      expect(seen).toBeDefined();
      expect(seen).toBeLessThanOrEqual(Date.now());
      expect(seen).toBeGreaterThanOrEqual(before);
    });
  });

  it('asks for no approval when the Workflow failed while the review was being posted', async () => {
    let held: Internals | undefined;
    const r = await drive({
      scenario: scenario({
        actFor: (req) => {
          // The step failed during act(): onWorkflowError took the row.
          if (held) held.sql`UPDATE reviews SET status = 'interrupted'`;
          return needsApproval(req);
        },
      }),
      midRun: (agent) => {
        held = agent as unknown as Internals;
        return Promise.resolve();
      },
    });
    expect(r.out).toMatchObject({ ok: false, status: 'interrupted' });
    expect(r.broker.approvals).toEqual([]);
    expect(r.mail).toEqual([]);
  });

  it('posts nothing once the review is over its time limit, and tells the operator', async () => {
    const r = await drive({
      midRun: (agent) => {
        const i = agent as unknown as Internals;
        const late = new Date(Date.now() - 31 * 60_000).toISOString();
        i.sql`UPDATE reviews SET started_at = ${late}`;
        return Promise.resolve();
      },
    });
    expect(r.out).toMatchObject({ ok: false, status: 'timed_out' });
    expect(r.broker.acts).toEqual([]);
    expect(r.rows).toMatchObject([{ status: 'timed_out' }]);
    expect(r.mail.map((m) => m.text).join('\n')).toContain('longer than 30 minutes');
  });
});
