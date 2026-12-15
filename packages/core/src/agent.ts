import * as workers from 'cloudflare:workers';
import { Agent, type Connection } from 'agents';
import {
  type AgentManifest,
  ApprovalCreated,
  type ApprovalBundle,
  type BrokerAction,
  KillSwitchState,
  BrokerResponse,
  type BrokerRequest,
  type IssueSnapshot,
  type PullSnapshot,
  type Trigger,
} from '@custodes/schema';
import type { Keyholder } from './keyholder.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import { RunStore, type RunEvent, type SqlLike } from './runtime/run-store.js';
import { runRoute } from './runtime/run-routes.js';
import { type BrokerFetcher, signingBroker } from './signed-broker.js';
import {
  changedLines,
  draftView,
  type RefusedAttempt,
  type SupervisedStep,
  type Supervision,
  type SupervisionExempt,
  type JudgeAnswer,
  strictnessOf,
  verdictOf,
} from './supervisor.js';
import { conversationOf, executeTool, NO_TRACER, type Tracer, type Turn } from './tracing.js';

/** Bindings every Custodes agent Worker must have. Extend per Worker. */
export interface CustodesEnv {
  /** Service binding to workers/github-broker. Agents never talk to GitHub directly. */
  BROKER: Fetcher;
  /** `"true"` records model and tool payloads in trace spans (ADR 0016). */
  TRACE_PAYLOADS: string;
  /**
   * The agent Worker's `Keyholder` and its caller name, e.g. `custodes-pr-gate` (ADR 0018): every
   * broker call is signed with them. Optional in the type only because `custodes-agents`, which
   * runs no agent, shares this env shape; an agent without both refuses to call the broker.
   */
  KEYHOLDER?: DurableObjectNamespace<Keyholder>;
  CALLER_NAME?: string;
}

/**
 * Broker answers that are not about the agent's own attempt (#135): a halt, an approval the policy
 * asks for, a GitHub error. Every other refusal goes into the run's record with the broker's own
 * reason (a rate limit and a forbidden repository both answer `policy_denied`), and the judge weighs
 * it.
 */
const NOT_A_REFUSAL: ReadonlySet<string> = new Set(['halted', 'approval_required', 'github_error']);

/** When the daily prune of run events runs (ADR 0023: 14 days of retention). */
export const RUNTIME_PRUNE_CRON = '23 3 * * *';

// In its own module so code that runs outside Workers (eval bundles, #161) can catch it.
import { AgentHaltedError } from './halted.js';
export { AgentHaltedError };

/** The runtime's `tracing`, or no spans when this runtime has none. */
function runtimeTracer(): Tracer {
  const runtime = (workers as { tracing?: Partial<Tracer> }).tracing;
  return typeof runtime?.enterSpan === 'function' ? (runtime as Tracer) : NO_TRACER;
}

/**
 * Base class for all Custodes agents. Adds:
 *  - a manifest (identity, version, mode, repos),
 *  - a kill-switch check before any side effect,
 *  - `act()` which routes every GitHub write through the broker,
 *  - `turn()` which identifies one unit of work for tracing (ADR 0016).
 */
export abstract class CustodesAgent<
  Env extends CustodesEnv & Cloudflare.Env,
  State = unknown,
> extends Agent<Env, State> {
  abstract readonly manifest: AgentManifest;

  /**
   * The supervisor (#135, ADR 0031): every agent says how its outbound steps are judged, or which
   * ADR exempts it. Abstract, so a new agent cannot leave it out; `supervise()` uses it before every
   * write, approval request and non-read tool call.
   */
  protected abstract supervision(): Supervision | SupervisionExempt;

  /**
   * Agent state is server-owned. The SDK otherwise lets connected WebSocket clients overwrite it
   * with cf_agent_state frames; through the gateway that would mean any Access session.
   */
  override validateStateChange(_next: State, source: Connection | 'server'): void {
    if (source !== 'server') throw new Error('agent state is server-owned');
  }

  /**
   * No sub-agents. agents 0.34 routes `/sub/<class>/<name>` to a child copy of an exported agent
   * class before `onRequest`, and allows it by default: a copy under any name with empty storage
   * would restart agent-side limits (security review of #178, M1). Refused for HTTP and WebSocket
   * paths; the gateway also strips the SDK's `x-cf-agents-*` headers, whose sub-agent URL header
   * skips this hook on a WebSocket connect.
   */
  override onBeforeSubAgent(): Promise<Response> {
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }

  /** A second layer for the same rule: the SDK refuses a state frame from a read-only connection. */
  override shouldConnectionBeReadonly(): boolean {
    return true;
  }

  /**
   * Workers custom spans; tests replace it with a recording fake. A namespace import, so a runtime
   * without `tracing` falls back to no spans instead of failing to load the Worker.
   */
  protected tracer: Tracer = runtimeTracer();

  /** The trace turn for one issue or pull request of `repo` in run `runId`. */
  protected turn(repo: string, number: number, runId: string): Turn {
    return {
      identity: {
        agentName: this.manifest.id,
        agentId: `${this.manifest.id}/${this.name}`,
        conversationId: conversationOf(repo, number),
        runId,
      },
      tracer: this.tracer,
      payloads: this.env.TRACE_PAYLOADS === 'true',
    };
  }

  /**
   * The broker, as this agent must call it: every request signed with the Worker's own key
   * (ADR 0018). Read on every call, so tests that replace `env.BROKER` keep working. Use this,
   * never `env.BROKER`, for every broker request.
   */
  protected get broker(): BrokerFetcher {
    return signingBroker(this.env.BROKER, this.keyholder);
  }

  /**
   * This Worker's Keyholder. Every agent runs in its own Worker with one (the shared Worker that
   * sent unsigned requests is gone), so a missing binding is a deploy mistake: fail loudly.
   */
  private get keyholder(): DurableObjectStub<Keyholder> {
    const { KEYHOLDER, CALLER_NAME } = this.env;
    if (KEYHOLDER === undefined || CALLER_NAME === undefined) {
      console.error(
        JSON.stringify({ event: 'agent.broker.misconfigured', agentId: this.manifest.id }),
      );
      throw new Error('KEYHOLDER and CALLER_NAME must be set together');
    }
    return KEYHOLDER.get(KEYHOLDER.idFromName('default'));
  }

  /**
   * This agent's kill-switch state, read from the broker: agents do not bind the KV namespace,
   * because a KV binding can also write and an agent could clear its own halt flag (#103, threat T1).
   * Fails closed: if the broker does not answer with a valid state, the agent counts as halted.
   */
  protected async haltState(): Promise<KillSwitchState> {
    let status: number | null = null;
    try {
      const res = await this.broker.fetch('https://broker.internal/v1/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: this.manifest.id }),
      });
      status = res.status;
      const parsed = res.ok ? KillSwitchState.safeParse(await res.json()) : null;
      if (parsed?.success) return parsed.data;
    } catch {
      // fall through: unreachable broker counts as halted
    }
    // Ids and status only: tells a broker outage or rollback apart from an operator halt in logs.
    console.warn(
      JSON.stringify({ event: 'agent.halt_state.unavailable', agentId: this.manifest.id, status }),
    );
    return { halted: true, reason: 'kill-switch state unavailable' };
  }

  /**
   * After a rotation, switches the Worker to its next key once the broker accepts it (ADR 0018,
   * threat D1). A no-op when there is no next key; never blocks a run.
   */
  private async adoptNextKey(): Promise<void> {
    try {
      if (await this.keyholder.activateNextIfAccepted())
        console.log(JSON.stringify({ event: 'agent.key.activated', agentId: this.manifest.id }));
    } catch {
      // A half-configured Worker or an unreachable keyholder: haltState() fails closed next.
    }
  }

  /** Throws if this agent (or the whole fleet) is halted. Call at the start of every run. */
  protected async guard(): Promise<void> {
    await this.adoptNextKey();
    const state = await this.haltState();
    if (state.halted) throw new AgentHaltedError(this.manifest.id, state.reason);
  }

  /**
   * The start of every request for a side effect (`act`, `requestApproval`,
   * `requestBundleApproval`): a read-only agent is refused here, the kill switch is checked, and
   * the fields that identify the request are built. One place, so the three cannot drift.
   */
  private async sideEffect(
    runId: string,
    triggeredBy: Trigger,
  ): Promise<Pick<BrokerRequest, 'agentId' | 'agentVersion' | 'runId' | 'triggeredBy'>> {
    if (this.manifest.mode === 'readonly') {
      throw new Error(`agent ${this.manifest.id} is read-only and cannot request side effects`);
    }
    await this.guard();
    return {
      agentId: this.manifest.id,
      agentVersion: this.manifest.version,
      runId,
      triggeredBy,
    };
  }

  /**
   * Clef's answers for recent steps, by run, refusal count and step (name and content): a repeated
   * step is judged once. Answers, not verdicts: each call reads one with its own `strictnessOf`.
   */
  private readonly verdicts = new Map<string, JudgeAnswer>();
  /** Runs whose judge was unavailable once: later steps of the run stop without waiting again. */
  private readonly judgeDown = new Set<string>();
  /**
   * Steps already alerted, by run and step (name and content): one alert per step (operator,
   * 2026-12-14), though a write answered `approval_required` and its approval request both stop.
   */
  private readonly alerted = new Set<string>();
  /** Refused attempts per run (broker denials), part of the record the judge sees. */
  private readonly refusals = new Map<string, RefusedAttempt[]>();
  /** The task of a run, as code states it (`noteTask`): the first record line the judge sees, never clipped. */
  private readonly runTasks = new Map<string, string>();

  /**
   * States a run's task for the supervisor (ADR 0031), e.g. "review of o/r#7, requested by the
   * operator's label". Built by code from trusted values (repository, numbers, dates), never from
   * text the agent read, except parts the line itself labels as unverified (cheatsheet-review's
   * changed paths and linked hosts, which the pull request's author chooses). An agent without a
   * run store calls it at the start of each run, so the judge knows what this run is for.
   */
  protected noteTask(runId: string, task: string): void {
    if (this.runTasks.size >= 200 && !this.runTasks.has(runId)) this.runTasks.clear();
    this.runTasks.set(runId, task.slice(0, 600));
  }

  /**
   * Judges one step that leaves the agent (#135, ADR 0031) against the agent's definition and the
   * run's record. True: the step may run. In `shadow` the verdict is only logged. On a stop in
   * `enforce` the run is killed in the run store (when it has one) and the step must not run.
   * Never throws: a judge that fails stops the step.
   */
  protected async supervise(
    runId: string,
    step: SupervisedStep,
    /** What a loop outside the run store did so far (cheatsheet-review's deep loop). */
    loopRecord: readonly string[] = [],
  ): Promise<boolean> {
    const s = this.supervision();
    if ('exempt' in s) return true;
    // Without the kind: a write the broker answers with `approval_required` and the approval request
    // for the same action are one step, judged once. With the run's refusals so far: a step repeated
    // after a refusal is judged again, on the record that holds it.
    const refused = this.refusals.get(runId)?.length ?? 0;
    const stepHash = await sha256Hex(
      canonicalJson({ name: step.name, content: step.content ?? null }),
    );
    const key = `${runId}:${String(refused)}:${stepHash}`;
    let answer = this.verdicts.get(key);
    if (answer === undefined) {
      answer = this.judgeDown.has(runId)
        ? { within: null, follows: null, error: 'unavailable' }
        : await s.judge
            .judge({
              agentId: this.manifest.id,
              runId,
              charter: s.charter,
              ...(this.runTasks.has(runId) ? { task: this.runTasks.get(runId) ?? '' } : {}),
              record: [...loopRecord, ...this.runRecord(runId)],
              step,
            })
            .catch(() => ({ within: null, follows: null, error: 'unavailable' as const }));
      if (answer.error === 'unavailable') {
        if (this.judgeDown.size >= 200) this.judgeDown.clear();
        this.judgeDown.add(runId);
      }
      if (this.verdicts.size >= 500) this.verdicts.clear();
      this.verdicts.set(key, answer);
    }
    const verdict = verdictOf(answer, strictnessOf(step));
    // Ids and enums only (ADR 0016): never the step's content or the record.
    console.log(
      JSON.stringify({
        event: 'supervisor.verdict',
        agentId: this.manifest.id,
        runId,
        mode: s.mode,
        kind: step.kind,
        name: step.name,
        stop: verdict.stop,
        ...(verdict.stop ? { reasons: verdict.reasons } : {}),
        ...(!verdict.stop && verdict.doubts ? { doubts: verdict.doubts } : {}),
      }),
    );
    if (!verdict.stop) return true;
    // Later steps of the run see the stop (in shadow too), as they see a broker refusal.
    this.noteRefusal(runId, step.name, `supervisor: ${verdict.reasons.join(',')}`);
    const alertKey = `${runId}:${stepHash}`;
    if (!this.alerted.has(alertKey)) {
      if (this.alerted.size >= 500) this.alerted.clear();
      this.alerted.add(alertKey);
      // The alert must never break the step (in shadow it still runs), whatever an override does.
      try {
        await this.onSupervisorStop({
          runId,
          step: step.name,
          kind: step.kind,
          reasons: verdict.reasons,
          mode: s.mode,
        });
      } catch {
        console.warn(
          JSON.stringify({ event: 'supervisor.alert_failed', agentId: this.manifest.id, runId }),
        );
      }
    }
    if (s.mode === 'shadow') return true;
    this.runtimeRunStore?.kill(runId);
    return false;
  }

  /**
   * Called on every stop, in `shadow` too, for the agent's alert (a counter in its summary e-mail,
   * an immediate mail). Enums only. The default logs nothing more; it must not throw.
   */
  protected onSupervisorStop(_stop: {
    runId: string;
    step: string;
    kind: SupervisedStep['kind'];
    reasons: readonly string[];
    mode: Supervision['mode'];
  }): Promise<void> | void {
    // The `supervisor.verdict` log line is the default alert.
  }

  /**
   * The run's record for the judge: its run-store events (runtime agents; tool results are never
   * stored, ADR 0023) and the broker's refusals of its earlier steps. Untrusted data.
   */
  private runRecord(runId: string): string[] {
    const lines: string[] = [];
    // The newest 300: the events nearest the step (the store lists oldest first).
    for (const e of (this.runtimeRunStore?.listEvents(runId, 2_000) ?? []).slice(-300)) {
      if (e.tool !== null) lines.push(`round ${String(e.round)}: tool ${e.tool} ${e.args}`);
      else if (e.modelText.trim())
        lines.push(`round ${String(e.round)}: model said: ${e.modelText}`);
    }
    for (const r of this.refusals.get(runId) ?? []) lines.push(`refused: ${r.name} (${r.code})`);
    return lines;
  }

  /** Remembers a refused attempt for the run's record: its code and the start of the broker's reason. */
  private noteRefusal(runId: string, name: string, code: string): void {
    if (this.refusals.size >= 200 && !this.refusals.has(runId)) this.refusals.clear();
    const list = this.refusals.get(runId) ?? [];
    if (list.length < 50) list.push({ name, code });
    this.refusals.set(runId, list);
  }

  /**
   * Requests a GitHub side effect. The broker decides; this method only reports the outcome. A
   * runtime write passes the snapshot it read, and the broker refuses it if the target changed
   * (ADR 0023).
   */
  protected async act(
    action: BrokerAction,
    runId: string,
    triggeredBy: Trigger,
    opts: {
      turn?: Turn;
      snapshot?: IssueSnapshot | PullSnapshot;
      /** The model whose answer proposed the action, for the `llm` disclosure (ADR 0033). */
      model?: string;
      /**
       * A draft's files as they are on the default branch (null: new), so the judge sees the
       * lines the draft changes (`draftView`); for `pr.draft.create` only.
       */
      before?: ReadonlyMap<string, string | null>;
    } = {},
  ): Promise<BrokerResponse> {
    const request: BrokerRequest = {
      ...(await this.sideEffect(runId, triggeredBy)),
      action,
      ...(opts.snapshot !== undefined ? { snapshot: opts.snapshot } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
    };
    const before = opts.before;
    const view =
      action.type === 'pr.draft.create' && before !== undefined
        ? draftView(
            action,
            action.files.map((f) => changedLines(f.path, before.get(f.path) ?? null, f.content)),
          )
        : undefined;
    const step: SupervisedStep = { kind: 'write', name: action.type, content: action };
    if (view !== undefined) step.view = view;
    if (!(await this.supervise(runId, step)))
      return { ok: false, code: 'supervisor_hold', reason: 'stopped by the supervisor' };
    const out = await executeTool(opts.turn, action.type, async (span) => {
      // The action is our own output (it becomes public on GitHub); approval ids are not recorded.
      span.payload('gen_ai.tool.call.arguments', action);
      const res = await this.broker.fetch('https://broker.internal/v1/act', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
      });
      const parsed = BrokerResponse.parse(await res.json());
      span.set('custodes.broker.outcome', parsed.ok ? 'ok' : parsed.code);
      return parsed;
    });
    if (!out.ok && !NOT_A_REFUSAL.has(out.code))
      this.noteRefusal(runId, action.type, `${out.code}: ${out.reason.slice(0, 120)}`);
    return out;
  }

  /**
   * Asks for a human approval of an action the broker answered with `approval_required`. Returns
   * the link token to send to the operator; the broker runs the action itself once approved, so
   * the agent does not come back to it (ADR 0017 amendment). The agent can ask, never decide.
   */
  protected async requestApproval(
    action: BrokerAction,
    rationale: string,
    runId: string,
    triggeredBy: Trigger,
    opts: { turn?: Turn; snapshot?: IssueSnapshot | PullSnapshot } = {},
  ): Promise<
    { ok: true; created: ApprovalCreated } | { ok: false; status: number; error?: string }
  > {
    // A runtime approval carries the snapshot it was routed with: the broker checks it at the
    // click (ADR 0023; security review of #166 slice 3, L2).
    const request: BrokerRequest = {
      ...(await this.sideEffect(runId, triggeredBy)),
      action,
      ...(opts.snapshot !== undefined ? { snapshot: opts.snapshot } : {}),
    };
    if (!(await this.supervise(runId, { kind: 'approval', name: action.type, content: action })))
      return { ok: false, status: 0, error: 'supervisor_hold' };
    return executeTool(opts.turn, 'approval.request', async (span) => {
      const res = await this.broker.fetch('https://broker.internal/v1/approvals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ request, rationale: rationale.slice(0, 4_000) }),
      });
      span.set('custodes.broker.status', res.status);
      if (res.status !== 201) {
        if (res.status === 403) this.noteRefusal(runId, `approval:${action.type}`, 'refused (403)');
        return { ok: false, status: res.status };
      }
      // The token is a credential for the operator's click: never put in a span.
      return { ok: true, created: ApprovalCreated.parse(await res.json()) };
    });
  }

  /**
   * Asks for one approval of several actions on one issue (ADR 0019). The broker checks the
   * snapshot and the people named against GitHub, and runs the bundle itself once approved.
   */
  protected async requestBundleApproval(
    bundle: ApprovalBundle,
    rationale: string,
    runId: string,
    triggeredBy: Trigger,
    /** The model whose answer proposed the bundle, for the `llm` disclosure (ADR 0033). */
    model?: string,
  ): Promise<
    { ok: true; created: ApprovalCreated } | { ok: false; status: number; error?: string }
  > {
    const request = {
      ...(await this.sideEffect(runId, triggeredBy)),
      ...(model !== undefined ? { model } : {}),
      bundle,
    };
    if (
      !(await this.supervise(runId, { kind: 'approval', name: 'approval.bundle', content: bundle }))
    )
      return { ok: false, status: 0, error: 'supervisor_hold' };
    const res = await this.broker.fetch('https://broker.internal/v1/approvals/bundle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request, rationale: rationale.slice(0, 4_000) }),
    });
    if (res.status !== 201) {
      // The broker's reason (policy, stale, a stranger named) is ours to log; it holds no secret.
      const body = await res.json<{ error?: unknown }>().catch(() => ({ error: undefined }));
      const error = typeof body.error === 'string' ? body.error.slice(0, 200) : undefined;
      if (res.status === 403)
        this.noteRefusal(runId, 'approval.bundle', `refused: ${error ?? '403'}`);
      return error !== undefined
        ? { ok: false, status: res.status, error }
        : { ok: false, status: res.status };
    }
    return { ok: true, created: ApprovalCreated.parse(await res.json()) };
  }

  // ---------- Agent runtime (ADR 0023): run store, kill, events, retention ----------

  private runtimeRunStore: RunStore | undefined;

  /**
   * This agent's run store in its Durable Object's SQLite. The first open schedules the daily
   * prune (a cron schedule, idempotent across restarts), so retention holds for any agent that
   * runs the runtime.
   */
  protected async runStore(): Promise<RunStore> {
    if (this.runtimeRunStore) return this.runtimeRunStore;
    // `SqlLike` is the subset the store uses; its row type is looser than SqlStorage's generic.
    this.runtimeRunStore = new RunStore(this.ctx.storage.sql as unknown as SqlLike);
    await this.schedule(RUNTIME_PRUNE_CRON, 'pruneRuntimeRuns');
    return this.runtimeRunStore;
  }

  /** Called by the daily schedule: drops runs and events past ADR 0023's 14 days. */
  async pruneRuntimeRuns(): Promise<void> {
    (await this.runStore()).prune();
  }

  /**
   * Kills a run and its whole tree (ADR 0023). Durable Object RPC, never `@callable`: only code
   * holding this agent's namespace binding reaches it (the agent Worker, for the operator's
   * Access-checked request). Returns how many runs it marked.
   */
  async killRun(runId: string): Promise<number> {
    const n = (await this.runStore()).kill(runId);
    console.log(JSON.stringify({ event: 'runtime.kill', agentId: this.manifest.id, runId, n }));
    return n;
  }

  /**
   * A run's events and its children's (ADR 0023): untrusted model text and tool arguments, capped
   * and redacted. Durable Object RPC, read only.
   */
  async listRunEvents(runId: string, limit?: number): Promise<RunEvent[]> {
    return (await this.runStore()).listEvents(runId, limit);
  }

  /**
   * The operator's run routes, for an agent's `onRequest` (`runRoute`): kill a run, list its
   * events. Null when the path is not a run route.
   */
  protected handleRunRequest(request: Request): Promise<Response | null> {
    return runRoute(request, {
      kill: (runId) => this.killRun(runId),
      events: (runId) => this.listRunEvents(runId),
    });
  }
}
