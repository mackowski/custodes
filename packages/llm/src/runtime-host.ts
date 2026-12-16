/**
 * The runtime host (ADR 0023, #140a slice 3): ties the loop, `delegate`, the dispatcher and the
 * run store to one agent, and executes the routes. An agent passes its own primitives as a port
 * (`CustodesAgent` keeps `act`, the approvals and the broker private to the agent), so nothing here
 * holds a credential or calls GitHub: every read and write still goes through the broker.
 */
import {
  approvedAtHead,
  issueThreadFrom,
  MAINTAINER_ASSOCIATIONS,
  MAX_HOTL_WRITES_PER_TREE,
  pullThreadFrom,
  readAllPages,
  routeProposal,
  runGuard,
  runsSettledAt,
  storeLedger,
  type EvidenceChecker,
  type HotlDecision,
  type Route,
  type RunStore,
} from '@custodes/core';
import {
  ApprovalBundle,
  BUNDLE_ORDER,
  CheatSheetFile,
  CheatSheetSearch,
  Proposal,
  ReadQuery,
  type AgentDefinition,
  type BrokerAction,
  type BrokerReadRequest,
  type BrokerResponse,
  type IssueSnapshot,
  type PullSnapshot,
  isTriggerLabel,
  ProposalList,
  type Policy,
  type ProposalTarget,
  type ReadResource,
  type TargetRead,
} from '@custodes/schema';
import { z } from 'zod';
import { childTools, delegateTool, type ChildOutcome } from './delegate.js';
import { isGuardrailBlock, type MessagesRequest, type MessagesResponse } from './gateway.js';
import { costOf, PRICES_USD_PER_MTOK } from './prices.js';
import { defineTool, runWithRestarts, type LoopResult, type RuntimeTool } from './runtime.js';

/** A read through the broker's `/v1/read` for one run: its data, or why it failed (no error text). */
export type ReadFn = (
  runId: string,
  req: Omit<BrokerReadRequest, 'agentId' | 'runId'>,
) => Promise<{ ok: true; data: unknown } | { ok: false; reason: string }>;

/** What the agent lends the host. Each method is the agent's own, broker-backed primitive. */
export interface HostPort {
  agentId: string;
  /**
   * The bundled broker policy: the dispatcher routes with it, the broker still decides.
   * shortcut: a copy older than the broker's can only drop or misroute an action (the broker
   * answers approval_required, or refuses an approval that needs none): never widen. Both answers
   * show in the run's outcomes; the agent redeploys with every policy change (deploy-workers.yml).
   */
  policy: Policy;
  /** The agent's read policy: its repositories and resources. */
  repos: readonly [string, ...string[]];
  resources: readonly ReadResource[];
  store: RunStore;
  /**
   * The operator's GitHub login, from code (ADR 0033): an approving review (`pr.review.approve`)
   * is dropped when this account already approved the head, and always when it is unset.
   */
  operatorLogin?: string;
  /** `CustodesAgent.guard()`: the agent and fleet kill switch through the broker. */
  brokerGuard(): Promise<void>;
  read: ReadFn;
  send(req: MessagesRequest): Promise<MessagesResponse>;
  /** The model `send` falls back to (`withFallback`); priced as itself when it answers. */
  fallbackModel?: string;
  /**
   * `CustodesAgent.act()`. The first write on a target carries the route's snapshot; later writes
   * of the same proposal do not, because the first one changed the target (ADR 0023). `model` is
   * the model that answered the run that proposed it (its definition's or the declared fallback),
   * for the broker's `llm` disclosure (ADR 0033).
   */
  act(
    action: BrokerAction,
    runId: string,
    snapshot?: IssueSnapshot | PullSnapshot,
    model?: string,
  ): Promise<BrokerResponse>;
  /**
   * `CustodesAgent.supervise()` (#135, ADR 0031) for a tool call that is not a broker read: false
   * stops the run. Writes and approvals are judged inside `act()` and the approval methods.
   */
  supervise(runId: string, step: { tool: string; args: unknown }): Promise<boolean>;
  /**
   * `CustodesAgent.requestBundleApproval()`. The agent keeps the link token itself (backlog-review:
   * in its Durable Object's SQLite, ADR 0033): only the approval id comes back here, so no token
   * reaches an outcome, a log or a span. `error` is an enum the agent maps the broker's refusal to.
   */
  requestBundle(
    bundle: ApprovalBundle,
    rationale: string,
    runId: string,
    model?: string,
  ): Promise<{ ok: boolean; approvalId?: string; error?: string }>;
  requestApproval(
    action: BrokerAction,
    rationale: string,
    runId: string,
    snapshot: IssueSnapshot | PullSnapshot,
  ): Promise<{ ok: boolean }>;
  now?: () => Date;
}

/** One bundled agent.md: its frontmatter and its system prompt. */
export interface BundledAgent {
  definition: AgentDefinition;
  prompt: string;
}

/** What happened to one routed action. */
export interface Outcome {
  runId: string;
  target: ProposalTarget;
  action: BrokerAction['type'];
  /** The routed action itself (ids and, for a comment, its body): for an agent's own digest. */
  brokerAction: BrokerAction;
  route: Route['route'];
  /** Drop reason, the broker's answer for act and approval, or `deferred:<reason>`. */
  detail: string;
  /** Digest only: the action's mode (`Route.live`). */
  live?: 'approval' | 'act' | 'defer';
}

export interface TreeResult {
  rootRunId: string;
  status: 'done' | 'stopped' | 'escalated';
  stop?: string;
  outcomes: Outcome[];
  /** Digest routes (shadow, readonly or no policy entry), with their snapshot. */
  digest: Route[];
}

const MAX_OUTPUT_TOKENS = 8_000;

/**
 * How an agent reads its roles' answers (#132: `BacklogVerdict`). The schema extends `Proposal`;
 * the dispatcher gets only the `Proposal` fields. `raiseNeedsHuman` is code: it can raise
 * `needsHuman`, never lower it. `onResult` gets every child's validated answer, or why it stopped,
 * with the outcomes of its routed actions.
 */
export interface ChildHook<T extends Proposal> {
  schema: z.ZodType<T>;
  raiseNeedsHuman?(out: T): boolean;
  /**
   * The agent's HOTL classes and guards (#132 cutover, ADR 0033): whether code lets this action of
   * this answer act directly, sends it for an approval, or defers it. Absent: every action the
   * policy lets act may. When set, the orchestrator's own proposals are dropped.
   */
  hotl?(
    out: T,
    action: BrokerAction,
    snapshot: IssueSnapshot | PullSnapshot,
  ): HotlDecision | Promise<HotlDecision>;
  onResult?(
    r: { rootRunId: string; runId: string; target: ProposalTarget } &
      /** `halted`: the tree was halted (kill switch, a port call threw) when this answer was routed. */
      /** `model`: the model that answered the child last (`act`'s), for deferred actions. */
      (
        | { ok: true; output: T; outcomes: Outcome[]; halted?: boolean; model?: string }
        /** `rounds`: model calls in the child's last attempt (restarts reset it; 0 when it threw). */
        | { ok: false; stop: string; rounds: number }
      ),
  ): void | Promise<void>;
}

/** The trusted task of a child run: built by code from the role, the target and today's date. */
export function childTask(role: string, target: ProposalTarget, today: Date): string {
  // Today's date: rules such as "7 days without activity" need it (#132).
  return `Today is ${today.toISOString().slice(0, 10)}. Assess ${target.kind} #${String(target.number)} in ${target.repo} as ${role}. Read it first, then answer with one proposal.`;
}

/** Whether an answer is about the item the child was given (lean review of #168, 2). */
function sameTarget(a: ProposalTarget, b: ProposalTarget): boolean {
  return a.repo === b.repo && a.kind === b.kind && a.number === b.number;
}

/** The `Proposal` fields of an extended answer, for the dispatcher. */
export function proposalOf(out: Proposal, raise: boolean): Proposal {
  return {
    target: out.target,
    actions: out.actions,
    evidence: out.evidence,
    reason: out.reason,
    needsHuman: out.needsHuman || raise,
  };
}

/**
 * The target as the broker reads it now, with the snapshot the broker checks (`@custodes/core`
 * builds it from the item and its whole thread), or null when a read fails. For an approval asked
 * after a direct write on the same item (ADR 0033): the snapshot the run read is stale by then.
 */
export async function readSnapshot(
  port: Pick<HostPort, 'read'>,
  runId: string,
  target: ProposalTarget,
): Promise<IssueSnapshot | PullSnapshot | null> {
  const { repo, number } = target;
  const read = (req: Omit<BrokerReadRequest, 'agentId' | 'runId'>) => port.read(runId, req);
  const pages = (resource: 'comments' | 'pull_reviews') =>
    readAllPages((page) => read({ repo, resource, number, query: { per_page: 100, page } }));
  const got = await read({ repo, resource: target.kind, number, query: {} });
  if (!got.ok) return null;
  const comments = await pages('comments');
  if (!comments.ok) return null;
  if (target.kind === 'issue') {
    const thread = await issueThreadFrom(got.data, comments.items);
    return thread.ok ? thread.snapshot : null;
  }
  const reviews = await pages('pull_reviews');
  if (!reviews.ok) return null;
  const thread = await pullThreadFrom(got.data, comments.items, reviews.items);
  return thread.ok ? thread.snapshot : null;
}

/**
 * The read tools of one run, one per resource the agent's read policy grants and its agent.md
 * lists. `issue` and `pull` also read the thread and name the target with the snapshot the broker
 * will check (`@custodes/core` builds both), so the dispatcher can route the write.
 */
export function readTools(
  port: Pick<HostPort, 'repos' | 'resources' | 'read'>,
  runId: string,
  names: readonly string[],
): RuntimeTool[] {
  const repo = z.enum(port.repos);
  const read = (req: Omit<BrokerReadRequest, 'agentId' | 'runId'>) => port.read(runId, req);
  const pages = (
    r: string,
    number: number,
    resource: 'comments' | 'pull_files' | 'pull_reviews' | 'pull_review_comments' | 'timeline',
  ) => readAllPages((page) => read({ repo: r, resource, number, query: { per_page: 100, page } }));
  const text = (data: unknown) => JSON.stringify(data);
  /**
   * The fields the model decides on, not GitHub's raw JSON: user objects and URLs would fill the
   * 40k clip and hide the newest comments (lean review of #166 slice 3). Snapshots are still built
   * from the raw data.
   */
  type Raw =
    | {
        number?: unknown;
        title?: unknown;
        state?: unknown;
        labels?: unknown;
        assignees?: unknown;
        user?: unknown;
        created_at?: unknown;
        updated_at?: unknown;
        merged_at?: unknown;
        submitted_at?: unknown;
        commit_id?: unknown;
        head?: { sha?: unknown } | null;
        author_association?: unknown;
        body?: unknown;
      }
    | null
    | undefined;
  const login = (u: unknown) => (u as { login?: unknown } | null | undefined)?.login ?? null;
  /** One long body must not push the rest of the thread past the 40k clip. */
  const BODY_MAX = 4_000;
  const body = (b: unknown) =>
    typeof b === 'string' && b.length > BODY_MAX
      ? `${b.slice(0, BODY_MAX)} [... ${String(b.length - BODY_MAX)} characters cut]`
      : (b ?? null);
  const labelNames = (l: unknown) =>
    Array.isArray(l)
      ? l.map((x) => (typeof x === 'string' ? x : ((x as { name?: unknown } | null)?.name ?? null)))
      : [];
  const item = (d: unknown) => {
    const x = d as Raw;
    return {
      number: x?.number ?? null,
      title: x?.title ?? null,
      state: x?.state ?? null,
      labels: labelNames(x?.labels),
      author: login(x?.user),
      // Who is assigned: a pull request's author on the issue it links (#132, run of 2026-12-02).
      assignees: Array.isArray(x?.assignees) ? x.assignees.map(login) : [],
      author_association: x?.author_association ?? null,
      created_at: x?.created_at ?? null,
      updated_at: x?.updated_at ?? null,
      ...(x?.merged_at !== undefined ? { merged_at: x.merged_at } : {}),
      // A pull request's head: what pull_compare and pr.ci.approve are about (#132 v2).
      ...(x?.head?.sha !== undefined ? { head_sha: x.head.sha } : {}),
      body: body(x?.body),
    };
  };
  const comment = (d: unknown) => {
    const x = d as Raw;
    return {
      author: login(x?.user),
      author_association: x?.author_association ?? null,
      created_at: x?.created_at ?? null,
      body: body(x?.body),
    };
  };
  const review = (d: unknown) => {
    const x = d as Raw;
    return {
      author: login(x?.user),
      author_association: x?.author_association ?? null,
      state: x?.state ?? null,
      submitted_at: x?.submitted_at ?? null,
      // The commit the review was given at: the base of a light re-review (#132 v2).
      commit_id: x?.commit_id ?? null,
      body: body(x?.body),
    };
  };
  /**
   * One inline review comment (#132 v2, operator decision 2026-12-01 in PR #180): who said what,
   * where and in reply to what. No diff hunk, URLs or reactions; the body is the commenter's text
   * and reaches the model inside `untrusted()` like every tool result.
   */
  const reviewComment = (d: unknown) => {
    const x = d as {
      id?: unknown;
      pull_request_review_id?: unknown;
      in_reply_to_id?: unknown;
      user?: unknown;
      author_association?: unknown;
      path?: unknown;
      line?: unknown;
      original_line?: unknown;
      commit_id?: unknown;
      original_commit_id?: unknown;
      created_at?: unknown;
      body?: unknown;
    } | null;
    return {
      id: x?.id ?? null,
      review_id: x?.pull_request_review_id ?? null,
      in_reply_to_id: x?.in_reply_to_id ?? null,
      author: login(x?.user),
      author_association: x?.author_association ?? null,
      path: x?.path ?? null,
      // Where it was written: GitHub moves `line` and `commit_id` along with later pushes (and
      // nulls `line` when the code went away), so "did the author push since" needs the originals.
      line: x?.original_line ?? x?.line ?? null,
      commit_id: x?.original_commit_id ?? x?.commit_id ?? null,
      created_at: x?.created_at ?? null,
      body: body(x?.body),
    };
  };
  /**
   * One timeline event as the fields the model decides on. Raw events embed the whole source issue
   * or PR (body included) in every cross-reference, so one page of a long thread passed the 40k
   * clip and hid the newest events, the linked PRs among them (#132 run of 2026-11-26: 2789,
   * 2793, 2856). Comment bodies are in the `issue` tool; here only who and when.
   */
  const timelineEvent = (d: unknown) => {
    const x = d as {
      event?: unknown;
      created_at?: unknown;
      actor?: unknown;
      user?: unknown;
      label?: { name?: unknown } | null;
      assignee?: unknown;
      state_reason?: unknown;
      /** A pull request's timeline (#132 v2): reviews, commits and review requests. */
      state?: unknown;
      submitted_at?: unknown;
      author?: { date?: unknown } | null;
      committer?: { date?: unknown } | null;
      requested_reviewer?: unknown;
      parents?: unknown;
      source?: {
        issue?: {
          number?: unknown;
          title?: unknown;
          state?: unknown;
          updated_at?: unknown;
          pull_request?: { merged_at?: unknown } | null;
          repository?: { full_name?: unknown } | null;
        } | null;
      } | null;
    } | null;
    const src = x?.source?.issue;
    // A review carries its time in submitted_at and a commit in its committer's date: without them
    // "the author pushed after changes were requested" cannot be told apart (#132 v2). Commit
    // messages and review bodies stay out, as comment bodies do.
    const at = x?.created_at ?? x?.submitted_at ?? x?.committer?.date ?? x?.author?.date ?? null;
    return {
      event: x?.event ?? null,
      created_at: at,
      actor: login(x?.actor) ?? login(x?.user),
      ...(x?.label ? { label: x.label.name ?? null } : {}),
      ...(x?.assignee ? { assignee: login(x.assignee) } : {}),
      ...(x?.state_reason ? { state_reason: x.state_reason } : {}),
      ...(x?.event === 'reviewed' && x.state ? { review_state: x.state } : {}),
      // "Update branch" adds a merge commit from the base: not an answer to a review (lean review
      // of #180). A commit's time is when it was made, not when it was pushed.
      ...(x?.event === 'committed' && Array.isArray(x.parents) && x.parents.length > 1
        ? { merge: true }
        : {}),
      ...(x?.requested_reviewer ? { requested_reviewer: login(x.requested_reviewer) } : {}),
      ...(src
        ? {
            source: {
              repo: src.repository?.full_name ?? null,
              number: src.number ?? null,
              kind: src.pull_request ? 'pull' : 'issue',
              title: src.title ?? null,
              state: src.state ?? null,
              updated_at: src.updated_at ?? null,
              ...(src.pull_request ? { merged_at: src.pull_request.merged_at ?? null } : {}),
            },
          }
        : {}),
    };
  };
  const failed = (reason: string) => ({ content: `read failed: ${reason}`, failed: true });
  const numbered = z.strictObject({
    repo,
    number: z.number().int().positive(),
    page: ReadQuery.shape.page,
  });
  const listed = z.strictObject({
    repo,
    page: ReadQuery.shape.page,
    state: ReadQuery.shape.state,
  });

  const all: Partial<Record<ReadResource, RuntimeTool>> = {
    issue: defineTool({
      name: 'issue',
      description: 'Read one issue with all its comments.',
      args: z.strictObject({ repo, number: z.number().int().positive() }),
      async run({ repo: r, number }) {
        const got = await read({ repo: r, resource: 'issue', number, query: {} });
        if (!got.ok) return failed(got.reason);
        const comments = await pages(r, number, 'comments');
        if (!comments.ok) return failed(comments.reason);
        const thread = await issueThreadFrom(got.data, comments.items);
        const content = text({ issue: item(got.data), comments: comments.items.map(comment) });
        if (!thread.ok) return { content };
        const read_: TargetRead = {
          target: { repo: r, kind: 'issue', number },
          snapshot: thread.snapshot,
        };
        return { content, read: read_ };
      },
    }),
    pull: defineTool({
      name: 'pull',
      description:
        'Read one pull request with its conversation and reviews. `standing_changes_requested` (computed by code) lists the maintainers whose latest review still requests changes.',
      args: z.strictObject({ repo, number: z.number().int().positive() }),
      async run({ repo: r, number }) {
        const got = await read({ repo: r, resource: 'pull', number, query: {} });
        if (!got.ok) return failed(got.reason);
        const comments = await pages(r, number, 'comments');
        if (!comments.ok) return failed(comments.reason);
        const reviews = await pages(r, number, 'pull_reviews');
        if (!reviews.ok) return failed(reviews.reason);
        const thread = await pullThreadFrom(got.data, comments.items, reviews.items);
        // First: clip() keeps the head of a long result, and this is what rule 6 rests on.
        const content = text({
          standing_changes_requested: standingChangesRequested(reviews.items),
          pull: item(got.data),
          comments: comments.items.map(comment),
          reviews: reviews.items.map(review),
        });
        if (!thread.ok) return { content };
        const read_: TargetRead = {
          target: { repo: r, kind: 'pull', number },
          snapshot: thread.snapshot,
        };
        return { content, read: read_ };
      },
    }),
    cheatsheet: defineTool({
      name: 'cheatsheet',
      description: 'Read one cheat sheet from the default branch.',
      args: z.strictObject({ repo, file: CheatSheetFile }),
      async run({ repo: r, file }) {
        const got = await read({ repo: r, resource: 'cheatsheet', file, query: {} });
        return got.ok ? { content: text(got.data) } : failed(got.reason);
      },
    }),
    cheatsheet_search: defineTool({
      name: 'cheatsheet_search',
      description: 'Search the cheat sheets by words (no operators).',
      args: z.strictObject({ repo, search: CheatSheetSearch }),
      async run({ repo: r, search }) {
        const got = await read({ repo: r, resource: 'cheatsheet_search', search, query: {} });
        return got.ok ? { content: text(got.data) } : failed(got.reason);
      },
    }),
  };
  const shape: Partial<Record<ReadResource, (d: unknown) => unknown>> = {
    comments: comment,
    pull_reviews: review,
  };
  /**
   * What a pull request changed since an earlier commit (#132 v2): the light re-review reads only
   * this. `light_review_allowed` is computed here, not by the model: at most LIGHT_REVIEW_MAX_LINES
   * changed lines, only modified or renamed files with a patch, a non-empty `ahead` comparison, and a
   * base at the latest maintainer CHANGES_REQUESTED, APPROVED or COMMENTED-with-a-body review.
   */
  all.pull_compare = defineTool({
    name: 'pull_compare',
    description:
      "Read what a pull request changed since an earlier commit (the one a review was given at), in the pull request's own files only: patches, and whether a light re-review is allowed.",
    args: z.strictObject({
      repo,
      number: z.number().int().positive(),
      base: z.string().regex(/^[0-9a-f]{40}$/),
    }),
    async run({ repo: r, number, base }) {
      // The base must be a commit one of its reviews was given at: never a SHA the model picked
      // (security review of #180, L3).
      const reviews = await pages(r, number, 'pull_reviews');
      if (!reviews.ok) return failed(reviews.reason);
      // Only a maintainer's review counts: anyone, the author included, can post a review at any
      // commit of a pull request (security review of #180, M1).
      // An approval is a base too: a push after it gets a light re-review from the approved
      // commit (lean review of #180).
      const qualifying = reviews.items.filter((x) => {
        const v = x as {
          state?: unknown;
          body?: unknown;
          author_association?: unknown;
        } | null;
        // A reply in a review thread is an empty COMMENTED review: not a review of the commit
        // (security review of #180, round 4).
        const commented =
          v?.state === 'COMMENTED' && typeof v.body === 'string' && v.body.trim() !== '';
        return (
          (v?.state === 'CHANGES_REQUESTED' || v?.state === 'APPROVED' || commented) &&
          MAINTAINER_ASSOCIATIONS.has(String(v.author_association))
        );
      });
      // The latest one only: GitHub lists reviews oldest first, and an older review's commit
      // would compare across fixes a later review already judged (security review of #180, round 6).
      const latest = qualifying.at(-1) as { commit_id?: unknown } | null | undefined;
      // A wrong base is the model's argument, not missing data: a plain answer (no `failed`), so
      // it does not mark the run incomplete and send its HOTL actions to a human (#2901 eval,
      // 2026-12-16). The base is still enforced; the answer names the one the tool accepts.
      if (latest?.commit_id !== base) {
        const want = typeof latest?.commit_id === 'string' ? latest.commit_id : '';
        return {
          content: /^[0-9a-f]{40}$/.test(want)
            ? `base refused: it must be the commit of the latest maintainer review, ${want}`
            : 'base refused: no maintainer review to compare from, so no light re-review',
        };
      }
      const got = await read({ repo: r, resource: 'pull_compare', number, ref: base, query: {} });
      if (!got.ok) return failed(got.reason);
      // Only the files the pull request itself changes: a merge of the base branch ("Update
      // branch") brings the base's own changes into the comparison (seen on golden 2946).
      const own = await pages(r, number, 'pull_files');
      if (!own.ok) return failed(own.reason);
      const ownNames = new Set(
        own.items
          .map((f) => (f as { filename?: unknown } | null)?.filename)
          .filter((n) => typeof n === 'string'),
      );
      const d = got.data as {
        status?: unknown;
        total_commits?: unknown;
        files?: {
          filename?: unknown;
          previous_filename?: unknown;
          status?: unknown;
          additions?: unknown;
          deletions?: unknown;
          patch?: unknown;
        }[];
      } | null;
      const all = Array.isArray(d?.files) ? d.files : [];
      // A removal stays in: a file the PR dropped after the review is no longer in its own files,
      // and it must force a full review (lean review of #180).
      const files = all.filter(
        (f) =>
          (typeof f.filename === 'string' && ownNames.has(f.filename)) || f.status === 'removed',
      );
      const n = (v: unknown) => (typeof v === 'number' ? v : 0);
      const changed = files.reduce((s, f) => s + n(f.additions) + n(f.deletions), 0);
      // Only text edits can be read: a binary, a mode change or a copy has no patch to check
      // (security review of #180, L1).
      const unreadable = files.some(
        (f) => (f.status !== 'modified' && f.status !== 'renamed') || typeof f.patch !== 'string',
      );
      return {
        content: text({
          status: d?.status ?? null,
          commits: d?.total_commits ?? null,
          changed_lines: changed,
          files_outside_the_pull_request: all.length - files.length,
          // GitHub lists at most 300 files: a full list may have dropped one of the PR's own.
          // An empty comparison (base equals head) leaves nothing to check.
          // A comparison that is not `ahead` (a force push or rebase) hides what the reviewed commit
          // removed and the head brought back (security review of #180, round 6).
          light_review_allowed:
            d?.status === 'ahead' &&
            files.length > 0 &&
            changed <= LIGHT_REVIEW_MAX_LINES &&
            !unreadable &&
            all.length < COMPARE_MAX_FILES,
          files: files.map((f) => ({
            filename: f.filename ?? null,
            ...(f.previous_filename !== undefined
              ? { previous_filename: f.previous_filename }
              : {}),
            status: f.status ?? null,
            additions: n(f.additions),
            deletions: n(f.deletions),
            patch: body(f.patch),
          })),
        }),
      };
    },
  });
  all.pull_runs = defineTool({
    name: 'pull_runs',
    description:
      "List the CI workflow runs at a pull request's head, newest first: workflow id and name, event, status, conclusion and when each started. A run held for approval has conclusion `action_required` (its status is `completed`); a finished run has `success`, `failure`, `cancelled` or `skipped`. Names come from the contributor's workflow files.",
    args: z.strictObject({ repo, number: z.number().int().positive() }),
    async run({ repo: r, number }) {
      const got = await read({ repo: r, resource: 'pull_runs', number, query: {} });
      if (!got.ok) return failed(got.reason);
      const runs = (got.data as { workflow_runs?: unknown } | null)?.workflow_runs;
      return {
        content: text(
          (Array.isArray(runs) ? runs : []).map((x) => {
            const w = x as {
              id?: unknown;
              workflow_id?: unknown;
              name?: unknown;
              event?: unknown;
              status?: unknown;
              conclusion?: unknown;
              head_sha?: unknown;
              created_at?: unknown;
            };
            return {
              id: w.id ?? null,
              workflow_id: w.workflow_id ?? null,
              name: w.name ?? null,
              event: w.event ?? null,
              status: w.status ?? null,
              conclusion: w.conclusion ?? null,
              head_sha: w.head_sha ?? null,
              created_at: w.created_at ?? null,
            };
          }),
        ),
      };
    },
  });
  all.pull_review_comments = defineTool({
    name: 'pull_review_comments',
    description:
      'Read all inline review comments of one pull request (on lines of its files), newest first: author, path, line, the review they belong to and replies. `commit_id` and `line` are where the comment was written, not where the code is now; decide whether the author pushed since from timeline times, not from commit ids.',
    args: z.strictObject({ repo, number: z.number().int().positive() }),
    async run({ repo: r, number }) {
      const got = await pages(r, number, 'pull_review_comments');
      if (!got.ok) return failed(got.reason);
      // Newest first, like timeline: the runtime clips a long result from the tail.
      return { content: text(got.items.map(reviewComment).reverse()) };
    },
  });
  all.timeline = defineTool({
    name: 'timeline',
    description:
      'Read the whole timeline of one issue or pull request, newest event first: cross-referenced PRs and issues (state, merged_at), labels, assignments, closes.',
    args: z.strictObject({ repo, number: z.number().int().positive() }),
    async run({ repo: r, number }) {
      const got = await pages(r, number, 'timeline');
      if (!got.ok) return failed(got.reason);
      // A flood of cross-references (1,000 from anywhere to hit the page cap, or ~160
      // same-repository ones to fill the clip) can still hide a linked PR from the model. Either
      // case marks the run incomplete (the page cap fails the read, the clip is seen by the loop),
      // and an incomplete child never acts directly: its actions go to a human (security review
      // of #178, round 4; resolved for the #132 cutover).
      // Cross-references from other repositories decide nothing (the rules count only this
      // repository's PRs) and anyone can create them: dropped, so they cannot flood the clip.
      // Newest first: if a thread is still over the 40k clip, the oldest events go, not the
      // linked PRs (security review of #178, L1).
      // A cross-reference with no repository is dropped too (fails closed, like brokerEvidence).
      const events = got.items
        .map(timelineEvent)
        .filter((e) => e.source === undefined || sameRepo(e.source.repo, r));
      return { content: text(events.reverse()) };
    },
  });
  for (const resource of ['comments', 'pull_files', 'pull_reviews'] as const)
    all[resource] = defineTool({
      name: resource,
      description: `Read the ${resource.replace('_', ' ')} of one issue or pull request (one page).`,
      args: numbered,
      async run({ repo: r, number, page }) {
        const query = page === undefined ? {} : { page };
        const got = await read({ repo: r, resource, number, query });
        if (!got.ok) return failed(got.reason);
        const f = shape[resource];
        return { content: text(f && Array.isArray(got.data) ? got.data.map(f) : got.data) };
      },
    });
  for (const resource of ['issues', 'pulls', 'labels', 'cheatsheets'] as const)
    all[resource] = defineTool({
      name: resource,
      description: `List ${resource} (one page).`,
      args: listed,
      async run({ repo: r, page, state }) {
        const query = {
          ...(page === undefined ? {} : { page }),
          ...(state === undefined ? {} : { state }),
        };
        const got = await read({ repo: r, resource, query });
        return got.ok ? { content: text(got.data) } : failed(got.reason);
      },
    });

  // Only what the read policy grants and the agent.md lists: the broker would refuse the rest.
  // Every one is a broker read, so the supervisor does not judge it (`readOnly`, #135).
  return names
    .filter((n): n is ReadResource => (port.resources as readonly string[]).includes(n))
    .flatMap((n) => {
      const t = all[n];
      return t ? [{ ...t, readOnly: true as const }] : [];
    });
}

/** Changed lines up to which a re-review may be light (#132 v2), as pr-gate's small-edit bound. */
export const LIGHT_REVIEW_MAX_LINES = 60;

/**
 * Maintainers (by association) whose latest review still requests changes (#132, operator review
 * of 2026-12-01): a later APPROVED or a dismissal (GitHub turns the review into DISMISSED) by the
 * same person clears it; a COMMENTED review does not, as on GitHub. Reviews come oldest first.
 */
export function standingChangesRequested(reviews: readonly unknown[]): string[] {
  const latest = new Map<string, { login: string; state: string }>();
  for (const x of reviews) {
    const v = x as {
      state?: unknown;
      author_association?: unknown;
      user?: { login?: unknown } | null;
    } | null;
    const login = v?.user?.login;
    const state = v?.state;
    if (typeof login !== 'string' || typeof state !== 'string') continue;
    if (!MAINTAINER_ASSOCIATIONS.has(String(v?.author_association))) continue;
    if (state !== 'CHANGES_REQUESTED' && state !== 'APPROVED' && state !== 'DISMISSED') continue;
    latest.set(login.toLowerCase(), { login, state });
  }
  return [...latest.values()].filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.login);
}
/** GitHub's compare lists at most this many files. */
const COMPARE_MAX_FILES = 300;

/**
 * Whether a timeline cross-reference comes from `repo`. A missing or non-string repository fails
 * closed. One rule for what the model sees (`timeline` tool) and for `issue.close` evidence.
 */
function sameRepo(full: unknown, repo: string): boolean {
  return typeof full === 'string' && full.toLowerCase() === repo.toLowerCase();
}

/**
 * Evidence an action needs, checked again through the broker (ADR 0023). Never defaults to ok for
 * an action that needs evidence: a missing, unknown or unreadable one drops the action.
 * `issue.close` needs a merged pull request of the same repository that the issue's timeline
 * cross-references AND whose own title or body names the issue: anyone can create a
 * cross-reference by commenting "#7" elsewhere, but only a merged PR's author wrote its text
 * (security review of #166 slice 3, M2).
 */
export function brokerEvidence(
  read: (req: Omit<BrokerReadRequest, 'agentId' | 'runId'>) => ReturnType<ReadFn>,
  opts: { operatorLogin?: string | undefined } = {},
): EvidenceChecker {
  return async (action, proposal) => {
    // ADR 0033: an approving review only when CI at its head has settled (every run completed,
    // none held for approval) and the operator has not approved that head already. In code, not
    // only in the prompt: a model that misreads `pull_runs` cannot get an approval asked for.
    if (action.type === 'pr.review.approve') {
      const operator = opts.operatorLogin;
      if (operator === undefined) return { ok: false, reason: 'no operator login' };
      const runs = await read({
        repo: action.repo,
        resource: 'pull_runs',
        number: action.pull,
        query: {},
      });
      if (!runs.ok) return { ok: false, reason: 'evidence unreadable' };
      const list = (runs.data as { workflow_runs?: unknown } | null)?.workflow_runs;
      if (!Array.isArray(list) || !runsSettledAt(list, action.commitId))
        return { ok: false, reason: 'CI at the head has not settled' };
      const reviews = await readAllPages((page) =>
        read({
          repo: action.repo,
          resource: 'pull_reviews',
          number: action.pull,
          query: { per_page: 100, page },
        }),
      );
      if (!reviews.ok) return { ok: false, reason: 'evidence unreadable' };
      return approvedAtHead(reviews.items, operator, action.commitId)
        ? { ok: false, reason: 'the operator already approved this head' }
        : { ok: true };
    }
    // ADR 0024 (security review of #180): a trigger label is asked for at most once per head of a
    // pull request; an unreadable timeline drops the add.
    if (action.type === 'issue.label.add' && action.labels.some(isTriggerLabel)) {
      const timeline = await readAllPages((page) =>
        read({
          repo: action.repo,
          resource: 'timeline',
          number: action.issue,
          query: { per_page: 100, page },
        }),
      );
      if (!timeline.ok) return { ok: false, reason: 'evidence unreadable' };
      const asked = new Set(action.labels.filter(isTriggerLabel).map((l) => l.toLowerCase()));
      // Once per head (#132, 11-18): an add after the last commit or force-push means this head
      // already had its full review asked for. The timeline is in GitHub's order.
      // shortcut: if GitHub places `committed` events by their (client-set) commit date, a commit
      // written before a label and pushed after it reads as "already asked at this head" (no new
      // full review), and a future-dated commit reads as a new head. The add is HOTL since ADR 0030;
      // the broker's one add per pull request per 7 days and its 3/day cap bound the second, and the
      // first only fails safe (no new review).
      // A merge commit ("Update branch", more than one parent) is not a new head for this: the
      // author could otherwise renew the label ask with a click (Claude review of #180, L1).
      const events = timeline.items as {
        event?: unknown;
        label?: { name?: unknown } | null;
        parents?: unknown;
      }[];
      let lastPush = -1;
      events.forEach((e, i) => {
        const merge = Array.isArray(e.parents) && e.parents.length > 1;
        if ((e.event === 'committed' && !merge) || e.event === 'head_ref_force_pushed')
          lastPush = i;
      });
      const atThisHead = events.slice(lastPush + 1).some((e) => {
        const name = e.label?.name;
        return e.event === 'labeled' && typeof name === 'string' && asked.has(name.toLowerCase());
      });
      return atThisHead
        ? { ok: false, reason: 'trigger label was already added at this head' }
        : { ok: true };
    }
    if (action.type !== 'issue.close') return { ok: true };
    const refs = proposal.evidence
      .filter((e) => e.type === 'merged_pr')
      .map((e) => /^#(\d{1,7})$/.exec(e.ref)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number);
    if (refs.length === 0) return { ok: false, reason: 'issue.close needs a merged_pr' };
    const timeline = await readAllPages((page) =>
      read({
        repo: action.repo,
        resource: 'timeline',
        number: action.issue,
        query: { per_page: 100, page },
      }),
    );
    if (!timeline.ok) return { ok: false, reason: 'evidence unreadable' };
    for (const n of refs) {
      const refs_ = timeline.items.filter((e) => {
        const ev = e as {
          event?: unknown;
          source?: {
            issue?: {
              number?: unknown;
              pull_request?: unknown;
              repository?: { full_name?: unknown };
            };
          };
        };
        const src = ev.source?.issue;
        const full = src?.repository?.full_name;
        // A missing repository fails closed.
        return (
          ev.event === 'cross-referenced' &&
          src?.number === n &&
          src.pull_request !== undefined &&
          sameRepo(full, action.repo)
        );
      });
      if (refs_.length === 0) continue;
      const pull = await read({ repo: action.repo, resource: 'pull', number: n, query: {} });
      if (!pull.ok) return { ok: false, reason: 'evidence unreadable' };
      const pr = pull.data as { merged_at?: unknown; title?: unknown; body?: unknown } | null;
      const merged = pr?.merged_at;
      if (typeof merged !== 'string' || merged.length === 0) continue;
      const own = `${typeof pr?.title === 'string' ? pr.title : ''}\n${typeof pr?.body === 'string' ? pr.body : ''}`;
      if (!namesIssue(own, action.repo, action.issue)) continue;
      // The reference must predate the merge: naming the issue by editing a merged PR's body
      // afterwards does not count. A missing or unparseable time fails closed.
      const mergedAt = Date.parse(merged);
      const before = refs_.some((e) => {
        const at = (e as { created_at?: unknown }).created_at;
        const t = typeof at === 'string' ? Date.parse(at) : NaN;
        return Number.isFinite(t) && Number.isFinite(mergedAt) && t <= mergedAt;
      });
      if (before) return { ok: true };
    }
    return { ok: false, reason: 'no merged pull request references the issue' };
  };
}

/** Whether text names the issue as `#N` or `owner/repo#N` (not as part of a longer number). */
export function namesIssue(text: string, repo: string, issue: number): boolean {
  const n = String(issue);
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    new RegExp(`(^|[^\\w/])#${n}(?!\\d)`).test(text) ||
    new RegExp(`(^|[^\\w/.-])${escaped}#${n}(?!\\d)`, 'i').test(text)
  );
}

/**
 * Runs one agent tree: the root run, its children through `delegate`, every proposal through the
 * dispatcher, and every route executed. The run guard is checked again immediately before each
 * direct write (threat model, "must hold"); every write and approval carries the store's run id.
 */
export async function runAgentTree(
  port: HostPort,
  root: BundledAgent,
  roles: Readonly<Record<string, BundledAgent>>,
  task: string,
  opts: {
    shadow: boolean;
    child?: ChildHook<Proposal>;
    /**
     * Which items a child may be given (backlog-review: the issues code selected). Absent: any
     * item of the agent's repositories. A refused target starts no child (security review of #168, L1).
     */
    allowTarget?: (t: ProposalTarget) => boolean;
    /** HOTL writes of the agent per rolling day, on top of MAX_HOTL_WRITES_PER_TREE (#132: 5). */
    hotlPerDay?: number;
    /**
     * Action types whose direct writes take no HOTL slot (backlog-review: `pr.ci.approve`, which
     * the agent and the broker cap at 10 a day on their own, ADR 0033).
     */
    hotlExempt?: readonly BrokerAction['type'][];
  },
): Promise<TreeResult> {
  // A model without a price is refused before the first paid call, not after it.
  for (const m of [
    ...[root, ...Object.values(roles)].map((a) => a.definition.model),
    ...(port.fallbackModel !== undefined ? [port.fallbackModel] : []),
  ])
    if (!Object.hasOwn(PRICES_USD_PER_MTOK, m)) throw new Error(`no price for model ${m}`);
  const { store, agentId } = port;
  const now = port.now ?? (() => new Date());
  const rootRunId = store.start(agentId);
  const outcomes: Outcome[] = [];
  const digest: Route[] = [];
  /**
   * The model that answered each run last, as priced (its definition's model or the declared
   * fallback, never a name a response gives): what the `llm` disclosure names (ADR 0033).
   */
  const answeredBy = new Map<string, string>();

  const run = async (
    runId: string,
    agent: BundledAgent,
    runTask: string,
    tools: RuntimeTool[],
    output: z.ZodType,
  ): Promise<
    LoopResult<unknown> | ({ ok: false; stop: 'escalate' } & Omit<LoopResult<unknown>, 'ok'>)
  > => {
    const d = agent.definition;
    // A throw (transport, a read, the store) ends this run, not the tree: earlier children's
    // outcomes and digest stay (lean review of #166 slice 3). The stop is an enum, never error text.
    const failed = (
      stop: 'error' | 'guardrail_blocked',
    ): { ok: false; stop: 'error' | 'guardrail_blocked' } & Omit<LoopResult<unknown>, 'ok'> => ({
      ok: false,
      stop,
      progress: { calls: [], restarts: 0 },
      reads: [],
      usd: 0,
      rounds: 0,
      incomplete: true,
    });
    let result: Awaited<ReturnType<typeof runWithRestarts>>;
    try {
      result = await runWithRestarts(
        {
          model: d.model,
          system: agent.prompt,
          task: runTask,
          tools,
          output,
          caps: { rounds: d.budget.roundsPerRun, usd: d.budget.usdPerRun },
          maxTokens: MAX_OUTPUT_TOKENS,
          metadata: { agentId, runId },
        },
        {
          send: (req) => port.send(req),
          guard: runGuard(store, runId, () => port.brokerGuard()),
          now: () => now().getTime(),
          // Each run is priced at its own model's rates, not the root's (security review of #166, M1).
          // The agent's own model, or its declared fallback when that answered (withFallback names
          // it); never another model a response names (security review of #166, M1).
          costOf: (u, m) => {
            const priced = m !== undefined && m === port.fallbackModel ? m : d.model;
            answeredBy.set(runId, priced);
            return costOf(priced, u);
          },
          daily: { ledger: storeLedger(store, agentId, runId, now), usd: d.budget.usdPerDay },
          supervise: (step) => port.supervise(runId, step),
          record: (e) => {
            store.recordEvent({ runId, ...e });
          },
        },
      );
    } catch (err) {
      try {
        store.finish(runId, 'stopped');
      } catch {
        // The store itself failed: the run stays open until the 14-day prune.
      }
      return failed(isGuardrailBlock(err) ? 'guardrail_blocked' : 'error');
    }
    store.finish(runId, result.ok ? 'done' : result.stop === 'escalate' ? 'escalated' : 'stopped');
    return result;
  };

  /** True once a guard refused: the tree stops writing and asking (ADR 0023 run-scoped kill). */
  const tree = { halted: false };
  /** Read through a call: dispatch sets it between checks, which narrowing cannot see. */
  const halted = () => tree.halted;

  const dispatch = async (
    runId: string,
    proposal: Proposal,
    reads: readonly TargetRead[],
    hotl: (
      a: BrokerAction,
      s: IssueSnapshot | PullSnapshot,
    ) => HotlDecision | Promise<HotlDecision>,
  ) => {
    const guard = runGuard(store, runId, () => port.brokerGuard());
    const record = (r: Route, detail: string) =>
      outcomes.push({
        runId,
        target: proposal.target,
        action: r.action.type,
        brokerAction: r.action,
        route: r.route,
        detail,
        ...(r.route !== 'drop' && r.route !== 'defer' && r.live !== undefined
          ? { live: r.live }
          : {}),
      });
    /** The run guard, right before a write or a request: a kill since routing stops it. */
    const stillAllowed = async () => {
      if (tree.halted) return false;
      try {
        await guard();
        return true;
      } catch {
        tree.halted = true;
        return false;
      }
    };
    if (!(await stillAllowed())) return;
    let routes: Route[];
    try {
      routes = await routeProposal({
        policy: port.policy,
        agentId,
        proposal,
        reads,
        shadow: opts.shadow,
        checkEvidence: brokerEvidence((req) => port.read(runId, req), {
          operatorLogin: port.operatorLogin,
        }),
        guard,
        // An exempt type is capped by the agent itself and by the broker (ADR 0033), outside the
        // tree's slots and the daily count.
        takeHotlSlot: (a) =>
          opts.hotlExempt?.includes(a.type) === true ||
          store.takeHotlSlot(runId, MAX_HOTL_WRITES_PER_TREE, opts.hotlPerDay),
        hotl,
      });
    } catch {
      // The dispatcher's own guard refused (or an evidence read threw): nothing is routed.
      tree.halted = true;
      return;
    }

    /** A port call that throws halts the tree; the outcome says `error`, never its text. */
    const attempt = async <T>(call: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await call();
      } catch {
        tree.halted = true;
        return undefined;
      }
    };
    const approvals = routes.filter(
      (r): r is Exclude<Route, { route: 'drop' }> => r.route === 'approval',
    );
    const order = (t: string) => (BUNDLE_ORDER as readonly string[]).indexOf(t);
    const acts = routes
      .filter((r): r is Exclude<Route, { route: 'drop' }> => r.route === 'act')
      .sort((a, b) => order(a.action.type) - order(b.action.type));
    for (const r of routes) {
      if (r.route === 'drop') record(r, r.reason);
      else if (r.route === 'defer') record(r, `deferred:${r.reason}`);
      else if (r.route === 'digest') {
        digest.push(r);
        record(r, 'digest');
      }
    }
    // Direct writes in bundle order (the closing one last). Only the first carries the snapshot:
    // the first write changes the target, so the later ones would always look stale. They still
    // pass the broker's people and comment rules (ADR 0023; reviews of #166 slice 3, L1).
    // The first write that is not ok stops the rest, like the broker's runBundle: a later write
    // without its snapshot must never follow a refused or stale one (security review round 2).
    let stopped = false;
    for (const [i, r] of acts.entries()) {
      if (stopped) {
        record(r, 'not run');
        continue;
      }
      if (!(await stillAllowed())) {
        record(r, 'halted');
        stopped = true;
        continue;
      }
      const res = await attempt(() =>
        i === 0
          ? port.act(r.action, runId, r.snapshot, answeredBy.get(runId))
          : port.act(r.action, runId, undefined, answeredBy.get(runId)),
      );
      record(r, res === undefined ? 'error' : res.ok ? 'ok' : res.code);
      if (!res?.ok) stopped = true;
    }
    if (approvals.length === 0) return;
    if (!(await stillAllowed())) {
      for (const r of approvals) record(r, 'halted');
      return;
    }
    // A direct write on this target made the snapshot the run read stale: the approval carries the
    // target as the broker reads it now (ADR 0033), or is not asked when that read fails.
    let snapshot = approvals[0]?.snapshot;
    if (acts.length > 0) {
      const fresh = await attempt(() => readSnapshot(port, runId, proposal.target));
      if (fresh === undefined || fresh === null) {
        for (const r of approvals) record(r, 'not requested');
        return;
      }
      snapshot = fresh;
    }
    // One approval for the actions on this target when they form a bundle (ADR 0019, 0024).
    const bundle = ApprovalBundle.safeParse({
      actions: [...approvals]
        .sort((a, b) => order(a.action.type) - order(b.action.type))
        .map((r) => r.action),
      snapshot,
    });
    if (bundle.success) {
      const res = await attempt(() =>
        port.requestBundle(bundle.data, proposal.reason, runId, answeredBy.get(runId)),
      );
      const detail =
        res === undefined
          ? 'error'
          : res.ok
            ? 'approval requested'
            : res.error !== undefined
              ? `approval refused:${res.error}`
              : 'approval refused';
      for (const r of approvals) record(r, detail);
      return;
    }
    // A bundle-only agent (ADR 0033) asks for no single approvals: the broker would refuse them.
    if (port.policy.agents[agentId]?.bundleOnly === true) {
      for (const r of approvals) record(r, 'approval refused:not_a_bundle');
      return;
    }
    for (const r of approvals) {
      if (tree.halted) {
        record(r, 'halted');
        continue;
      }
      const res = await attempt(() =>
        port.requestApproval(r.action, proposal.reason, runId, r.snapshot),
      );
      record(r, res === undefined ? 'error' : res.ok ? 'approval requested' : 'approval refused');
    }
  };

  const tools = readTools(port, rootRunId, root.definition.tools);
  if (root.definition.agents.length > 0 && root.definition.tools.includes('delegate')) {
    const [first, ...rest] = root.definition.agents;
    if (first !== undefined)
      tools.push(
        delegateTool({
          roles: [first, ...rest],
          repos: port.repos,
          async runChild(role, target): Promise<ChildOutcome> {
            const child = roles[role];
            if (!child) return { ok: false, stop: 'undeclared_tool' };
            if (opts.allowTarget && !opts.allowTarget(target))
              return { ok: false, stop: 'invalid_args' };
            // A halted tree routes nothing more: no paid child whose answer would be dropped.
            if (halted()) return { ok: false, stop: 'halted' };
            const childId = store.start(agentId, rootRunId);
            // The child's task is built by code from the role and the target: no parent text.
            const hook = opts.child;
            const ids = { rootRunId, runId: childId, target };
            const r = await run(
              childId,
              child,
              childTask(role, target, now()),
              childTools(readTools(port, childId, child.definition.tools)),
              hook?.schema ?? Proposal,
            );
            // An answer about another item (the child read it too) is refused: a child speaks only
            // for what it was given, or an injected "close #9" would be filed under #7.
            const stop = !r.ok
              ? r.stop
              : sameTarget((r.output as Proposal).target, target)
                ? null
                : 'invalid_output';
            if (stop !== null) {
              await hook?.onResult?.({ ...ids, ok: false, stop, rounds: r.rounds });
              return { ok: false, stop: stop };
            }
            const output = (r as { output: Proposal }).output;
            const proposal = proposalOf(output, hook?.raiseNeedsHuman?.(output) ?? false);
            const before = outcomes.length;
            // A child that did not see the whole item (a failed or clipped read) never acts
            // directly; otherwise the agent's HOTL classes decide (#132 cutover).
            const childHotl = hook?.hotl?.bind(hook);
            await dispatch(childId, proposal, r.reads, (a, s) =>
              r.incomplete ? 'approval' : (childHotl?.(output, a, s) ?? 'act'),
            );
            const model = answeredBy.get(childId);
            // The hook sees needsHuman as routed (raised by code), so no caller applies it again.
            await hook?.onResult?.({
              ...ids,
              ok: true,
              output: { ...output, needsHuman: proposal.needsHuman },
              outcomes: outcomes.slice(before),
              ...(tree.halted ? { halted: true } : {}),
              ...(model !== undefined ? { model } : {}),
            });
            return { ok: true, proposal };
          },
        }),
      );
  }

  const result = await run(rootRunId, root, task, tools, ProposalList);
  if (result.ok)
    for (const p of (result.output as z.infer<typeof ProposalList>).proposals)
      if (opts.child?.hotl !== undefined)
        // An agent with HOTL classes routes its roles' answers only: the orchestrator read no
        // item in full, so its own proposals neither act nor ask for an approval (ADR 0033).
        for (const action of p.actions)
          outcomes.push({
            runId: rootRunId,
            target: p.target,
            action: action.type,
            brokerAction: action,
            route: 'drop',
            detail: 'orchestrator proposal',
          });
      else
        await dispatch(rootRunId, p, result.reads, () => (result.incomplete ? 'approval' : 'act'));
  return {
    rootRunId,
    status: tree.halted
      ? 'stopped'
      : result.ok
        ? 'done'
        : result.stop === 'escalate'
          ? 'escalated'
          : 'stopped',
    ...(tree.halted ? { stop: 'halted' } : result.ok ? {} : { stop: result.stop }),
    outcomes,
    digest,
  };
}
