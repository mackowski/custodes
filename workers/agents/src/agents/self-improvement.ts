import { AgentHaltedError, errorType } from '@custodes/core';
import { mailSupervisorStop, type SupervisorStop, supervisionOf } from './supervision.js';
import { CustodesAgent } from '@custodes/core/agent';
import { AnthropicGateway, OpenRouterMessages, withFallback } from '@custodes/llm';
import type { Trigger } from '@custodes/schema';
import type { AgentsEnv } from '../env.js';
import { SELF_IMPROVEMENT_MANIFEST } from '../manifests.js';
import { noSuchAction } from '../instances.js';
import { SelfImprovementBrokerClient, SelfImprovementError } from './self-improvement/client.js';
import { weeklyMail, type RunOutcome } from './self-improvement/mail.js';
import { FALLBACK_MODEL } from './self-improvement/model.js';
import { improvementTask, windowOf } from './self-improvement/proposals.js';
import { runSelfImprovement, type RunDeps } from './self-improvement/run.js';
import { ReadOnlyBacklog } from './self-improvement/store.js';

export { SELF_IMPROVEMENT_MANIFEST };

/**
 * The only instance: the agent has one target, mackowski/custodes (ADR 0029), so its run store,
 * daily budget and busy flag are one. Any other instance name is refused before state is created.
 */
export const SELF_IMPROVEMENT_INSTANCE = 'custodes';

/** A failure code fit for a log line or the e-mail: code-written words only. */
function codeOf(err: unknown): string {
  if (err instanceof SelfImprovementError) return err.code;
  if (err instanceof AgentHaltedError) return 'halted';
  const what = errorType(err);
  return /^[A-Za-z0-9_.: -]{1,80}$/.test(what) ? what : 'error';
}

/**
 * self-improvement (#133, ADR 0029): once a week, finds where the other agents were wrong (a
 * proposal undone or corrected by a person) and opens at most one draft pull request on
 * mackowski/custodes with prompt fixes and lesson eval cases, through the broker's
 * `pr.draft.create`. T2, `hotl`: the draft is the human gate; the operator marks it ready and merges.
 * Every input is read through the broker (history, timeline, issue, pulls, contents) or from D1
 * read-only; the agent holds no GitHub credential (invariant 1).
 */
export class SelfImprovementAgent extends CustodesAgent<AgentsEnv> {
  readonly manifest = SELF_IMPROVEMENT_MANIFEST;

  /** The supervisor (#135, ADR 0031): judged or exempt, as `supervision.ts` lists it. */
  protected supervision() {
    return supervisionOf(this.env, this.manifest);
  }

  /** A supervisor stop e-mails the operator at once (#135). */
  protected override async onSupervisorStop(stop: SupervisorStop): Promise<void> {
    await mailSupervisorStop(this.env, this.manifest.id, stop, () => this.guard());
  }
  private busy = false;
  /** Tests replace the model transport (deterministic, no network); production uses `fetch`. */
  private modelFetch: typeof fetch | undefined;

  private async spentToday(now: Date): Promise<number> {
    return (await this.ctx.storage.get<number>(`spend:${now.toISOString().slice(0, 10)}`)) ?? 0;
  }

  private async addSpend(now: Date, usd: number): Promise<void> {
    const key = `spend:${now.toISOString().slice(0, 10)}`;
    await this.ctx.storage.put(key, ((await this.ctx.storage.get<number>(key)) ?? 0) + usd);
  }

  /** The model with backlog-review's fallback: Sol through OpenRouter, Sonnet 5.5 through BYOK. */
  private send(): RunDeps['send'] {
    const cfg = {
      accountId: this.env.AI_GATEWAY_ACCOUNT_ID,
      gatewayId: this.env.AI_GATEWAY_ID,
      gatewayToken: this.env.AI_GATEWAY_TOKEN,
      ...(this.modelFetch ? { fetchImpl: this.modelFetch } : {}),
    };
    const primary = new OpenRouterMessages(cfg);
    const gateway = new AnthropicGateway(cfg);
    return withFallback(
      (req) => primary.messages(req),
      // The kill switch again: the primary may have hung until its timeout.
      async (req) => {
        await this.guard();
        return gateway.messages(req);
      },
      FALLBACK_MODEL,
      (err) => {
        console.warn(
          JSON.stringify({
            event: 'self-improvement.model_fallback',
            what: errorType(err),
            model: FALLBACK_MODEL,
          }),
        );
      },
    );
  }

  /** One weekly run; always ends with the e-mail unless the agent is halted. */
  async improve(triggeredBy: Trigger, now = new Date()): Promise<RunOutcome> {
    if (this.busy) return { kind: 'failed', code: 'run_in_progress' };
    this.busy = true;
    const runId = crypto.randomUUID();
    const window = windowOf(now);
    this.noteTask(runId, improvementTask(window));
    let outcome: RunOutcome;
    try {
      const db = this.env.BACKLOG_READ;
      if (db === undefined) throw new SelfImprovementError('backlog_not_bound');
      const backlog = new ReadOnlyBacklog(db);
      const client = new SelfImprovementBrokerClient(this.broker, this.manifest.id, runId);
      outcome = await runSelfImprovement({
        agentId: this.manifest.id,
        runId,
        window,
        guard: () => this.guard(),
        history: (agentId, since, until) => client.history(agentId, since, until),
        verdicts: (since, until) => backlog.verdicts(since, until),
        timeline: (repo, n) => client.timeline(repo, n),
        issue: (repo, n) => client.issue(repo, n),
        openAgentPulls: () => client.openAgentPulls(),
        file: (path) => client.file(path),
        send: this.send(),
        spentToday: () => this.spentToday(now),
        addSpend: (usd) => this.addSpend(now, usd),
        act: (action, before) =>
          this.act(action, runId, triggeredBy, before === undefined ? {} : { before }),
        log: (e) => {
          console.log(JSON.stringify(e));
        },
      });
    } catch (err) {
      outcome = { kind: 'failed', code: codeOf(err) };
    } finally {
      this.busy = false;
    }
    console.log(
      JSON.stringify({
        event: 'self-improvement.run',
        runId,
        trigger: triggeredBy.kind,
        outcome: outcome.kind,
        ...(outcome.kind === 'failed' ? { code: outcome.code } : {}),
        ...(outcome.kind === 'pr' ? { lessons: outcome.lessons } : {}),
        ...(outcome.kind === 'pr' || outcome.kind === 'no_lessons'
          ? { proposals: outcome.proposals }
          : {}),
        ...(outcome.injectionDetected ? { injectionDetected: true } : {}),
      }),
    );
    await this.mail(outcome, window, runId);
    return outcome;
  }

  /** The weekly e-mail (ADR 0029). The kill switch first: a halted agent sends nothing. */
  private async mail(
    outcome: RunOutcome,
    window: ReturnType<typeof windowOf>,
    runId: string,
  ): Promise<void> {
    try {
      await this.guard();
    } catch {
      console.warn(
        JSON.stringify({ event: 'self-improvement.mail_skipped', runId, why: 'halted' }),
      );
      return;
    }
    const { subject, text } = weeklyMail(outcome, window, runId);
    try {
      await this.env.EMAIL.send({
        from: { name: 'Custodes self-improvement', email: this.env.EMAIL_FROM },
        to: this.env.OPERATOR_EMAIL,
        subject,
        text,
      });
    } catch (err) {
      console.warn(
        JSON.stringify({ event: 'self-improvement.mail_failed', runId, what: errorType(err) }),
      );
    }
  }

  override async onRequest(request: Request): Promise<Response> {
    if (this.name !== SELF_IMPROVEMENT_INSTANCE)
      return Response.json({ error: 'unknown instance' }, { status: 404 });
    const runRoute = await this.handleRunRequest(request);
    if (runRoute) return runRoute;
    const url = new URL(request.url);
    // On demand, through the Access-protected gateway only (the Worker has no public route).
    if (request.method === 'POST' && url.pathname.endsWith('/run'))
      return Response.json(await this.improve({ kind: 'manual', ref: 'operator' }));
    return noSuchAction(request) ?? Response.json({ agent: this.manifest.id });
  }
}
