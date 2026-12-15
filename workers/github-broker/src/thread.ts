import {
  changesNonMarkdown,
  commentProblem as sharedCommentProblem,
  issueThreadFrom,
  mentionsIn,
  pullThreadFrom,
  readAllPages,
  type CommentProblem,
  type IssueThread,
  type PullThread,
} from '@custodes/core';
import { GitHubLogin, ModelId, type BrokerAction } from '@custodes/schema';
import type { BrokerEnv } from './env.js';
import { policy } from './policy.js';
import { read } from './read.js';

/**
 * Threads as GitHub has them now, read through an agent's read policy (read-only token), and who
 * an agent may name in them (ADR 0019, ADR 0024). Used by the approval checks and by `act()`. The
 * snapshot and the thread people are built in `@custodes/core` (`thread-snapshot.ts`), the same
 * code the agent runtime uses, so a runtime proposal's snapshot matches the broker's (ADR 0023).
 */
interface Base {
  agentId: string;
  runId: string;
  repo: string;
  number: number;
}

function pages(
  env: BrokerEnv,
  base: Base,
  resource: 'comments' | 'pull_reviews' | 'pull_files' | 'timeline',
  fetchImpl?: typeof fetch,
) {
  return readAllPages(async (page) => {
    const c = await read(env, { ...base, resource, query: { per_page: 100, page } }, fetchImpl);
    return c.ok
      ? { ok: true as const, data: c.data }
      : { ok: false as const, reason: `${resource} read failed: ${c.code}` };
  });
}

/** Every timeline event of an issue through the agent's read policy (backlog-review's HELP_WANTED add). */
export function readTimeline(
  env: BrokerEnv,
  agentId: string,
  runId: string,
  repo: string,
  issue: number,
  fetchImpl?: typeof fetch,
) {
  return pages(env, { agentId, runId, repo, number: issue }, 'timeline', fetchImpl);
}

/** Reads the issue and its comments through the agent's read policy (read-only token). */
export async function readIssueThread(
  env: BrokerEnv,
  agentId: string,
  runId: string,
  repo: string,
  issue: number,
  fetchImpl?: typeof fetch,
): Promise<IssueThread> {
  const base = { agentId, runId, repo, number: issue };
  const got = await read(env, { ...base, resource: 'issue', query: {} }, fetchImpl);
  if (!got.ok) return { ok: false, reason: `issue read failed: ${got.code}` };
  // A pull request or an unexpected shape is refused before its comments are read.
  const shape = await issueThreadFrom(got.data, []);
  if (!shape.ok) return shape;
  const comments = await pages(env, base, 'comments', fetchImpl);
  if (!comments.ok) return comments;
  return issueThreadFrom(got.data, comments.items);
}

/**
 * Reads a pull request, its conversation and its reviews through the agent's read policy
 * (ADR 0024). Reviewers count as thread people, like commenters.
 */
export async function readPullThread(
  env: BrokerEnv,
  agentId: string,
  runId: string,
  repo: string,
  pull: number,
  fetchImpl?: typeof fetch,
): Promise<PullThread> {
  const base = { agentId, runId, repo, number: pull };
  const got = await read(env, { ...base, resource: 'pull', query: {} }, fetchImpl);
  if (!got.ok) return { ok: false, reason: `pull read failed: ${got.code}` };
  const shape = await pullThreadFrom(got.data, [], []);
  if (!shape.ok) return shape;
  const comments = await pages(env, base, 'comments', fetchImpl);
  if (!comments.ok) return comments;
  const reviews = await pages(env, base, 'pull_reviews', fetchImpl);
  if (!reviews.ok) return reviews;
  return pullThreadFrom(got.data, comments.items, reviews.items);
}

/**
 * Who this action may name: the thread's people, plus the policy's maintainers for that repository
 * in text only (a ping). An assignee must come from the thread itself (ADR 0019), so the
 * maintainers list never widens assignment (ADR 0024).
 */
export function allowedFor(a: BrokerAction, threadPeople: readonly string[]): string[] {
  return a.type === 'issue.assign'
    ? [...threadPeople]
    : [...threadPeople, ...(policy.maintainers[a.repo] ?? [])];
}

/**
 * The people rule for one action on a thread whose people are known, as a refusal reason, or
 * null. One definition for the bundle path and `act()`.
 */
export function strangerProblem(a: BrokerAction, threadPeople: readonly string[]): string | null {
  const allowed = allowedFor(a, threadPeople).map((p) => p.toLowerCase());
  const stranger = namedBy(a).find((l) => !allowed.includes(l.toLowerCase()));
  if (stranger === undefined) return null;
  return a.type === 'issue.assign'
    ? `@${stranger} is not in the thread`
    : `@${stranger} is neither in the thread nor a listed maintainer`;
}

/** The logins an action names: its assignee, or every @mention in its text. */
export function namedBy(a: BrokerAction): string[] {
  switch (a.type) {
    case 'issue.assign':
      return a.assignees;
    case 'issue.comment':
    case 'issue.close':
    case 'pr.close':
    case 'pr.review.approve':
      return mentionsIn(a.body);
    // Assignee removal names nobody new; labels name nobody; approving held CI runs posts no text. pr.review.inline is cheatsheet-review's
    // review, gated by its own approval on OWASP (ADR 0017); retired actions never run.
    case 'issue.unassign':
    case 'issue.label.add':
    case 'issue.label.remove':
    case 'pr.review.inline':
    case 'pr.comment':
    case 'pr.review':
    case 'pr.ci.approve':
      return [];
    // A draft pull request has no thread people: `draftProblem` refuses any @mention in it (#133).
    case 'pr.draft.create':
      return [];
  }
}

/** The text an action posts as a comment, for the shared comment rules; null if none. */
export function commentBody(a: BrokerAction): string | null {
  // A draft's title and body are posted too, and a link or `owner/repo#N` in them would put a
  // cross-reference in another repository's timeline under the operator's name (#133).
  if (a.type === 'pr.draft.create') return `${a.title}\n${a.body}`;
  return a.type === 'issue.comment' ||
    a.type === 'issue.close' ||
    a.type === 'pr.close' ||
    a.type === 'pr.review.approve'
    ? a.body
    : null;
}

const PROBLEM_TEXT: Record<CommentProblem, string> = {
  character_reference: 'comment contains an HTML character reference',
  comment_marker: 'comment contains an HTML comment marker',
  link: 'comment contains a link',
  other_repository: 'comment references another repository',
};

/** The shared rule (`@custodes/core`, which triage-apply applies first), in the broker's words. */
export function commentProblem(body: string, repo: string): string | null {
  const problem = sharedCommentProblem(body, repo);
  return problem === null ? null : PROBLEM_TEXT[problem];
}

/**
 * Why an action of a `trailer: llm` agent may not be posted with its disclosure (ADR 0033), or
 * null. The disclosure is built from typed fields only, so they must be there and well formed;
 * and the body must not be able to hide or fake the block that follows it: no `<details>` or
 * `<summary>` tag of its own, and no unclosed code fence that would swallow the block. Other
 * agents and actions without text pass.
 */
export function llmDisclosureProblem(
  env: BrokerEnv,
  agentId: string,
  model: string | undefined,
  action: BrokerAction,
): string | null {
  if (policy.agents[agentId]?.trailer !== 'llm') return null;
  const body = commentBody(action);
  if (body === null) return null;
  if (!ModelId.safeParse(model).success) return 'llm disclosure: the model id is missing';
  if (!GitHubLogin.safeParse(env.OPERATOR_GITHUB_LOGIN).success)
    return 'llm disclosure: the operator login is not configured';
  // Any HTML tag could fake the block or hide it: `<details>`/`<summary>`, or a raw-text element
  // (`<script>`, `<plaintext>`, `<xmp>`, `<textarea>`, `<style>`) that swallows what follows. No
  // designed llm comment needs HTML (second security pass on #225, L2).
  if (/<[A-Za-z/!?]/.test(body)) return 'llm disclosure: comment contains an HTML tag';
  // A lone carriage return is a CommonMark line ending; none is needed (second pass, L1).
  if (body.includes('\r')) return 'llm disclosure: comment contains a carriage return';
  // A fence can swallow the trailer appended after the body; no designed llm comment needs one.
  if (body.split('\n').some((l) => /^ {0,3}(`{3}|~{3})/.test(l)))
    return 'llm disclosure: comment contains a code fence';
  return null;
}

/**
 * More files than this is not a Markdown edit to approve CI for. Markdown means a `*.md` file
 * (`changesNonMarkdown`; widened from the cheat sheets and the root `Index.md` by ADR 0033,
 * operator decision 2026-12-14), never under a dot folder and never an agent instruction file
 * (`CLAUDE.md`, `AGENTS.md` and the like; security review of #225, L1). Accepted residual (threat
 * model E4): a workflow may still read other Markdown (a symlink named `.md`); a fork's workflow
 * run gets no secrets.
 */
const MAX_CI_FILES = 100;

/**
 * Why `pr.ci.approve` may not run, or null (#132 v2): the pull request must be open against the
 * default branch, its head must still be the commit the action names (read before and after its
 * files, so a push in between refuses), and every file it changes, renamed-from paths included,
 * must be Markdown (`*.md`, ADR 0033), at most MAX_CI_FILES. A workflow run of a fork pull
 * request uses the workflow files of its branch, so a changed workflow is never approved.
 */
export async function ciApproveProblem(
  env: BrokerEnv,
  agentId: string,
  runId: string,
  repo: string,
  pull: number,
  headSha: string,
  fetchImpl?: typeof fetch,
): Promise<string | null> {
  const base = { agentId, runId, repo, number: pull };
  const head = async (): Promise<string | null> => {
    const got = await read(env, { ...base, resource: 'pull', query: {} }, fetchImpl);
    if (!got.ok) return null;
    const p = got.data as {
      state?: unknown;
      head?: { sha?: unknown };
      base?: { ref?: unknown; repo?: { default_branch?: unknown } | null } | null;
    } | null;
    // A pull request against another branch would run that branch's workflows (review of #180, L2).
    const onDefault =
      typeof p?.base?.ref === 'string' && p.base.ref === p.base.repo?.default_branch;
    return p?.state === 'open' && onDefault && typeof p.head?.sha === 'string' ? p.head.sha : null;
  };
  if ((await head()) !== headSha)
    return 'pull request is not open at that head on the default branch';
  const files = await pages(env, base, 'pull_files', fetchImpl);
  if (!files.ok) return `cannot check the files: ${files.reason}`;
  if (
    files.items.length === 0 ||
    files.items.length > MAX_CI_FILES ||
    changesNonMarkdown(files.items)
  )
    return 'not a Markdown-only change';
  if ((await head()) !== headSha) return 'pull request changed while it was checked';
  return null;
}
