/**
 * cheatsheet-review (ADR 0017): a multi-model review of one pull request, started when the
 * operator adds the trigger label. The webhook is only a hint; the run re-reads the pull request
 * and its timeline through the broker and goes ahead only if the label is still there and the
 * configured actor added it. Each label event is reviewed once. The review is posted through the
 * broker as one `pr.review.inline` (never APPROVE), then the label is removed. A low-quality pull
 * request also produces an e-mail recommending to close it; nothing is closed or unassigned.
 */
import { errorType, invokeAgent, pullThreadFrom, type Turn } from '@custodes/core';
import { AgentHaltedError, CustodesAgent } from '@custodes/core/agent';
import {
  AnthropicChat,
  AnthropicGateway,
  OpenRouterGateway,
  WorkersAiChat,
  type ChatModel,
  type ReviewModel,
} from '@custodes/llm';
import type { BrokerAction, BrokerResponse, FailedJobLog, Trigger } from '@custodes/schema';
import type { AgentsEnv } from '../env.js';
import { instanceOf, noSuchAction, UnknownInstanceError, unknownInstance } from '../instances.js';
import {
  approvalMail,
  partialReviewMail,
  lowQualityMail,
  type Mail,
} from './cheatsheet-review/email.js';
import { addedLines, parsePatch, removedLines } from './cheatsheet-review/diff.js';
import {
  processFacts,
  HUB_LINKS,
  relatedSheets,
  resolutionSection,
  sheetLinks,
  type IssueFacts,
  type Snapshot,
} from './cheatsheet-review/input.js';
import { fetchLink, fetchSource, type ToMarkdown } from './cheatsheet-review/links.js';
import { claimLog, mixedClaimsNote, refutedNote } from './cheatsheet-review/claims.js';
import { sourcesNote } from './cheatsheet-review/sources.js';
import { linksNote, requesterRoles, reviewPipeline } from './cheatsheet-review/pipeline.js';
import { limiter } from './cheatsheet-review/runner.js';
import { checkSuggestions, reviewBody, reviewEvent } from './cheatsheet-review/render.js';
import { fencedLines, isSheet, type ScopedFile } from './cheatsheet-review/scope.js';
import { disclosure, WAITING_UPDATE_LABEL as WAITING_UPDATE } from './pr-gate/rules.js';
import { reviewIssueRefs } from './cheatsheet-review/refs.js';
import {
  earlierSuggestions,
  maintainerRequests,
  suggestedLines,
  sheetSize,
  sizeBefore,
  type MaintainerRequest,
  type SheetSize,
} from './cheatsheet-review/requests.js';
import { describeError } from './triage/errors.js';
import {
  BrokerGitHubReader,
  issueLabels,
  type PublicPull,
  type PullReview,
  type ReviewComment,
} from './triage/github.js';
import {
  brokenAnchorItems,
  ciReport,
  disclosurePlaceholder,
  indexCountItem,
  removedContent,
  removedFacts,
  reviewerFacts,
  reviewerStates,
  type ProcessItem,
} from './cheatsheet-review/process.js';

export { CHEATSHEET_REVIEW_MANIFEST } from '../manifests.js';
import { CHEATSHEET_REVIEW_MANIFEST } from '../manifests.js';

/** At most this many model calls at once: AI Gateway's rate limit is shared by every agent. */
const MAX_CONCURRENT_CALLS = 4;
/** After this long a review still marked `running` was interrupted (operator decision, #127). */
const STALE_RUN_SECONDS = 30 * 60;
/** Changed cheat sheets read in full; a larger PR is still reviewed from its diff. */
const MAX_FULL_FILES = 5;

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
      PRIMARY KEY (pull, label_event)
    )`;
    // Ids and outcomes only, never content; 180 days.
    const cutoff = new Date(Date.now() - 180 * 86_400_000).toISOString();
    this.sql`DELETE FROM reviews WHERE started_at < ${cutoff}`;
  }

  /** The label was added (webhook). Schedules a run; one pending run per pull request. */
  async notify(pull: number): Promise<{ id: string; at: string }> {
    const s = await this.schedule(1, 'review', { pull }, { idempotent: true });
    return { id: s.id, at: new Date(Date.now() + 1_000).toISOString() };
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

  /** Alarm callback. */
  async review(payload: { pull: number }): Promise<void> {
    const r = await this.runReview(payload.pull);
    console.log(
      JSON.stringify({
        event: 'cheatsheet-review.run',
        instance: this.name,
        pull: payload.pull,
        ...r,
      }),
    );
  }

  private clients(): Record<ReviewModel['transport'], ChatModel> {
    const accountId = this.env.AI_GATEWAY_ACCOUNT_ID;
    const gatewayId = this.env.AI_GATEWAY_ID;
    const gatewayToken = this.env.AI_GATEWAY_TOKEN;
    return {
      anthropic: new AnthropicChat(new AnthropicGateway({ accountId, gatewayId, gatewayToken })),
      openrouter: new OpenRouterGateway({ accountId, gatewayId, gatewayToken }),
      'workers-ai': new WorkersAiChat({
        ai: {
          run: (model, inputs, options) =>
            this.env.AI.run(model as never, inputs as never, options),
        },
        gatewayId,
      }),
    };
  }

  async runReview(pull: number): Promise<ReviewOutcome> {
    const trigger = this.trigger;
    if (!trigger)
      return { ok: false, status: 'no_trigger', detail: 'instance has no review trigger' };
    const repo = this.repo;
    const runId = crypto.randomUUID();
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
        this.reviewTurn(repo, pull, trigger, runId, turn, span),
      );
    } catch (err) {
      const detail = describeError(err);
      this.setState({
        ...this.state,
        lastErrors: [`#${pull}: ${detail}`, ...this.state.lastErrors].slice(0, 20),
      });
      return { ok: false, status: err instanceof AgentHaltedError ? 'halted' : 'error', detail };
    }
  }

  private async reviewTurn(
    repo: string,
    pull: number,
    trigger: { label: string; actor: string },
    runId: string,
    turn: Turn,
    span: { set: (k: string, v: string | number | boolean | undefined) => void },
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
    const started = new Date().toISOString();
    this.sql`INSERT INTO reviews (pull, label_event, head_sha, started_at, status)
      VALUES (${pull}, ${labelled.id}, ${headSha}, ${started}, 'running')`;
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
    const snap = await this.snapshot(reader, repo, pr, headSha);

    // 3. Review.
    const result = await reviewPipeline(snap, {
      clients: this.clients(),
      guard: () => this.guard(),
      limit: limiter(MAX_CONCURRENT_CALLS),
      sleep: this.sleep,
      agentId: this.manifest.id,
      runId,
      turn,
      fetchLink: (url) => fetchLink(url, this.fetchImpl),
      fetchSource: (url) => fetchSource(url, this.fetchImpl, this.toMarkdown),
    });
    const models = JSON.stringify(result.outcomes);
    span.set('custodes.review.class', result.changeClass);
    span.set('custodes.review.verdict', result.decision?.verdict);
    span.set('custodes.review.injection_seen', result.injectionSeen);
    span.set('custodes.review.machinery_sentences_removed', result.machinerySentencesRemoved);
    // ADR 0020: hosts, statuses and code reasons only; page text only in model spans under TRACE_PAYLOADS.
    if (result.sources) {
      const fetched = result.sources.fetched.map((x) => `${x.host}:${x.status}`).join(', ');
      span.set('custodes.review.sources', fetched);
      span.set('custodes.review.sources_pass2', result.sources.pass2);
      span.set('custodes.review.sources_added', result.sources.added);
      console.log(
        JSON.stringify({
          event: 'cheatsheet-review.sources',
          runId,
          pull,
          fetched: result.sources.fetched.map((x) => ({
            host: x.host,
            status: x.status,
            ...(x.why ? { why: x.why } : {}),
          })),
          pass2: result.sources.pass2,
          added: result.sources.added,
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
    const hunks = new Map(snap.files.map((f) => [f.file.filename, f.hunks]));
    // Only links the auditor accepted may stay in paste-ready text: `allowed` also holds
    // LOW-AUTHORITY or STALE links, and every fetched link when the auditor was down (#154 review).
    const accepted = new Set(
      result.linkChecks
        .filter((c) => c.status === 'OK' || c.status === 'SAME-RESOURCE')
        .map((c) => c.url),
    );
    const stale = new Set(result.linkChecks.filter((c) => c.status === 'STALE').map((c) => c.url));
    const checked = checkSuggestions(d.suggestions, hunks, accepted, stale);
    const ownPull = pr.user?.login.toLowerCase() === trigger.actor.toLowerCase();
    const event = reviewEvent(d, ownPull, result.blockedBy);
    const body = reviewBody({
      decision: d,
      outcomes: result.outcomes,
      changeClass: result.changeClass,
      classWhy: result.classWhy,
      facts: processFacts(snap).split('\n').slice(1).join('\n'),
      rejected: checked.rejected,
      linkNotes: result.linkNotes,
      linkChecks: result.linkChecks,
      allowed: result.allowed,
      process: snap.process?.items ?? [],
      requesters: requesterRoles(snap.requests ?? []),
      ciLogs: snap.process?.logs ?? [],
    });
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
    const row = this.sql<{ status: string }>`SELECT status FROM reviews
      WHERE pull = ${pull} AND label_event = ${labelEvent}`[0];
    if (row?.status !== 'running')
      return { ok: false, status: 'interrupted', detail: 'reported as interrupted; not posted' };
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
      // #90: on OWASP the operator sees the refuted claims on the approval page.
      const note = `${d.verdict}, ${event}, ${checked.comments.length} inline suggestion(s); run ${runId}${refutedNote(result.claims)}${mixedClaimsNote(result.claimsMixed)}${linksNote(result.linkChecks)}${sourcesNote(result.sources?.fetched)}`;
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
            why: `the broker refused the approval request (HTTP ${asked.status})`,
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
          why: `the broker refused the review (${posted.code})`,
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

  private async snapshot(
    reader: BrokerGitHubReader,
    repo: string,
    pr: Awaited<ReturnType<BrokerGitHubReader['getPull']>>,
    headSha: string,
  ): Promise<Snapshot> {
    const files = await reader.listPullFileDetails(repo, pr.number);
    const unreviewedFiles = Math.max(0, (pr.changed_files ?? files.length) - files.length);
    const contents = new Map<string, string>();
    for (const f of files
      .filter((x) => isSheet(x.filename) && x.status !== 'removed')
      .slice(0, MAX_FULL_FILES))
      contents.set(f.filename, await reader.getFileAtRef(repo, f.filename, headSha));
    const scoped: ScopedFile[] = files.map((file) => ({
      file,
      hunks: parsePatch(file.patch),
      // A sheet beyond MAX_FULL_FILES was not read: its code lines are unknown (reviewed as content).
      codeLines:
        isSheet(file.filename) && file.status !== 'removed' && !contents.has(file.filename)
          ? null
          : fencedLines(contents.get(file.filename) ?? ''),
    }));
    const sheetNames = await reader.listCheatSheets(repo);
    const related = new Map<string, string>();
    for (const name of relatedSheets([...contents.keys()], sheetNames))
      related.set(name, await reader.getCheatSheet(repo, name));
    const author = pr.user?.login ?? '';
    const issues: IssueFacts[] = [];
    for (const n of reviewIssueRefs(pr.body, repo, pr.number)) {
      try {
        const issue = await reader.getIssue(repo, n);
        if (issue.pull_request !== undefined) continue;
        const assignees = (issue.assignees ?? []).map((a) => a.login);
        issues.push({
          number: n,
          state: issue.state ?? 'unknown',
          labels: issueLabels(issue),
          assignees,
          authorAssigned: assignees.some((a) => a.toLowerCase() === author.toLowerCase()),
          ...(resolutionSection(issue.body) ? { resolution: resolutionSection(issue.body) } : {}),
        });
      } catch (err) {
        console.warn(
          JSON.stringify({
            event: 'cheatsheet-review.issue_read_failed',
            issue: n,
            error: errorType(err),
          }),
        );
      }
    }
    // #91: earlier maintainer requests (conversation comments and review summaries) and the size
    // of each changed sheet before and after. A failed read leaves them out, never the review.
    let requests: MaintainerRequest[] = [];
    let requestsTruncated = false;
    let reviews: PullReview[] | null = null;
    let inline: ReviewComment[] = [];
    try {
      const [comments, read] = await Promise.all([
        reader.listComments(repo, pr.number),
        reader.listPullReviews(repo, pr.number),
      ]);
      reviews = read;
      // #161 item 16: inline threads too. Their read failing leaves the rest.
      try {
        inline = await reader.listPullReviewComments(repo, pr.number);
        if (inline.length >= 100) requestsTruncated = true;
      } catch (err) {
        console.warn(
          JSON.stringify({ event: 'cheatsheet-review.threads_read_failed', error: errorType(err) }),
        );
      }
      requests = maintainerRequests(comments, read, author, inline);
      // Both reads return the first 100, oldest first: say so instead of showing stale requests as current.
      if (comments.length >= 100 || reviews.length >= 100) requestsTruncated = true;
    } catch (err) {
      console.warn(
        JSON.stringify({ event: 'cheatsheet-review.requests_read_failed', error: errorType(err) }),
      );
    }
    const sizes: { file: string; base?: SheetSize; head: SheetSize }[] = [];
    // Only published sheets: a draft elsewhere would be compared with a different file. "Before"
    // comes from the head and the diff, never the default branch (#155).
    for (const s of scoped.filter(
      (x) =>
        x.file.status === 'modified' &&
        x.file.filename.startsWith('cheatsheets/') &&
        contents.has(x.file.filename),
    )) {
      const name = s.file.filename.split('/').pop() ?? s.file.filename;
      if (!sheetNames.includes(name) || s.file.filename !== `cheatsheets/${name}`) continue;
      const head = contents.get(s.file.filename) ?? '';
      const base = sizeBefore(
        head,
        addedLines(s.hunks).map((l) => l.text),
        removedLines(s.hunks).map((l) => l.text),
        s.file,
      );
      if (base) sizes.push({ file: s.file.filename, base, head: sheetSize(head) });
    }
    // #161 item 17: a sheet this pull request adds has a size too.
    for (const s of scoped.filter(
      (x) =>
        x.file.status === 'added' &&
        x.file.filename.startsWith('cheatsheets/') &&
        contents.has(x.file.filename),
    ))
      sizes.push({ file: s.file.filename, head: sheetSize(contents.get(s.file.filename) ?? '') });
    // #161 item 18: a hub sheet's coverage is checked against the repository's indexes.
    const indexes = new Map<string, string>();
    if ([...contents.values()].some((t) => sheetLinks(t).size >= HUB_LINKS))
      for (const name of ['IndexTopTen.md', 'IndexProactiveControls.md', 'IndexASVS.md'] as const)
        try {
          indexes.set(name, await reader.getRepoIndex(repo, name));
        } catch (err) {
          console.warn(
            JSON.stringify({ event: 'cheatsheet-review.index_read_failed', error: errorType(err) }),
          );
        }
    const process = await this.processFacts(reader, repo, pr.number, {
      scoped,
      contents,
      related,
      sheetNames,
      reviews,
      author,
    });
    return {
      indexes,
      suggested: suggestedLines(contents, earlierSuggestions(inline, author)),
      process,
      disclosurePlaceholder: disclosurePlaceholder(pr.body ?? ''),
      requests,
      requestsTruncated,
      sizes,
      repo,
      pull: pr.number,
      headSha,
      author,
      title: pr.title,
      body: pr.body ?? '',
      files: scoped,
      contents,
      disclosure: disclosure(pr.body),
      issues,
      sheetNames,
      related,
      unreviewedFiles,
    };
  }

  /**
   * #161 items 9, 16, 17, 22: CI at the head (with the failed jobs' logs), reviewer states, the
   * Index.md count against master and links to headings this pull request removed. A failed read
   * becomes a fact line ("could not be read"), never a failed review.
   */
  private async processFacts(
    reader: BrokerGitHubReader,
    repo: string,
    pull: number,
    x: {
      scoped: readonly ScopedFile[];
      contents: ReadonlyMap<string, string>;
      related: ReadonlyMap<string, string>;
      sheetNames: readonly string[];
      reviews: readonly PullReview[] | null;
      author: string;
    },
  ): Promise<NonNullable<Snapshot['process']>> {
    const items: ProcessItem[] = [];
    const facts: string[] = [];
    let logs: FailedJobLog[] = [];
    const anchor = [...x.contents.keys()][0] ?? x.scoped[0]?.file.filename ?? 'Index.md';
    try {
      const runs = await reader.listPullRuns(repo, pull);
      let ci = ciReport(runs, [], anchor);
      if (ci.items.length > 0) {
        let read: FailedJobLog[] | null = null;
        try {
          read = await reader.listFailedLogs(repo, pull);
        } catch (err) {
          console.warn(
            JSON.stringify({ event: 'cheatsheet-review.ci_logs_failed', error: errorType(err) }),
          );
        }
        ci = ciReport(runs, read, anchor);
      }
      items.push(...ci.items);
      facts.push(...ci.facts);
      logs = ci.logs;
    } catch (err) {
      facts.push('- CI: the workflow runs could not be read; check the pull request by hand.');
      console.warn(
        JSON.stringify({ event: 'cheatsheet-review.ci_read_failed', error: errorType(err) }),
      );
    }
    if (x.reviews) facts.push(...reviewerFacts(reviewerStates(x.reviews, x.author)));
    const index = indexCountItem(x.scoped, x.sheetNames);
    if (index) items.push(index);
    const removed = x.scoped
      .filter((f) => isSheet(f.file.filename))
      .map((f) => removedContent(f.file.filename, f.hunks));
    const heads = new Map<string, string>([
      ...x.contents,
      ...[...x.related].map(([name, text]) => [`cheatsheets/${name}`, text] as const),
    ]);
    items.push(...brokenAnchorItems(removed, heads));
    facts.push(...removedFacts(removed));
    return { items, facts, logs };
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
