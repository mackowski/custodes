/**
 * cheatsheet-review (ADR 0017): a multi-model review of one pull request, started when the
 * operator adds the trigger label. The webhook is only a hint; the run re-reads the pull request
 * and its timeline through the broker and goes ahead only if the label is still there and the
 * configured actor added it. Each label event is reviewed once. The review is posted through the
 * broker as one `pr.review.inline` (never APPROVE), then the label is removed. A low-quality pull
 * request also produces an e-mail recommending to close it; nothing is closed or unassigned.
 */
import { errorType, invokeAgent, pullThreadFrom, type Turn } from '@custodes/core';
import { mailSupervisorStop, type SupervisorStop, supervisionOf } from './supervision.js';
import { AgentHaltedError, CustodesAgent } from '@custodes/core/agent';
import {
  AnthropicChat,
  AnthropicGateway,
  OpenRouterGateway,
  OpenRouterMessages,
  WorkersAiChat,
  withFallback,
  type ChatModel,
  type MessagesRequest,
  type MessagesResponse,
  type ReviewModel,
} from '@custodes/llm';
import type { BrokerAction, BrokerResponse, Trigger } from '@custodes/schema';
import type { AgentsEnv } from '../env.js';
import { instanceOf, noSuchAction, UnknownInstanceError, unknownInstance } from '../instances.js';
import {
  approvalMail,
  partialReviewMail,
  lowQualityMail,
  type Mail,
} from './cheatsheet-review/email.js';
import { fetchLink, fetchSource, type ToMarkdown } from './cheatsheet-review/links.js';
import { claimLog, mixedClaimsNote, refutedNote } from './cheatsheet-review/claims.js';
import { DEEP_FALLBACK, deepSummary, type DeepDeps } from './cheatsheet-review/deep.js';
import { sandboxRunner, type SandboxRunner } from './cheatsheet-review/sandbox.js';
import { linksNote, reviewPipeline } from './cheatsheet-review/pipeline.js';
import { limiter } from './cheatsheet-review/runner.js';
import { OPENROUTER_TIMEOUT_MS } from './cheatsheet-review/lineup.js';
import { WAITING_UPDATE_LABEL as WAITING_UPDATE } from './pr-gate/rules.js';
import { buildSnapshot, reviewTask } from './cheatsheet-review/snapshot.js';
import { composeReview } from './cheatsheet-review/compose.js';
import { describeError } from './triage/errors.js';
import { BrokerGitHubReader, type PublicPull } from './triage/github.js';
import { REVIEW_TIMEOUT_MS, REVIEW_WORKFLOW } from './cheatsheet-review/workflow.js';

/**
 * Review time kept back from the deep loop (ADR 0027): one round's overshoot (a model call or a
 * sandbox run started just before the check), then the claim verifier and the judge at normal
 * latency. It does not cover their timeouts plus fallbacks: if a review ends `timed_out` after a
 * deep stop, raise it. That fails safe: `timed_out`, the operator e-mailed, nothing posted.
 */
const DEEP_RESERVE_MS = 10 * 60_000;

export { CHEATSHEET_REVIEW_MANIFEST } from '../manifests.js';
import { CHEATSHEET_REVIEW_MANIFEST } from '../manifests.js';

/**
 * At most this many model calls at once: AI Gateway's rate limit is shared by every agent. One
 * limiter per Durable Object, since reviews in one repository may now run side by side (ADR 0026).
 */
const MAX_CONCURRENT_CALLS = 4;
/**
 * After this long a review still marked `running` was interrupted (operator decision, #127): twice
 * the review cap (ADR 0026), so it fires only when the run died without the Workflow noticing.
 */
const STALE_RUN_SECONDS = 60 * 60;

interface CheatsheetReviewState {
  lastRunAt: string | null;
  lastErrors: string[];
}

interface ReviewRow {
  pull: number;
  label_event: number;
  head_sha: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  change_class: string | null;
  verdict: string | null;
  event: string | null;
  models: string | null;
  review_url: string | null;
}

export type ReviewOutcome =
  | { ok: true; status: 'posted' | 'mailed_only' | 'awaiting_approval'; detail: string }
  | { ok: false; status: string; detail: string };

export class CheatsheetReviewAgent extends CustodesAgent<AgentsEnv, CheatsheetReviewState> {
  readonly manifest = CHEATSHEET_REVIEW_MANIFEST;

  /** The supervisor (#135, ADR 0031): the review's writes and the deep loop's three tools. */
  protected supervision() {
    return supervisionOf(this.env, this.manifest);
  }

  /** A supervisor stop e-mails the operator at once (#135). */
  protected override async onSupervisorStop(stop: SupervisorStop): Promise<void> {
    await mailSupervisorStop(this.env, this.manifest.id, stop, () => this.guard());
  }
  override initialState: CheatsheetReviewState = { lastRunAt: null, lastErrors: [] };

  /** Injected in tests. */
  protected fetchImpl: typeof fetch = (input, init) => fetch(input, init);
  /**
   * Workers AI document conversion for PDF claim sources (#90), through the one AI Gateway like
   * every other AI binding use (ADR 0015). Injected in tests.
   */
  protected toMarkdown: ToMarkdown = (name, blob) =>
    this.env.AI.toMarkdown({ name, blob }, { gateway: { id: this.env.AI_GATEWAY_ID } });
  protected sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  /** Shared by every review running in this object (ADR 0026). */
  private readonly modelCalls = limiter(MAX_CONCURRENT_CALLS);
  /**
   * At most one deep loop per object (operator decision 1 on ADR 0027): reviews side by side share
   * this instance (ADR 0026), so an in-memory flag is enough.
   */
  private deepRunning = false;

  private get repo(): string {
    return instanceOf(this.name).repo;
  }

  private get trigger(): { label: string; actor: string } | undefined {
    return instanceOf(this.name).reviewTrigger;
  }

  private ensureSchema(): void {
    this.sql`CREATE TABLE IF NOT EXISTS reviews (
      pull INTEGER NOT NULL,
      label_event INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      change_class TEXT,
      verdict TEXT,
      event TEXT,
      models TEXT,
      review_url TEXT,
      workflow_id TEXT,
      PRIMARY KEY (pull, label_event)
    )`;
    // The Workflow instance that runs the review (ADR 0026); added to tables made before it.
    const hasWorkflowId = this.sql<{
      n: number;
    }>`SELECT COUNT(*) AS n FROM pragma_table_info('reviews')
      WHERE name = 'workflow_id'`[0]?.n;
    if (!hasWorkflowId) this.sql`ALTER TABLE reviews ADD COLUMN workflow_id TEXT`;
    // Ids and outcomes only, never content; 180 days.
    const cutoff = new Date(Date.now() - 180 * 86_400_000).toISOString();
    this.sql`DELETE FROM reviews WHERE started_at < ${cutoff}`;
    // The SDK's Workflow tracking rows (pull request number only), kept as long, whatever their
    // status (a run that ends without reporting completion stays `queued` in agents 0.34).
    this.deleteWorkflows({ createdBefore: new Date(cutoff) });
  }

  /**
   * The label was added (webhook). Starts the review as a Workflow (ADR 0026), never as an alarm:
   * an alarm has a 15-minute limit, and its reset would also kill the Workflow's call into this
   * object. Two starts for one label event are harmless: the second run answers `already_reviewed`.
   */
  async notify(pull: number): Promise<{ id: string }> {
    if (!Number.isSafeInteger(pull) || pull <= 0) throw new Error('bad_pull');
    const id = await this.runWorkflow(
      REVIEW_WORKFLOW,
      { pull },
      { metadata: { pull }, agentBinding: 'CheatsheetReviewAgent' },
    );
    return { id };
  }

  /**
   * The review Workflow failed: its step timed out (ADR 0026) or the call into this object broke.
   * The run itself may still be going; its own deadline keeps it from posting. `error` is not
   * logged or mailed: it may quote untrusted input.
   */
  override async onWorkflowError(
    workflowName: string,
    workflowId: string,
    _error: string,
  ): Promise<void> {
    const pull = this.getWorkflow(workflowId)?.metadata?.['pull'];
    console.warn(
      JSON.stringify({
        event: 'cheatsheet-review.workflow-error',
        instance: this.name,
        workflow: workflowName,
        workflowId,
        pull: typeof pull === 'number' ? pull : null,
      }),
    );
    if (typeof pull !== 'number') return;
    this.ensureSchema();
    this.setState({
      ...this.state,
      lastErrors: [`#${pull}: workflow failed`, ...this.state.lastErrors].slice(0, 20),
    });
    // Only this Workflow's own row: a review started by another label event (or a duplicate start)
    // goes on.
    const open = this.sql<{ status: string }>`SELECT status FROM reviews
      WHERE workflow_id = ${workflowId} AND status IN ('running', 'posting')`;
    // No open row: the run had already ended (posted, awaiting approval, mailed; its own outcome
    // stands) or died before writing one (an object reset on the first reads). A neutral e-mail
    // covers both.
    if (open.length === 0) {
      await this.mail(
        partialReviewMail({
          repo: this.repo,
          pull,
          why: 'the review Workflow failed; if no review or approval e-mail for this pull request follows, add the label again',
          outcomes: [],
          decision: undefined,
        }),
      );
      return;
    }
    // A run cut off while posting may already be on GitHub (the wording of checkInterrupted).
    const posting = open.some((r) => r.status === 'posting');
    // Takes the row like checkInterrupted: the run may still be going in this object, and the
    // check before posting refuses any row that is no longer `running`.
    this.sql`UPDATE reviews SET status = 'interrupted', finished_at = ${new Date().toISOString()}
      WHERE workflow_id = ${workflowId} AND status IN ('running', 'posting')`;
    await this.mail(
      partialReviewMail({
        repo: this.repo,
        pull,
        why: posting
          ? 'the review stopped while posting: check the pull request for a review, and wait for a possible approval e-mail, before adding the label again'
          : 'the review stopped before it finished (stuck or a broken run) and posts nothing; remove and add the label again to review it',
        outcomes: [],
        decision: undefined,
      }),
    );
  }

  /**
   * Alarm callback, set when a review starts. A run whose isolate is killed (CPU limit, memory)
   * never reaches its `catch`: the row stays `running`, which also blocks a second run for the
   * same label event, and nobody is told. This marks such a row and tells the operator. It never
   * starts the review again: the `running` row is the lock against two reviews at once.
   */
  async checkInterrupted(payload: { pull: number; labelEvent: number }): Promise<void> {
    const { pull, labelEvent } = payload;
    this.ensureSchema();
    const row = this.sql<{ status: string }>`SELECT status FROM reviews
      WHERE pull = ${pull} AND label_event = ${labelEvent}`[0];
    // `posting`: the run claimed its row and died before recording the outcome.
    if (row?.status !== 'running' && row?.status !== 'posting') return;
    const wasPosting = row.status === 'posting';
    this.sql`UPDATE reviews SET status = 'interrupted', finished_at = ${new Date().toISOString()}
      WHERE pull = ${pull} AND label_event = ${labelEvent} AND status IN ('running', 'posting')`;
    const why = wasPosting
      ? 'the run was interrupted while posting: check the pull request for a review before adding the label again'
      : 'the run was interrupted and did not finish; remove and add the label again to review it';
    this.setState({
      ...this.state,
      lastErrors: [`#${pull}: interrupted`, ...this.state.lastErrors].slice(0, 20),
    });
    console.warn(
      JSON.stringify({ event: 'cheatsheet-review.interrupted', instance: this.name, pull }),
    );
    await this.mail(
      partialReviewMail({ repo: this.repo, pull, why, outcomes: [], decision: undefined }),
    );
  }

  /** One review, called by the review Workflow (ADR 0026). */
  async review(payload: {
    pull: number;
    since?: number;
    workflowId?: string;
  }): Promise<ReviewOutcome> {
    // An RPC boundary: check the arguments (a future `since` would turn the cap off).
    const { pull, since, workflowId } = payload;
    if (!Number.isSafeInteger(pull) || pull <= 0)
      return { ok: false, status: 'bad_request', detail: 'pull' };
    if (since !== undefined && !Number.isSafeInteger(since))
      return { ok: false, status: 'bad_request', detail: 'since' };
    // Clamped, not refused: the Workflow engine's clock may run slightly ahead of this one, and a
    // refusal here would end the review with no e-mail. A future value cannot lift the cap.
    const r = await this.runReview(
      pull,
      since === undefined ? undefined : Math.min(since, Date.now()),
      workflowId,
    );
    console.log(
      JSON.stringify({
        event: 'cheatsheet-review.run',
        instance: this.name,
        pull: payload.pull,
        ...r,
      }),
    );
    return r;
  }

  private clients(): Record<ReviewModel['transport'], ChatModel> {
    const accountId = this.env.AI_GATEWAY_ACCOUNT_ID;
    const gatewayId = this.env.AI_GATEWAY_ID;
    const gatewayToken = this.env.AI_GATEWAY_TOKEN;
    return {
      anthropic: new AnthropicChat(new AnthropicGateway({ accountId, gatewayId, gatewayToken })),
      openrouter: new OpenRouterGateway({
        accountId,
        gatewayId,
        gatewayToken,
        timeoutMs: OPENROUTER_TIMEOUT_MS,
      }),
      'workers-ai': new WorkersAiChat({
        ai: {
          run: (model, inputs, options) =>
            this.env.AI.run(model as never, inputs as never, options),
        },
        gatewayId,
      }),
    };
  }

  /**
   * The deep pass's model call (ADR 0027): Opus through AI Gateway, GPT Sol through OpenRouter on a
   * provider outage (`withFallback`, per round). Injected in tests.
   */
  protected deepSend(): (
    req: MessagesRequest,
    turn: Turn | undefined,
  ) => Promise<MessagesResponse> {
    const cfg = {
      accountId: this.env.AI_GATEWAY_ACCOUNT_ID,
      gatewayId: this.env.AI_GATEWAY_ID,
      gatewayToken: this.env.AI_GATEWAY_TOKEN,
    };
    const opus = new AnthropicGateway(cfg);
    const sol = new OpenRouterMessages(cfg);
    return (req, turn) =>
      withFallback(
        (r) => opus.messages(r, turn),
        // The kill switch again: the primary may have hung until its timeout.
        async (r) => {
          await this.guard();
          return sol.messages(r);
        },
        DEEP_FALLBACK,
        (err) => {
          // The error class, HTTP status and provider error type only, never its text.
          console.warn(
            JSON.stringify({
              event: 'cheatsheet-review.deep_fallback',
              what: errorType(err),
              model: DEEP_FALLBACK,
            }),
          );
        },
      )(req);
  }

  /** The `run_in_sandbox` backend (ADR 0025, 0027); undefined where none is bound. Injected in tests. */
  protected sandbox(): SandboxRunner | undefined {
    return this.env.RUN_SANDBOX ? sandboxRunner(this.env.RUN_SANDBOX) : undefined;
  }

  /** The deep pass's hooks into this object, for the review of one label event. */
  private deepDeps(pull: number, labelEvent: number): DeepDeps {
    const send = this.deepSend();
    return {
      // The kill switch is checked inside the model-call slot (ADR 0026).
      send: (req, turn) =>
        this.modelCalls(async () => {
          await this.guard();
          return send(req, turn);
        }),
      sandbox: this.sandbox(),
      now: () => Date.now(),
      // The guarantees rest on the stored row (ADR 0026): a row taken by onWorkflowError or
      // checkInterrupted will not post, so the loop stops spending. It also stops DEEP_RESERVE_MS
      // before the review cap, so the claim verifier and the judge still finish and pass 1 posts.
      shouldStop: () => {
        const row = this.sql<{ status: string; started_at: string }>`SELECT status, started_at
          FROM reviews WHERE pull = ${pull} AND label_event = ${labelEvent}`[0];
        return (
          row?.status !== 'running' ||
          Date.now() - Date.parse(row.started_at) > REVIEW_TIMEOUT_MS - DEEP_RESERVE_MS
        );
      },
      supervise: (runId, step, record) =>
        this.supervise(runId, { kind: 'tool', name: step.tool, content: step.args }, record),
      acquire: () => {
        if (this.deepRunning) return undefined;
        this.deepRunning = true;
        return () => {
          this.deepRunning = false;
        };
      },
    };
  }

  /**
   * `since`: when the Workflow instance was created (ms), at or before its step's start. The 30-minute cap counts from it, so it always
   * ends before the step's own timeout, even if the first reads were slow (ADR 0026).
   */
  async runReview(pull: number, since?: number, workflowId?: string): Promise<ReviewOutcome> {
    const trigger = this.trigger;
    if (!trigger)
      return { ok: false, status: 'no_trigger', detail: 'instance has no review trigger' };
    const repo = this.repo;
    const runId = crypto.randomUUID();
    this.noteTask(runId, reviewTask(repo, pull));
    const turn = this.turn(repo, pull, runId);
    try {
      await this.guard();
    } catch (err) {
      return { ok: false, status: 'halted', detail: describeError(err) };
    }
    this.ensureSchema();
    this.setState({ ...this.state, lastRunAt: new Date().toISOString() });
    try {
      return await invokeAgent(turn, (span) =>
        this.reviewTurn(repo, pull, trigger, runId, turn, span, since, workflowId),
      );
    } catch (err) {
      const detail = describeError(err);
      this.setState({
        ...this.state,
        lastErrors: [`#${pull}: ${detail}`, ...this.state.lastErrors].slice(0, 20),
      });
      if (err instanceof AgentHaltedError) return { ok: false, status: 'halted', detail };
      // The step still completes, so onWorkflowError never fires: tell the operator here (the error
      // text stays out of the e-mail).
      await this.mail(
        partialReviewMail({
          repo,
          pull,
          why: 'the review failed with an error; if no review is on the pull request and no approval e-mail follows, add the label again',
          outcomes: [],
          decision: undefined,
        }),
      );
      return { ok: false, status: 'error', detail };
    }
  }

  private async reviewTurn(
    repo: string,
    pull: number,
    trigger: { label: string; actor: string },
    runId: string,
    turn: Turn,
    span: { set: (k: string, v: string | number | boolean | undefined) => void },
    since: number | undefined,
    workflowId: string | undefined,
  ): Promise<ReviewOutcome> {
    const reader = new BrokerGitHubReader(this.broker, this.manifest.id, runId).inTurn(turn);

    // 1. Re-check the trigger against GitHub, never the webhook.
    const pr = await reader.getPull(repo, pull);
    if (pr.state !== 'open') return { ok: false, status: 'not_open', detail: pr.state };
    if (!pr.labels.some((l) => l.name === trigger.label))
      return { ok: false, status: 'label_gone', detail: 'trigger label not on the pull request' };
    const timeline = await reader.listTimelineAll(repo, pull);
    // The broker serves at most 1000 events, oldest first: the latest label event may be missing.
    if (timeline.length >= 1_000)
      return { ok: false, status: 'timeline_truncated', detail: 'more than 1000 timeline events' };
    const labelled = timeline
      .filter((e) => e.event === 'labeled' && e.label?.name === trigger.label)
      .at(-1);
    if (labelled?.id === undefined)
      return { ok: false, status: 'no_label_event', detail: 'no labeled event in the timeline' };
    if (labelled.actor?.login.toLowerCase() !== trigger.actor.toLowerCase()) {
      span.set('custodes.review.refused', 'actor');
      return {
        ok: false,
        status: 'wrong_actor',
        detail: 'label not added by the configured actor',
      };
    }
    const done = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM reviews
      WHERE pull = ${pull} AND label_event = ${labelled.id}`[0]?.n;
    if (done)
      return { ok: false, status: 'already_reviewed', detail: `label event ${labelled.id}` };
    const headSha = pr.head.sha;
    // Past the cap already (a slow read): the step may have reported the run failed, so it must
    // not start one now (ADR 0026).
    if (since !== undefined && Date.now() - since > REVIEW_TIMEOUT_MS) {
      // No row, so no backstop: this run reports itself.
      await this.mail(
        partialReviewMail({
          repo,
          pull,
          why: 'the review could not start within 30 minutes and was not run; remove and add the label again to review it',
          outcomes: [],
          decision: undefined,
        }),
      );
      return {
        ok: false,
        status: 'timed_out',
        detail: 'over the review time limit before it started',
      };
    }
    const started = new Date(since ?? Date.now()).toISOString();
    this.sql`INSERT INTO reviews (pull, label_event, head_sha, started_at, status, workflow_id)
      VALUES (${pull}, ${labelled.id}, ${headSha}, ${started}, 'running', ${workflowId ?? null})`;
    // Longer than any real review (model calls are bounded by their timeouts): see checkInterrupted.
    await this.schedule(STALE_RUN_SECONDS, 'checkInterrupted', { pull, labelEvent: labelled.id });
    // Only a row this run still holds: one reported as interrupted keeps that status.
    const finish = (status: string, extra: Partial<ReviewRow> = {}) => {
      this.sql`UPDATE reviews SET status = ${status}, finished_at = ${new Date().toISOString()},
        change_class = ${extra.change_class ?? null}, verdict = ${extra.verdict ?? null},
        event = ${extra.event ?? null}, models = ${extra.models ?? null},
        review_url = ${extra.review_url ?? null}
        WHERE pull = ${pull} AND label_event = ${labelled.id ?? 0}
          AND status IN ('running', 'posting')`;
    };

    try {
      return await this.reviewClaimed(
        repo,
        pull,
        trigger,
        runId,
        turn,
        span,
        reader,
        pr,
        labelled.id,
        finish,
      );
    } catch (err) {
      // A row left `running` would hide the failure; the status endpoint shows `error`.
      finish('error');
      throw err;
    }
  }

  private async reviewClaimed(
    repo: string,
    pull: number,
    trigger: { label: string; actor: string },
    runId: string,
    turn: Turn,
    span: { set: (k: string, v: string | number | boolean | undefined) => void },
    reader: BrokerGitHubReader,
    pr: PublicPull,
    labelEvent: number,
    finish: (status: string, extra?: Partial<ReviewRow>) => void,
  ): Promise<ReviewOutcome> {
    const headSha = pr.head.sha;
    // 2. The frozen snapshot every reviewer sees.
    const snap = await buildSnapshot(reader, repo, pr, headSha);
    this.noteTask(runId, reviewTask(repo, pull, snap.files));

    // 3. Review.
    const result = await reviewPipeline(snap, {
      clients: this.clients(),
      guard: () => this.guard(),
      limit: this.modelCalls,
      sleep: this.sleep,
      agentId: this.manifest.id,
      runId,
      repo,
      turn,
      fetchLink: (url) => fetchLink(url, this.fetchImpl),
      fetchSource: (url) => fetchSource(url, this.fetchImpl, this.toMarkdown),
      deep: this.deepDeps(pull, labelEvent),
    });
    const models = JSON.stringify(result.outcomes);
    span.set('custodes.review.class', result.changeClass);
    span.set('custodes.review.verdict', result.decision?.verdict);
    span.set('custodes.review.injection_seen', result.injectionSeen);
    span.set('custodes.review.machinery_sentences_removed', result.machinerySentencesRemoved);
    // ADR 0027: status, stop reason, counts and hosts only; page text, scripts and sandbox output
    // only in model spans under TRACE_PAYLOADS (ADR 0016).
    if (result.deep) {
      const d = result.deep;
      span.set('custodes.review.deep', d.status);
      if (d.why) span.set('custodes.review.deep_why', d.why);
      span.set('custodes.review.deep_rounds', d.rounds);
      span.set('custodes.review.deep_usd', d.usd);
      span.set('custodes.review.deep_sandbox_runs', d.sandboxRuns);
      span.set('custodes.review.deep_added', d.added);
      span.set(
        'custodes.review.deep_hosts',
        d.fetched.map((x) => `${x.host}:${x.status}`).join(', '),
      );
      // Fields listed, not spread: a field added to DeepLog reaches the logs only when chosen here.
      console.log(
        JSON.stringify({
          event: 'cheatsheet-review.deep',
          runId,
          pull,
          status: d.status,
          why: d.why,
          fetched: d.fetched,
          sandboxRuns: d.sandboxRuns,
          rounds: d.rounds,
          usd: d.usd,
          added: d.added,
        }),
      );
    }
    // #90: ids, counts, verdicts, hosts and code reasons only; never claim or page text.
    const claimed = claimLog(result.claims, result.claimItemsRemoved);
    if (result.claims.length > 0) {
      span.set('custodes.review.claims', result.claims.length);
      span.set('custodes.review.claims_confirmed', claimed.confirmed);
      span.set('custodes.review.claims_refuted', claimed.refuted);
      span.set('custodes.review.claims_not_found', claimed.notFound);
      if (claimed.refutedIds) span.set('custodes.review.claims_refuted_ids', claimed.refutedIds);
      console.log(
        JSON.stringify({ event: 'cheatsheet-review.claims', runId, pull, ...claimed.log }),
      );
    }

    // 4. Not multi-model enough, or no decision: e-mail what there is, publish nothing.
    if (result.breach !== null || !result.decision) {
      const why = result.breach ?? 'no decision';
      // A row the failed Workflow took was already reported (ADR 0026): no second e-mail.
      const mine = this.sql<{ status: string }>`SELECT status FROM reviews
        WHERE pull = ${pull} AND label_event = ${labelEvent}`[0]?.status;
      if (mine !== 'running')
        return { ok: false, status: 'interrupted', detail: 'reported as interrupted; not mailed' };
      await this.mail(
        partialReviewMail({
          repo,
          pull,
          why,
          outcomes: result.outcomes,
          decision: result.decision,
        }),
      );
      finish('mailed_only', { change_class: result.changeClass, models });
      return { ok: true, status: 'mailed_only', detail: why };
    }
    const d = result.decision;

    // 5. Post one review, then remove the label.
    const ownPull = pr.user?.login.toLowerCase() === trigger.actor.toLowerCase();
    const { checked, event, body } = composeReview(snap, result, d, ownPull);
    const trig = { kind: 'webhook' as const, ref: `label:${labelEvent}` };
    // The label is the operator's go-ahead: if it was removed, or the author pushed, during the
    // review, publish nothing (a new label event asks again).
    const now = await reader.getPull(repo, pull);
    if (!now.labels.some((l) => l.name === trigger.label)) {
      finish('cancelled', { change_class: result.changeClass, verdict: d.verdict, models });
      return { ok: false, status: 'cancelled', detail: 'trigger label removed during the review' };
    }
    if (now.head.sha !== headSha || now.state !== 'open') {
      finish('stale', { change_class: result.changeClass, verdict: d.verdict, models });
      return { ok: false, status: 'stale', detail: 'pull request changed during the review' };
    }
    // A run slower than the interrupted-run check was reported to the operator as interrupted,
    // who may have asked for a new review: this one must not post as well. The claim (`posting`)
    // does not stop that check: a run that dies while posting is reported with "check the pull
    // request for a review first", since the review may already be there.
    const row = this.sql<{ status: string; started_at: string; newest: number }>`SELECT status,
      started_at, (SELECT MAX(label_event) FROM reviews
        WHERE pull = ${pull}
          AND status IN ('running', 'posting', 'posted', 'awaiting_approval')) AS newest
      FROM reviews WHERE pull = ${pull} AND label_event = ${labelEvent}`[0];
    if (row?.status !== 'running')
      return { ok: false, status: 'interrupted', detail: 'reported as interrupted; not posted' };
    // Reviews run side by side (ADR 0026): if the label was added again meanwhile, only the review
    // of the newest label event posts: a newer one still in flight, or one that posted or asked
    // for approval (its label removal may not have landed yet). A newer one that failed does not
    // count, so it cannot silence this one.
    if (row.newest !== labelEvent) {
      finish('superseded', { change_class: result.changeClass, verdict: d.verdict, models });
      return { ok: false, status: 'superseded', detail: 'a newer label event is being reviewed' };
    }
    // The review cap (ADR 0026), checked here and before the Workflow's own step timeout, so a
    // run never posts after the operator was told it failed.
    if (Date.now() - Date.parse(row.started_at) > REVIEW_TIMEOUT_MS) {
      finish('timed_out', { change_class: result.changeClass, verdict: d.verdict, models });
      await this.mail(
        partialReviewMail({
          repo,
          pull,
          why: 'the review took longer than 30 minutes and was not posted; remove and add the label again to review it',
          outcomes: [],
          decision: undefined,
        }),
      );
      return { ok: false, status: 'timed_out', detail: 'over the review time limit; not posted' };
    }
    this.sql`UPDATE reviews SET status = 'posting'
      WHERE pull = ${pull} AND label_event = ${labelEvent} AND status = 'running'`;
    const review: Extract<BrokerAction, { type: 'pr.review.inline' }> = {
      type: 'pr.review.inline',
      repo,
      pull,
      commitId: headSha,
      event,
      body,
      comments: checked.comments.map((c) => ({
        path: c.path,
        line: c.line,
        ...(c.startLine !== undefined ? { startLine: c.startLine } : {}),
        side: c.side,
        body: c.body,
      })),
    };
    const posted: BrokerResponse = await this.act(review, runId, trig, { turn });
    // Where the policy asks for the operator's approval (OWASP), the review waits for a click on
    // the e-mailed link; the broker posts exactly this review then (ADR 0017 amendment).
    if (!posted.ok && posted.code === 'approval_required') {
      // The Workflow may have failed during act() and told the operator (ADR 0026): no approval
      // link for a row it took.
      const still = this.sql<{ status: string }>`SELECT status FROM reviews
        WHERE pull = ${pull} AND label_event = ${labelEvent}`[0]?.status;
      if (still !== 'posting')
        return { ok: false, status: 'interrupted', detail: 'reported as interrupted; no approval' };
      // #90: on OWASP the operator sees the refuted claims on the approval page.
      const note = `${d.verdict}, ${event}, ${checked.comments.length} inline suggestion(s); run ${runId}${refutedNote(result.claims)}${mixedClaimsNote(result.claimsMixed)}${linksNote(result.linkChecks)}${result.deep ? `\n\n${deepSummary(result.deep, { hosts: true })}` : ''}`;
      // #161 item 3 (decisions on #161): a REQUEST_CHANGES review and WAITING_UPDATE in one click,
      // review first. The broker holds this bundle to the head commit and the open state only.
      const asked =
        d.verdict === 'REQUEST_CHANGES'
          ? await this.requestWaitingBundle(review, now, note, runId, trig)
          : await this.requestApproval(review, note, runId, trig, { turn });
      if (!asked.ok) {
        await this.mail(
          partialReviewMail({
            repo,
            pull,
            why:
              'error' in asked && asked.error === 'supervisor_hold'
                ? 'the supervisor stopped the approval request (#135; its reason is in the supervisor.verdict log)'
                : `the broker refused the approval request (HTTP ${asked.status})`,
            outcomes: result.outcomes,
            decision: d,
          }),
        );
        finish('post_failed', {
          change_class: result.changeClass,
          verdict: d.verdict,
          event,
          models,
        });
        return { ok: false, status: 'post_failed', detail: `approval request ${asked.status}` };
      }
      const { approval, token } = asked.created;
      const mailed = await this.mail(
        approvalMail({
          repo,
          pull,
          link: `${this.env.APPROVAL_LINK_BASE}/${token}`,
          verdict: d.verdict,
          event,
          suggestions: checked.comments.length,
          expiresAt: approval.expiresAt,
          injectionRoles: result.injectionRoles,
        }),
      );
      finish('awaiting_approval', {
        change_class: result.changeClass,
        verdict: d.verdict,
        event,
        models,
      });
      // Without the e-mail the operator has no link, so this approval can only expire or be
      // rejected (`custodes approvals reject`). Keep the label so the pull request shows it; remove
      // and add it again for a new review and a new link.
      if (mailed) await this.removeTrigger(repo, pull, trigger.label, runId, trig, turn);
      if (d.verdict === 'CLOSE' || d.lowQuality)
        await this.mail(
          lowQualityMail({
            repo,
            pull,
            author: pr.user?.login ?? 'unknown',
            decision: d,
            reviewUrl: undefined,
            issues: snap.issues,
          }),
        );
      return {
        ok: true,
        status: 'awaiting_approval',
        detail: `${d.verdict} ${event} ${checked.comments.length} suggestion(s), approval ${approval.id}${mailed ? '' : ', e-mail failed'}`,
      };
    }
    if (!posted.ok) {
      await this.mail(
        partialReviewMail({
          repo,
          pull,
          why:
            posted.code === 'supervisor_hold'
              ? 'the supervisor stopped the review (#135; its reason is in the supervisor.verdict log)'
              : `the broker refused the review (${posted.code})`,
          outcomes: result.outcomes,
          decision: d,
        }),
      );
      finish('post_failed', {
        change_class: result.changeClass,
        verdict: d.verdict,
        event,
        models,
      });
      return { ok: false, status: 'post_failed', detail: posted.code };
    }
    const reviewUrl = posted.githubUrl;
    finish('posted', {
      change_class: result.changeClass,
      verdict: d.verdict,
      event,
      models,
      review_url: reviewUrl ?? null,
    });
    await this.removeTrigger(repo, pull, trigger.label, runId, trig, turn);
    // #161 item 3: where no approval is needed (the sandbox), the label follows the posted review.
    if (d.verdict === 'REQUEST_CHANGES') {
      const labelled = await this.act(
        { type: 'issue.label.add', repo, issue: pull, labels: [WAITING_UPDATE] },
        runId,
        trig,
        { turn },
      );
      if (!labelled.ok)
        console.warn(
          JSON.stringify({
            event: 'cheatsheet-review.waiting_label_failed',
            runId,
            code: labelled.code,
          }),
        );
    }

    // 6. Low quality: recommend closing, by e-mail only.
    if (d.verdict === 'CLOSE' || d.lowQuality)
      await this.mail(
        lowQualityMail({
          repo,
          pull,
          author: pr.user?.login ?? 'unknown',
          decision: d,
          reviewUrl,
          issues: snap.issues,
        }),
      );
    return {
      ok: true,
      status: 'posted',
      detail: `${d.verdict} ${event} ${checked.comments.length} suggestion(s)`,
    };
  }

  /**
   * #161 item 3: one approval for the review and then `WAITING_UPDATE`. The snapshot is the pull
   * request as just re-read; for a bundle that starts with a review the broker compares only its
   * head commit and state.
   */
  private async requestWaitingBundle(
    review: Extract<BrokerAction, { type: 'pr.review.inline' }>,
    now: PublicPull,
    rationale: string,
    runId: string,
    trig: Trigger,
  ): Promise<Awaited<ReturnType<CheatsheetReviewAgent['requestBundleApproval']>>> {
    const thread = await pullThreadFrom(now, [], []);
    if (!thread.ok) return { ok: false, status: 0, error: thread.reason };
    return this.requestBundleApproval(
      {
        actions: [
          review,
          {
            type: 'issue.label.add',
            repo: review.repo,
            issue: review.pull,
            labels: [WAITING_UPDATE],
          },
        ],
        snapshot: thread.snapshot,
      },
      rationale,
      runId,
      trig,
    );
  }

  /** The review is done (posted or waiting for approval): a new label event asks again. */
  private async removeTrigger(
    repo: string,
    pull: number,
    label: string,
    runId: string,
    trig: Trigger,
    turn: Turn,
  ): Promise<void> {
    const removed = await this.act(
      { type: 'issue.label.remove', repo, issue: pull, labels: [label] },
      runId,
      trig,
      { turn },
    );
    if (!removed.ok)
      console.warn(
        JSON.stringify({
          event: 'cheatsheet-review.label_remove_failed',
          pull,
          code: removed.code,
        }),
      );
  }

  /** Sends one e-mail to the operator; false when it could not be sent (logged). */
  private async mail(m: Mail): Promise<boolean> {
    try {
      await this.guard();
      await this.env.EMAIL.send({
        from: { name: 'Custodes cheatsheet-review', email: this.env.EMAIL_FROM },
        to: this.env.OPERATOR_EMAIL,
        subject: m.subject,
        text: m.text,
        html: m.html,
      });
      return true;
    } catch (err) {
      console.warn(
        JSON.stringify({ event: 'cheatsheet-review.mail_failed', error: describeError(err) }),
      );
      return false;
    }
  }

  /** Status for operators through the Access-protected gateway: ids and outcomes only. */
  override async onRequest(request: Request): Promise<Response> {
    const refused = noSuchAction(request);
    if (refused) return refused;
    try {
      instanceOf(this.name);
    } catch (err) {
      if (err instanceof UnknownInstanceError) return unknownInstance();
      throw err;
    }
    this.ensureSchema();
    return Response.json({
      manifest: this.manifest,
      trigger: this.trigger ?? null,
      state: this.state,
      killSwitch: await this.haltState(),
      reviews: this.sql<ReviewRow>`SELECT * FROM reviews ORDER BY started_at DESC LIMIT 50`,
    });
  }
}
