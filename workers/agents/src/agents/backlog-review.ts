import {
  errorType,
  helpWantedAddProblem,
  MAX_HOTL_WRITES_PER_TREE,
  readAllPages,
  type RunStore,
} from '@custodes/core';
import { CustodesAgent } from '@custodes/core/agent';
import {
  AnthropicGateway,
  OpenRouterMessages,
  withFallback,
  readSnapshot,
  runAgentTree,
  type ChildHook,
  type HostPort,
  type ReadFn,
} from '@custodes/llm';
import {
  BacklogVerdict,
  BrokerAction,
  BrokerReadResponse,
  numberOf,
  type ApprovalBundle,
  type IssueSnapshot,
  type PullSnapshot,
  type BrokerReadRequest,
  type Trigger,
} from '@custodes/schema';
import { BACKLOG_REVIEW_MANIFEST } from '../manifests.js';
import type { AgentsEnv } from '../env.js';
import { sendOperatorMail } from '../operator-mail.js';
import {
  instanceOf,
  noSuchAction,
  OWASP_INSTANCE,
  SANDBOX_INSTANCE,
  UnknownInstanceError,
  unknownInstance,
} from '../instances.js';
import { backlogAgents, OPERATOR_LOGIN, POLICY } from './backlog-review/bundle.js';
import { byHandConfirmed, LookStore, type LookWhy } from './backlog-review/look.js';
import { mailSupervisorStop, type SupervisorStop, supervisionOf } from './supervision.js';
import {
  DEFER_MAX_MS,
  DEFER_REASONS,
  HOTL_CLASSES,
  HOTL_COMMENT_COOLDOWN_MS,
  HOTL_EXEMPT_TYPES,
  HOTL_LABEL_COOLDOWN_MS,
  FULL_REVIEW_LABEL_COOLDOWN_MS,
  fullReviewRunning,
  HOTL_WRITES_PER_DAY,
  hotlClass,
  hotlGuard,
  retryAfter,
  statusPingOf,
  type DeferReason,
  type HotlClass,
} from './backlog-review/hotl.js';
import { DeferredStore } from './backlog-review/deferred.js';
import { raisesToHuman } from './backlog-review/raise.js';
import { changedSince, selectIssues, selectPulls } from './backlog-review/selector.js';
import {
  HEARTBEAT_HOUR,
  hasContent,
  isSummaryHour,
  renderSummary,
  SECTION_CAP,
  warsawHour,
  type LookItem,
  type WaitingItem,
} from './backlog-review/summary.js';

export { raisesToHuman };
import { VerdictStore } from './backlog-review/store.js';
import { BrokerGitHubReader, type PublicIssue, type PublicPull } from './triage/github.js';

export { BACKLOG_REVIEW_MANIFEST };

/**
 * Shadow per instance (#132 cutover, decisions 2026-12-03). In shadow every routed action goes to
 * the D1 digest and nothing reaches GitHub. Live, the HOTL classes (`hotl.ts`) run through the
 * broker within the caps, and every other action of a verdict goes into one broker approval,
 * linked from the summary e-mail (ADR 0033).
 * The sandbox went live with #188; OWASP went live on 2026-12-10 (operator decision on #132,
 * docs/runbooks/backlog-review-cutover.md §3) after the sandbox e2e of HELP_WANTED removal. The
 * operator accepted going live before the sandbox status-ping run (due 2026-12-17) and before the
 * fallback model (FALLBACK_MODEL) passed the eval suite (security review of the fallback, #168 M1).
 * Fallback gate: see the `hotl` hook below and threat model §7.
 * A test pins the set; the broker's policy holds the matching grant.
 */
export const LIVE_INSTANCES: ReadonlySet<string> = new Set([SANDBOX_INSTANCE, OWASP_INSTANCE]);

/** Whether `instance` runs in shadow. An instance not named live is in shadow (fails safe). */
export function inShadow(instance: string): boolean {
  return !LIVE_INSTANCES.has(instance);
}

/**
 * The primary is GPT-6.2 Sol through OpenRouter (`model` in both agent.md files): 34/34 on the
 * suite on 2026-11-30, where Sonnet 5.5 stopped 4 runs on runtime caps (operator decision on #178,
 * after the #132 run review). When OpenRouter fails (transport, 429, 5xx; not OpenRouter's 402), the same
 * request goes to Sonnet 5.5 through AI Gateway BYOK. Same list price.
 */
export const FALLBACK_MODEL = 'claude-sonnet-5-5';

/** `delegate` calls per orchestrator response: below the runtime's MAX_CALLS_PER_ROUND (8). */
export const DELEGATE_BATCH = 4;

/** Lists every open item: earlier than any issue on GitHub, but not the epoch (see openIssues). */
export const LIST_FROM = '2000-01-01T00:00:00Z';

/** Pages of 100 open issues and PRs listed per run; OWASP has about 40 open items in all. */
const MAX_LIST_PAGES = 5;

export interface BacklogRunResult {
  ok: boolean;
  detail: string;
  selected?: number;
  rootRunId?: string;
}

/**
 * backlog-review (#132 v1) on the agent runtime (ADR 0023). One instance per repository
 * (instances.ts); any other instance name is refused, so its run store, daily budget and HOTL cap
 * are the repository's only ones (security review of #166, L1). Runs from its hourly cron or on
 * demand through the Access-protected gateway.
 */
export class BacklogReviewAgent extends CustodesAgent<AgentsEnv> {
  readonly manifest = BACKLOG_REVIEW_MANIFEST;

  /** The supervisor (#135, ADR 0031): its definition lists the tools of every role (`CHARTER_OPTIONS`). */
  protected supervision() {
    return supervisionOf(this.env, this.manifest);
  }

  /** A supervisor stop e-mails the operator at once and goes into the summary e-mail's counts. */
  protected override async onSupervisorStop(stop: SupervisorStop): Promise<void> {
    this.addCounts(
      Object.fromEntries(stop.reasons.map((r) => [`supervisor:${stop.kind}:${r}`, 1])),
    );
    await mailSupervisorStop(this.env, this.manifest.id, stop, () => this.guard());
  }
  private busy = false;
  /** Tests replace the model transport (deterministic, no network); production uses `fetch`. */
  private modelFetch: typeof fetch | undefined;
  /** The time after a child's writes (self-trigger fix); tests replace it. */
  private clock: () => Date = () => new Date();

  /** The repository of this instance; throws for an instance name that is not listed. */
  private get repo(): string {
    const { repo } = instanceOf(this.name);
    if (!this.manifest.repos.includes(repo)) throw new UnknownInstanceError(this.name);
    return repo;
  }

  private get store(): VerdictStore {
    const db = this.env.BACKLOG;
    if (db === undefined) throw new Error('BACKLOG is not bound');
    return new VerdictStore(db);
  }

  /** A read through the broker for one run: data, or the broker's code (never error text). */
  private readFn(): ReadFn {
    return async (runId, req) => {
      const body: BrokerReadRequest = { agentId: this.manifest.id, runId, ...req };
      try {
        const res = await this.broker.fetch('https://broker.internal/v1/read', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const parsed = BrokerReadResponse.safeParse(await res.json());
        if (!parsed.success) return { ok: false, reason: 'invalid broker response' };
        return parsed.data.ok
          ? { ok: true, data: parsed.data.data }
          : { ok: false, reason: parsed.data.code };
      } catch {
        return { ok: false, reason: 'broker unreachable' };
      }
    };
  }

  /** Every open issue of the repository (pull requests dropped by the reader). */
  private async openIssues(runId: string): Promise<PublicIssue[]> {
    const reader = new BrokerGitHubReader(this.broker, this.manifest.id, runId);
    const out: PublicIssue[] = [];
    // Not the epoch: GitHub answers `since=1970-01-01T00:00:00Z` with an empty list (seen on the
    // first OWASP run, 2026-11-26), while any later date returns every open item.
    let since = LIST_FROM;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { issues, resumeAt } = await reader.listUpdatedIssues(this.repo, since);
      for (const i of issues) if (!out.some((o) => o.number === i.number)) out.push(i);
      if (resumeAt === null) return out;
      since = resumeAt;
    }
    return out;
  }

  /** Every open pull request of the repository (#132 v2), as the selector needs them. */
  private async openPulls(runId: string): Promise<PublicPull[]> {
    const reader = new BrokerGitHubReader(this.broker, this.manifest.id, runId);
    return (await reader.listOpenPulls(this.repo)).pulls;
  }

  /**
   * One run: pick the issues and pull requests that are due (code only), and if any, run the
   * orchestrator over them
   * and record each child's verdict in D1. No model call when nothing is due.
   */
  async review(triggeredBy: Trigger, now = new Date()): Promise<BacklogRunResult> {
    // Not ok, so a run that hangs shows in every cron log line until it ends (review of #132 cron).
    if (this.busy) return { ok: false, detail: 'run_in_progress' };
    this.busy = true;
    const listRunId = crypto.randomUUID();
    try {
      await this.guard();
      const store = this.store;
      await store.prune(now);
      const repo = this.repo;
      const open = await this.openIssues(listRunId);
      const pulls = await this.openPulls(listRunId);
      const last = await store.lastVerdicts(repo);
      // Issue and pull request numbers share one sequence in a repository, so one map serves both.
      const updatedAt = new Map([
        ...open.map((i) => [i.number, i.updated_at] as const),
        ...pulls.map((p) => [p.number, p.updated_at] as const),
      ]);

      // Cooldowns from code's side: no second HOTL comment within 5 days, and no second HOTL
      // HELP_WANTED removal within the retention (a maintainer who adds it back meant it).
      // Read from D1 and from this Durable Object's own marks, written before the D1 row, so a
      // failed D1 write cannot reopen a cooldown (security review r3 of #188).
      const ago = (ms: number) => new Date(now.getTime() - ms);
      const done = async (
        type: 'issue.comment' | 'issue.label.remove' | 'issue.label.add',
        since: Date,
      ) =>
        new Set([...(await store.recentHotl(repo, since, type)), ...this.hotlMarks(type, since)]);
      const pinged = await done('issue.comment', ago(HOTL_COMMENT_COOLDOWN_MS));
      const unlabelled = await done('issue.label.remove', ago(HOTL_LABEL_COOLDOWN_MS));
      const reviewAsked = await done('issue.label.add', ago(FULL_REVIEW_LABEL_COOLDOWN_MS));
      const labelled = await done('issue.label.add', ago(HOTL_LABEL_COOLDOWN_MS));
      const cooled: Record<HotlClass, Set<number>> = {
        status_ping: pinged,
        help_wanted_removal: unlabelled,
        full_review_label: reviewAsked,
        ci_approve: new Set(),
        help_wanted_add: labelled,
      };
      // Direct CI approvals of the last 24 hours (ADR 0033): the agent's copy of the broker's cap.
      const ciBefore = this.countMarks('pr.ci.approve', ago(24 * 3_600_000));
      // One full-review add per run, none while a review runs (option D on #212): each review
      // started by the agent gets cheatsheet-review's one deep pass per repository (ADR 0027).
      const reviewRunning = fullReviewRunning(pulls, now);
      const run = { reviewAdds: 0, ci: 0 };
      /** The guard of class `c` on item `n` now (ADR 0033): why it must wait, or null. */
      const guardOf = (c: HotlClass, n: number, snapshot: IssueSnapshot | PullSnapshot) =>
        hotlGuard(c, {
          snapshot,
          now,
          inCooldown: cooled[c].has(n),
          reviewRunning,
          reviewAdds: run.reviewAdds,
          ciToday: ciBefore + run.ci,
        });
      /** Whether the issue's timeline rules out a HOTL HELP_WANTED add (or cannot be read). */
      const helpWantedBlocked = async (n: number) => {
        const read = this.readFn();
        const timeline = await readAllPages((page) =>
          read(listRunId, {
            repo,
            resource: 'timeline',
            number: n,
            query: { per_page: 100, page },
          }),
        );
        return (
          !timeline.ok ||
          helpWantedAddProblem(timeline.items, POLICY.maintainers[repo] ?? []) !== null
        );
      };
      const runStore = await this.runStore();
      const shadow = inShadow(this.name);
      const deferred = new DeferredStore(this.sql.bind(this));
      deferred.prune(now);
      const look = new LookStore(this.sql.bind(this));
      look.prune(now);
      // Deferred HOTL actions first (ADR 0033): no model call; an item that acted is not reviewed
      // again in this run (its write changed it).
      const replayed = shadow
        ? new Set<number>()
        : await this.retryDeferred({
            repo,
            store,
            deferred,
            runStore,
            updatedAt,
            guardOf,
            helpWantedBlocked,
            run,
            triggeredBy,
            now,
          });
      const dueIssues = selectIssues(open, last, now).filter((n) => !replayed.has(n));
      const duePulls = selectPulls(pulls, last, now).filter((n) => !replayed.has(n));
      const selected = dueIssues.length + duePulls.length;
      if (selected === 0) {
        this.setMeta('last_run', now.toISOString());
        return { ok: true, detail: 'nothing due', selected: 0 };
      }

      const { root, roles } = backlogAgents(repo);
      const reads = POLICY.reads[this.manifest.id];
      if (!reads) return { ok: false, detail: 'no read policy' };
      const gateway = new AnthropicGateway({
        accountId: this.env.AI_GATEWAY_ACCOUNT_ID,
        gatewayId: this.env.AI_GATEWAY_ID,
        gatewayToken: this.env.AI_GATEWAY_TOKEN,
        ...(this.modelFetch ? { fetchImpl: this.modelFetch } : {}),
      });
      let fallbacks = 0;
      const primary = new OpenRouterMessages({
        accountId: this.env.AI_GATEWAY_ACCOUNT_ID,
        gatewayId: this.env.AI_GATEWAY_ID,
        gatewayToken: this.env.AI_GATEWAY_TOKEN,
        ...(this.modelFetch ? { fetchImpl: this.modelFetch } : {}),
      });
      const port: HostPort = {
        agentId: this.manifest.id,
        policy: POLICY,
        repos: [repo],
        resources: reads.resources,
        store: runStore,
        operatorLogin: OPERATOR_LOGIN,
        brokerGuard: () => this.guard(),
        supervise: (runId, step) =>
          this.supervise(runId, { kind: 'tool', name: step.tool, content: step.args }),
        read: this.readFn(),
        fallbackModel: FALLBACK_MODEL,
        send: withFallback(
          (req) => primary.messages(req),
          // The kill switch again: the primary may have hung until its timeout (review N1).
          async (req) => {
            await this.guard();
            return gateway.messages(req);
          },
          FALLBACK_MODEL,
          (err) => {
            fallbacks++;
            // The error class, HTTP status and provider error type only, never its text.
            console.warn(
              JSON.stringify({
                event: 'backlog-review.model_fallback',
                what: errorType(err),
                model: FALLBACK_MODEL,
              }),
            );
          },
        ),
        act: (action, runId, snapshot, model) =>
          this.act(action, runId, triggeredBy, {
            ...(snapshot ? { snapshot } : {}),
            ...(model !== undefined ? { model } : {}),
          }),
        // One bundle per verdict (ADR 0033): the token stays in this Durable Object for the
        // summary e-mail; only the approval id and an error enum go back to the runtime.
        requestBundle: (bundle, rationale, runId, model) =>
          this.askApproval(bundle, rationale, runId, triggeredBy, model, now),
        // Never called: backlog-review's policy is bundle-only, and the runtime asks a bundle-only
        // agent for no single approval (a single action is a one-action bundle).
        requestApproval: () => Promise.resolve({ ok: false }),
        now: () => now,
      };

      const counts = { verdicts: 0, stopped: 0, unrecorded: 0 };
      /** The class and the read `updated_at` of each HOTL-class action, for its deferral. */
      const deferInfo = new Map<string, { cls: HotlClass; updatedAt: string }>();
      const deferKey = (n: number, a: BrokerAction) => `${String(n)}|${JSON.stringify(a)}`;
      const hook: ChildHook<BacklogVerdict> = {
        schema: BacklogVerdict,
        // Code raises: anything short of certain, or a state no rule covers, goes to a human.
        raiseNeedsHuman: raisesToHuman,
        // The HOTL classes (shape) and their guards, from typed fields and the broker's read only
        // (ADR 0033): a class whose guard fails is deferred, anything else asks for an approval.
        hotl: async (v, a, snapshot) => {
          const base = { snapshot, now, maintainers: POLICY.maintainers[repo] ?? [] };
          const n = v.target.number;
          // A status ping its guard holds (not quiet, cooldown) leaves a HELP_WANTED removal in the
          // same verdict as the only direct write: it acts instead of asking (ADR 0033).
          const pingWaits =
            statusPingOf(v, base) !== undefined && guardOf('status_ping', n, snapshot) !== null;
          const ctx = { ...base, pingWaits };
          const c = hotlClass(v, a, ctx);
          if (c === undefined) return 'approval';
          // The fallback model has not passed the eval suite (#168 M1): once any call of this run
          // was answered by it, nothing acts directly and nothing is deferred for a replay; the
          // operator decides through an approval (security review of the OWASP switch,
          // 2026-12-10). `fallbacks` counts before the fallback's answer returns: fails safe.
          if (fallbacks > 0) return 'approval';
          // An open linked pull request or a maintainer's removal is no case for a direct add.
          if (c === 'help_wanted_add' && (await helpWantedBlocked(n))) return 'approval';
          deferInfo.set(deferKey(n, a), { cls: c, updatedAt: snapshot.updatedAt });
          // One HOTL write per verdict, the CI approval first (ADR 0033): the full-review label
          // waits for the next run.
          if (
            c === 'full_review_label' &&
            v.actions.some(
              (x) => x.type === 'pr.ci.approve' && hotlClass(v, x, ctx) === 'ci_approve',
            )
          )
            return { defer: 'next_run' };
          // Likewise the status ping first: the label add sorts before it and only the first direct
          // write carries the snapshot, so the broker would refuse the ping.
          if (c === 'help_wanted_add' && statusPingOf(v, base) !== undefined && !pingWaits)
            return { defer: 'next_run' };
          const reason = guardOf(c, n, snapshot);
          if (reason !== null) return { defer: reason };
          if (c === 'full_review_label') run.reviewAdds++;
          if (c === 'ci_approve') run.ci++;
          return 'act';
        },
        // Each verdict is written as its child finishes, so a run cut short keeps what it paid for.
        onResult: async (r) => {
          // A child stopped before its first model call (kill switch, daily budget) or by an
          // error did no review: no row, so the issue stays due (security review r2 of #168, L1).
          // shortcut: an issue whose child keeps erroring after paid rounds is retried first every
          // hour; the tree's usdPerDay bounds it, and a non-zero `unrecorded` across consecutive
          // `backlog-review.run` logs is the signal (security review r3 of #168, L1).
          if (!r.ok) this.addCounts({ [`child:${r.stop}`]: 1 });
          // An approval the broker did not create, once per verdict, for the e-mail (ADR 0033).
          if (r.ok) {
            const failed = approvalFailureOf(r.outcomes);
            if (failed !== undefined) this.addCounts({ [`approval:${failed}`]: 1 });
          }
          if (r.ok)
            for (const o of r.outcomes)
              // A supervisor hold (ADR 0031) wrote nothing: no cooldown, so the item can act at its
              // next re-review, also after a Workers AI outage (security review of 1386ec4).
              if (
                o.route === 'act' &&
                o.detail !== 'supervisor_hold' &&
                !capRefusedLabelAdd(o.action, o.detail)
              )
                this.markHotl(r.target.number, o.action, now);
          // A guardrail block (ADR 0028, #136) is recorded as a stopped row: the same text would be
          // blocked again, so the item waits for a change or the 72-hour re-review, not the next hour.
          // shortcut: a Workers AI outage (fail-closed) parks every item it hit the same way; accepted
          // on #216 (2026-12-11), seen as child:guardrail_blocked in the summary mail.
          if (
            !r.ok &&
            r.stop !== 'guardrail_blocked' &&
            (r.rounds === 0 || r.stop === 'halted' || r.stop === 'error')
          ) {
            counts.unrecorded++;
            return;
          }
          // A tree halted before this answer was routed (a broker call threw, the kill switch)
          // dropped its actions: no row, so the item stays due. A row with an attempted write is
          // kept, for the comment cooldown (lean review of #188).
          if (r.ok && r.halted === true && !r.outcomes.some((o) => o.route === 'act')) {
            this.addCounts({ 'child:halted': 1 });
            counts.unrecorded++;
            return;
          }
          // Self-trigger fix (#132 cutover): after a direct write the item's `updated_at` is the
          // write's, so the row keeps the time after it, and the selector treats only a later
          // change as new. shortcut: someone else's change in the second between the write and
          // this line waits for the 72-hour re-review.
          const wrote = r.ok && r.outcomes.some((o) => o.route === 'act' && o.detail === 'ok');
          const issueUpdatedAt = wrote
            ? this.clock().toISOString()
            : (updatedAt.get(r.target.number) ?? '');
          // The verdict's deferred HOTL actions replace the item's earlier ones (ADR 0033).
          if (r.ok && !shadow) {
            const n = r.target.number;
            deferred.replaceFor(
              n,
              r.outcomes.flatMap((o, position) => {
                const reason = o.detail.slice('deferred:'.length);
                const info = deferInfo.get(deferKey(n, o.brokerAction));
                if (o.route !== 'defer' || info === undefined || !isDeferReason(reason)) return [];
                return [
                  {
                    issue: n,
                    kind: r.target.kind,
                    run_id: r.runId,
                    position,
                    action: JSON.stringify(o.brokerAction),
                    hotl_class: info.cls,
                    reason,
                    retry_after: retryAfter(reason, info.cls, {
                      now,
                      updatedAt: info.updatedAt,
                      ...this.lastWrite(n, o.action),
                    }).toISOString(),
                    first_at: now.toISOString(),
                    item_updated_at: issueUpdatedAt,
                    model: r.model ?? '',
                  },
                ];
              }),
            );
          }
          // A verdict that needs a human but carries no proposal, or names a by-hand move, goes
          // under "Needs a look" (ADR 0033); a by-hand reason only as the broker's reads confirm it.
          if (r.ok && !shadow) {
            const why = await lookWhy(r.output, r.outcomes, (req) => this.readFn()(listRunId, req));
            if (why !== undefined)
              look.add({
                run_id: r.runId,
                issue: r.target.number,
                kind: r.target.kind,
                why,
                at: now.toISOString(),
              });
          }
          try {
            await store.record(r, {
              issueUpdatedAt,
              agentVersion: this.manifest.version,
              now,
            });
            counts[r.ok ? 'verdicts' : 'stopped']++;
          } catch (err) {
            counts.unrecorded++;
            const what = err instanceof Error ? err.name : 'error';
            console.error(
              JSON.stringify({ event: 'backlog-review.record_failed', what, runId: r.runId }),
            );
          }
        },
      };
      // The task is code-built: issue and pull request numbers of this repository only, no text from GitHub.
      // The batch size is code-stated too: more than MAX_CALLS_PER_ROUND tool calls in one response
      // stop the whole run (invalid_args), as the first OWASP run did with 20 at once.
      const list = (ns: number[]) =>
        ns.length > 0 ? ns.map((n) => `#${String(n)}`).join(', ') : 'none';
      const task = `Today is ${now.toISOString().slice(0, 10)}. Review these open items of ${repo}. Issues (target kind "issue"): ${list(dueIssues)}. Pull requests (target kind "pull"): ${list(duePulls)}. Delegate them at most ${String(DELEGATE_BATCH)} per response.`;
      const result = await runAgentTree(port, root, roles, task, {
        shadow,
        hotlExempt: HOTL_EXEMPT_TYPES,
        hotlPerDay: HOTL_WRITES_PER_DAY,
        child: hook,
        // Only the items code selected, each as its own kind: the caps, triage's stream and the
        // pr-gate settle time hold in code.
        allowTarget: (t) =>
          t.repo === repo &&
          (t.kind === 'issue' ? dueIssues.includes(t.number) : duePulls.includes(t.number)),
      });
      const { rootRunId } = result;
      console.log(
        JSON.stringify({
          event: 'backlog-review.run',
          repo,
          rootRunId,
          status: result.status,
          stop: result.stop ?? null,
          selected,
          ...counts,
          // Model calls answered by the fallback, which has not passed the golden suite as primary.
          fallbacks,
        }),
      );
      this.setMeta('last_run', now.toISOString());
      // For the summary e-mail: enums and counts only.
      this.addCounts({
        ...(result.status !== 'done' ? { [`run:${result.stop ?? result.status}`]: 1 } : {}),
        fallbacks,
      });
      return {
        ok: result.status !== 'stopped',
        detail: result.stop ?? result.status,
        selected,
        rootRunId,
      };
    } catch (err) {
      // Ids only: the error class, never its text (it can carry GitHub or gateway output).
      const what = err instanceof Error ? err.name : 'error';
      console.error(JSON.stringify({ event: 'backlog-review.failed', what, listRunId }));
      // A halt is the operator's own act: not repeated in the summary every hour.
      if (what !== 'AgentHaltedError') this.addCounts({ [`run:${what}`]: 1 });
      return { ok: false, detail: what };
    } finally {
      this.busy = false;
    }
  }

  /**
   * Tries the deferred HOTL actions that are due (ADR 0033), with no model call: an item changed
   * since its verdict (or closed) drops them, so the usual re-review decides again; an unchanged
   * one gets a fresh broker read, the class's guard again, a HOTL slot, and the stored action.
   * After DEFER_MAX_MS an action that never acted is left for "Needs a look". Returns the items
   * written to.
   */
  private async retryDeferred(ctx: {
    repo: string;
    store: VerdictStore;
    deferred: DeferredStore;
    runStore: RunStore;
    updatedAt: ReadonlyMap<number, string>;
    guardOf: (c: HotlClass, n: number, s: IssueSnapshot | PullSnapshot) => DeferReason | null;
    helpWantedBlocked: (n: number) => Promise<boolean>;
    run: { reviewAdds: number; ci: number };
    triggeredBy: Trigger;
    now: Date;
  }): Promise<Set<number>> {
    const { repo, deferred, now } = ctx;
    const acted = new Set<number>();
    for (const row of ctx.deferred.due(now)) {
      if (now.getTime() - Date.parse(row.first_at) >= DEFER_MAX_MS) {
        deferred.markNeedsLook(row.id);
        continue;
      }
      // Another row of this item acted in this run: its write changed the item, so this one waits
      // for the next run (one HOTL write per item and run), kept, not dropped as changed.
      if (acted.has(row.issue)) continue;
      const current = ctx.updatedAt.get(row.issue);
      // A row that does not parse is removed, never retried (security review of #225, I2).
      const parsed = BrokerAction.safeParse(parseJson(row.action));
      if (
        current === undefined ||
        changedSince(row.item_updated_at, current) ||
        !parsed.success ||
        !(HOTL_CLASSES as readonly string[]).includes(row.hotl_class)
      ) {
        deferred.remove(row.id);
        continue;
      }
      const action = parsed.data;
      const runId = ctx.runStore.start(this.manifest.id);
      try {
        const snapshot = await readSnapshot({ read: this.readFn() }, runId, {
          repo,
          kind: row.kind,
          number: row.issue,
        });
        // A failed read tries again at the next run.
        if (snapshot === null) continue;
        // Compare with the fresh read too: a change since the run's list read is not seen yet
        // (second security pass on #225, L3).
        if (changedSince(row.item_updated_at, snapshot.updatedAt)) {
          deferred.remove(row.id);
          continue;
        }
        const reason = ctx.guardOf(row.hotl_class, row.issue, snapshot);
        if (reason !== null) {
          deferred.reschedule(
            row.id,
            reason,
            retryAfter(reason, row.hotl_class, {
              now,
              updatedAt: snapshot.updatedAt,
              ...this.lastWrite(row.issue, action.type),
            }),
          );
          continue;
        }
        // The timeline may have changed without the item's updated_at (a cross-reference).
        if (row.hotl_class === 'help_wanted_add' && (await ctx.helpWantedBlocked(row.issue))) {
          deferred.remove(row.id);
          continue;
        }
        await this.guard();
        if (
          !(HOTL_EXEMPT_TYPES as readonly string[]).includes(action.type) &&
          !ctx.runStore.takeHotlSlot(runId, MAX_HOTL_WRITES_PER_TREE, HOTL_WRITES_PER_DAY)
        ) {
          deferred.reschedule(
            row.id,
            'daily_cap',
            retryAfter('daily_cap', row.hotl_class, { now, updatedAt: snapshot.updatedAt }),
          );
          continue;
        }
        if (row.hotl_class === 'full_review_label') ctx.run.reviewAdds++;
        if (row.hotl_class === 'ci_approve') ctx.run.ci++;
        this.noteTask(
          runId,
          `replay of a deferred ${action.type} on ${repo}#${String(row.issue)}, proposed by backlog-review on ${row.first_at.slice(0, 10)}; the item has not changed since; no model call`,
        );
        const res = await this.act(action, runId, ctx.triggeredBy, {
          snapshot,
          ...(row.model !== '' ? { model: row.model } : {}),
        });
        const detail = res.ok ? 'ok' : res.code;
        if (detail !== 'supervisor_hold' && !capRefusedLabelAdd(action.type, detail))
          this.markHotl(row.issue, action.type, now);
        deferred.remove(row.id);
        acted.add(row.issue);
        const wroteAt = res.ok ? this.clock().toISOString() : undefined;
        if (wroteAt !== undefined) deferred.wroteOn(row.issue, wroteAt);
        await ctx.store.replayed(row.run_id, row.position, detail, wroteAt);
      } finally {
        ctx.runStore.finish(runId, 'done');
      }
    }
    return acted;
  }

  /** The last HOTL write of `type` on `issue` by this instance's marks, for a cooldown's end. */
  private lastWrite(issue: number, type: string): { lastWrite?: Date } {
    this.hotlMarksTable();
    const [row] = this.sql<{ at: string | null }>`SELECT MAX(at) AS at FROM hotl_marks
      WHERE issue = ${issue} AND type = ${type}`;
    return row?.at ? { lastWrite: new Date(row.at) } : {};
  }

  /**
   * Asks the broker for one approval of a verdict's bundle (ADR 0033) and keeps its link token in
   * this Durable Object's SQLite (`approval_links`) for the summary e-mail: never in D1, a log or a
   * span. A refusal comes back as an `ApprovalAskFailure` enum, which D1 keeps in the action's
   * detail for the e-mail. A halt is not a failure: it stops the tree.
   */
  private async askApproval(
    bundle: ApprovalBundle,
    rationale: string,
    runId: string,
    triggeredBy: Trigger,
    model: string | undefined,
    now: Date,
  ): Promise<{ ok: boolean; approvalId?: string; error?: ApprovalAskFailure }> {
    let res: Awaited<ReturnType<BacklogReviewAgent['requestBundleApproval']>>;
    try {
      res = await this.requestBundleApproval(bundle, rationale, runId, triggeredBy, model);
    } catch (err) {
      if (err instanceof Error && err.name === 'AgentHaltedError') throw err;
      return { ok: false, error: 'broker_down' };
    }
    if (!res.ok) return { ok: false, error: approvalAskFailure(res.status, res.error) };
    const { approval, token } = res.created;
    const target = bundle.actions[0];
    if (target === undefined) return { ok: false, error: 'refused' };
    this.approvalLinksTable();
    this.sql`INSERT OR REPLACE INTO approval_links
      (approval_id, run_id, kind, issue, token, expires_at, created_at, reported_at)
      VALUES (${approval.id}, ${runId}, ${'headSha' in bundle.snapshot ? 'pull' : 'issue'},
        ${numberOf(target) ?? 0}, ${token}, ${approval.expiresAt}, ${now.toISOString()}, NULL)`;
    // The broker superseded the item's earlier pending approvals (`supersedePending`): their links
    // would only answer "no longer pending", so the e-mail lists the newest one only.
    this.sql`DELETE FROM approval_links
      WHERE issue = ${numberOf(target) ?? 0} AND approval_id != ${approval.id}`;
    // Kept a week past expiry, for the e-mail's "no longer pending" count; tokens of expired approvals
    // are worthless, the broker refuses them.
    const cutoff = new Date(now.getTime() - APPROVAL_LINK_KEEP_MS).toISOString();
    this.sql`DELETE FROM approval_links WHERE expires_at < ${cutoff}`;
    return { ok: true, approvalId: approval.id };
  }

  /**
   * Approval links of this instance (ADR 0033): the approval id, the child run that proposed it
   * (its D1 verdict's `run_id`), the item, the link token, its expiry and when a summary e-mail
   * listed it. The token is a credential for the operator's click: it leaves this table only into
   * the e-mail to the operator.
   */
  private approvalLinksTable(): void {
    this.sql`CREATE TABLE IF NOT EXISTS approval_links (
      approval_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL,
      issue INTEGER NOT NULL, token TEXT NOT NULL, expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL, reported_at TEXT)`;
  }

  /**
   * Every attempted HOTL write of this instance (its repository), kept for the comment and label
   * cooldowns (the longest, 90 days).
   */
  private hotlMarksTable(): void {
    this
      .sql`CREATE TABLE IF NOT EXISTS hotl_marks (issue INTEGER NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL)`;
  }

  private markHotl(issue: number, type: string, now: Date): void {
    this.hotlMarksTable();
    this
      .sql`INSERT INTO hotl_marks (issue, type, at) VALUES (${issue}, ${type}, ${now.toISOString()})`;
    // The longest cooldown (90 days) bounds every mark, the 7-day label add included.
    const cutoff = new Date(now.getTime() - HOTL_LABEL_COOLDOWN_MS).toISOString();
    this.sql`DELETE FROM hotl_marks WHERE at < ${cutoff}`;
  }

  /** How many HOTL writes of `type` this instance attempted since `since` (the CI cap). */
  private countMarks(type: string, since: Date): number {
    this.hotlMarksTable();
    const [row] = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM hotl_marks
      WHERE type = ${type} AND at >= ${since.toISOString()}`;
    return row?.n ?? 0;
  }

  private hotlMarks(type: string, since: Date): number[] {
    this.hotlMarksTable();
    return this.sql<{ issue: number }>`SELECT DISTINCT issue FROM hotl_marks
      WHERE type = ${type} AND at >= ${since.toISOString()}`.map((r) => r.issue);
  }

  /**
   * Stops and fallbacks since the last summary e-mail, in this Durable Object's SQLite: enum keys
   * (`run:<stop>`, `child:<stop>`, `fallbacks`) and counts only.
   */
  private countsTable(): void {
    this.sql`CREATE TABLE IF NOT EXISTS summary_counts (key TEXT PRIMARY KEY, n INTEGER NOT NULL)`;
  }

  private addCounts(add: Record<string, number>): void {
    this.countsTable();
    for (const [key, n] of Object.entries(add))
      if (n > 0)
        this.sql`INSERT INTO summary_counts (key, n) VALUES (${key.slice(0, 60)}, ${n})
          ON CONFLICT (key) DO UPDATE SET n = n + excluded.n`;
  }

  private pendingCounts(): Record<string, number> {
    this.countsTable();
    return Object.fromEntries(
      this.sql<{ key: string; n: number }>`SELECT key, n FROM summary_counts`.map((r) => [
        r.key,
        r.n,
      ]),
    );
  }

  /** Takes off what a sent e-mail reported; counts added while it was sent stay for the next. */
  private settleCounts(sent: Record<string, number>): void {
    for (const [key, n] of Object.entries(sent))
      this.sql`UPDATE summary_counts SET n = n - ${n} WHERE key = ${key}`;
    this.sql`DELETE FROM summary_counts WHERE n <= 0`;
  }

  /** Small facts for the summary e-mail (the last run, the last sent e-mail): ISO times only. */
  private metaTable(): void {
    this.sql`CREATE TABLE IF NOT EXISTS summary_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
  }

  private setMeta(key: 'last_run' | 'last_sent', value: string): void {
    this.metaTable();
    this.sql`INSERT INTO summary_meta (key, value) VALUES (${key}, ${value})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  }

  private meta(key: 'last_run' | 'last_sent'): string | null {
    this.metaTable();
    const [row] = this.sql<{ value: string }>`SELECT value FROM summary_meta WHERE key = ${key}`;
    return row?.value ?? null;
  }

  /**
   * The summary e-mail (#132 cutover, ADR 0033): from the cron only at 07:00 and 16:00 Warsaw time,
   * or on demand (`force`, the operator's `/summary` route). The 07:00 one goes out even on a quiet
   * day (heartbeat); at 16:00 nothing is sent when nothing happened and nothing waits. Each approval
   * link and "Needs a look" item is listed in one e-mail only, at most SECTION_CAP of each, oldest
   * first. The kill switch is checked before the send; a failed send marks nothing, so everything
   * goes into the next e-mail.
   */
  async summary(now = new Date(), force = false): Promise<{ ok: boolean; detail: string }> {
    if (!force && !isSummaryHour(now)) return { ok: true, detail: 'not the hour' };
    try {
      await this.guard();
      const store = this.store;
      const repo = this.repo;
      const at = now.toISOString();
      const hotl = await store.unreportedHotl(repo);
      // Approval links not listed yet and not expired, oldest first (the token stays in this DO).
      this.approvalLinksTable();
      const links = this.sql<{
        approval_id: string;
        run_id: string;
        kind: string;
        issue: number;
        token: string;
      }>`SELECT approval_id, run_id, kind, issue, token FROM approval_links
        WHERE reported_at IS NULL AND expires_at > ${at} ORDER BY created_at, approval_id`;
      const listed = links.slice(0, SECTION_CAP);
      const verdicts = await store.approvalVerdicts(listed.map((l) => l.run_id));
      const waiting: WaitingItem[] = listed.map((l) => {
        const v = verdicts.get(l.run_id);
        return {
          issue: l.issue,
          kind: l.kind === 'pull' ? 'pull' : 'issue',
          state: v?.state ?? '',
          actions: v?.actions ?? [],
          reason: v?.reason ?? '',
          token: l.token,
        };
      });
      const deferredStore = new DeferredStore(this.sql.bind(this));
      const deferredRows = deferredStore.all();
      const byReason = new Map<string, { n: number; oldest: string }>();
      for (const d of deferredRows.filter((x) => x.needs_look === 0)) {
        const was = byReason.get(d.reason);
        byReason.set(d.reason, {
          n: (was?.n ?? 0) + 1,
          oldest: was && was.oldest < d.first_at ? was.oldest : d.first_at,
        });
      }
      const lookStore = new LookStore(this.sql.bind(this));
      const lookDeferred = deferredRows.filter((x) => x.needs_look === 1);
      const lookRows = lookStore.unreported();
      const lookAll: (LookItem & { ref: { deferred: number } | { run: string } })[] = [
        ...lookDeferred.map((d) => ({
          issue: d.issue,
          kind: d.kind,
          why: 'deferred_7_days',
          ref: { deferred: d.id },
        })),
        ...lookRows.map((l) => ({
          issue: l.issue,
          kind: l.kind,
          why: l.why,
          ref: { run: l.run_id },
        })),
      ];
      const look = lookAll.slice(0, SECTION_CAP);
      const counts = this.pendingCounts();
      const approvalCounts = Object.fromEntries(
        Object.entries(counts).filter(([k]) => k.startsWith('approval:')),
      );
      const otherCounts = Object.fromEntries(
        Object.entries(counts).filter(([k]) => !k.startsWith('approval:')),
      );
      // Links past their expiry since the last e-mail: approved, rejected or expired alike, since
      // this agent cannot see the decision (the broker refuses an expired link either way).
      const since = this.meta('last_sent') ?? new Date(0).toISOString();
      const [expired] = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM approval_links
        WHERE expires_at > ${since} AND expires_at <= ${at}`;
      const [pending] = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM approval_links
        WHERE expires_at > ${at}`;
      const input = {
        repo,
        now,
        hotl,
        waiting,
        waitingMore: links.length - listed.length,
        linkBase: this.env.APPROVAL_LINK_BASE,
        deferred: [...byReason].map(([reason, d]) => ({ reason, ...d })),
        look,
        lookMore: lookAll.length - look.length,
        notCreated: Object.fromEntries(
          Object.entries(approvalCounts).map(([k, n]) => [k.slice('approval:'.length), n]),
        ),
        noLongerPending: expired?.n ?? 0,
        counts: otherCounts,
        heartbeat: { lastRun: this.meta('last_run'), pending: pending?.n ?? 0 },
      };
      // The 07:00 cron e-mail goes out on a quiet day too, so a stopped cron shows (ADR 0033).
      const heartbeat = !force && warsawHour(now) === HEARTBEAT_HOUR;
      if (!heartbeat && !hasContent(input)) return { ok: true, detail: 'nothing to report' };
      const mail = renderSummary(input);
      // Again right before the side effect: the reads above may have taken a while.
      await this.guard();
      await sendOperatorMail(this.env, 'backlog-review', mail);
      // Only after a successful send: each item is listed in one e-mail.
      await store.markReported(hotl, at);
      for (const l of listed)
        this
          .sql`UPDATE approval_links SET reported_at = ${at} WHERE approval_id = ${l.approval_id}`;
      deferredStore.markLookReported(
        look.flatMap((l) => ('deferred' in l.ref ? [l.ref.deferred] : [])),
      );
      lookStore.markReported(
        look.flatMap((l) => ('run' in l.ref ? [l.ref.run] : [])),
        at,
      );
      this.settleCounts(counts);
      this.setMeta('last_sent', at);
      console.log(
        JSON.stringify({
          event: 'backlog-review.summary.sent',
          repo,
          actions: hotl.length,
          waiting: listed.length,
          look: look.length,
        }),
      );
      return { ok: true, detail: `sent ${String(hotl.length)} action(s)` };
    } catch (err) {
      // The error class only, never its text.
      const what = err instanceof Error ? err.name : 'error';
      console.warn(JSON.stringify({ event: 'backlog-review.summary.failed', what }));
      return { ok: false, detail: what };
    }
  }

  override async onRequest(request: Request): Promise<Response> {
    try {
      instanceOf(this.name);
    } catch (err) {
      if (err instanceof UnknownInstanceError) return unknownInstance();
      throw err;
    }
    const runRoute = await this.handleRunRequest(request);
    if (runRoute) return runRoute;
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname.endsWith('/run'))
      return Response.json(await this.review({ kind: 'manual', ref: 'operator' }));
    // The summary now, whatever the hour (the sandbox e2e; it e-mails the operator only).
    if (request.method === 'POST' && url.pathname.endsWith('/summary'))
      return Response.json(await this.summary(new Date(), true));
    return (
      noSuchAction(request) ??
      Response.json({ agent: this.manifest.id, shadow: inShadow(this.name) })
    );
  }
}

/**
 * Why the broker made no approval for a bundle (ADR 0033), for the summary e-mail's "approvals not
 * created" section: an enum, never the broker's text.
 */
export type ApprovalAskFailure =
  'pending_cap' | 'rate' | 'stale' | 'broker_down' | 'supervisor_hold' | 'refused';

/** Approval links are kept this long past their expiry (the e-mail's "no longer pending" count). */
export const APPROVAL_LINK_KEEP_MS = 7 * 24 * 3_600_000;

/** The enum for a refused approval request, from the broker's status and reason. */
export function approvalAskFailure(status: number, error?: string): ApprovalAskFailure {
  if (error === 'supervisor_hold') return 'supervisor_hold';
  if (status === 0 || status >= 500 || status === 401) return 'broker_down';
  if (error === 'too many pending approvals') return 'pending_cap';
  if (error === 'too many approval requests this hour') return 'rate';
  if (error?.startsWith('stale') === true) return 'stale';
  return 'refused';
}

/**
 * Why a routed verdict needs a look (ADR 0033), or undefined: a by-hand reason (confirmed by the
 * broker's reads or not), or a verdict that needs a human, or is `ready_to_merge`, with no action
 * that acted, waits for an approval or was deferred.
 */
export async function lookWhy(
  v: BacklogVerdict,
  outcomes: readonly { route: string }[],
  read: Parameters<typeof byHandConfirmed>[2],
): Promise<LookWhy | undefined> {
  if (v.byHand !== undefined)
    return (await byHandConfirmed(v.byHand, v.target, read, OPERATOR_LOGIN))
      ? `by_hand:${v.byHand}`
      : 'by_hand_unconfirmed';
  const proposed = outcomes.some(
    (o) => o.route === 'act' || o.route === 'approval' || o.route === 'defer',
  );
  return (v.needsHuman || v.state === 'ready_to_merge') && !proposed ? 'no_proposal' : undefined;
}

/**
 * Why a verdict's approval was not created (ADR 0033), from its outcomes' details: the
 * `ApprovalAskFailure` enum, `not_requested` (the fresh read failed), or undefined.
 */
export function approvalFailureOf(
  outcomes: readonly { route: string; detail: string }[],
): string | undefined {
  for (const o of outcomes) {
    if (o.route !== 'approval') continue;
    if (o.detail === 'not requested') return 'not_requested';
    if (o.detail.startsWith('approval refused'))
      return o.detail.slice('approval refused:'.length) || 'refused';
  }
  return undefined;
}

/** Whether a deferral detail names a known reason (D1 and the DO keep only these). */
function isDeferReason(x: string): x is DeferReason {
  return (DEFER_REASONS as readonly string[]).includes(x);
}

/**
 * A full-review label add the broker refused (`policy_denied`, always before anything runs on
 * GitHub: the 3/day trigger cap, the 5/day HOTL cap or its own cooldown) starts no agent-side
 * cooldown, so the pull request comes back at the usual 72-hour re-review (operator decision P2 on
 * #132, 2026-12-11; lean review of #212). The broker still counts and enforces its own cooldown.
 * Pings and HELP_WANTED removals keep "whatever the broker answered" (security review r3 of #188).
 */
export function capRefusedLabelAdd(type: string, detail: string): boolean {
  return type === 'issue.label.add' && detail === 'policy_denied';
}

/** JSON.parse that answers undefined for text that is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
