import { z } from 'zod';
import { clip } from '@custodes/llm';
import type { IssueComment, PublicIssue, TimelineEvent } from '../triage/github.js';
import { safeLogin } from '../triage/prompt.js';
import type { SpecialistDeps } from './run.js';
import { MAINTAINER_ASSOCIATIONS } from '../pr-gate/rules.js';

/**
 * Thread helpers shared by proposal-review (and quoteBody by cheatsheet-review): who spoke last,
 * the maintainers in a thread, the pull requests that reference an issue and the newest comments.
 */

/** A login as safeLogin leaves it; re-checked when triage reads stored results back. */
const Login = z.string().regex(/^(?:[A-Za-z0-9-]{1,39}|unknown)$/);

/**
 * Who spoke last on the issue, from GitHub-set fields only (login, `author_association`, date);
 * never from comment text. Null when there are no human comments or not all were read.
 */
export const ThreadState = z.object({
  lastCommentAt: z.iso.datetime(),
  lastCommentBy: Login,
  lastByMaintainer: z.boolean(),
});
export type ThreadState = z.infer<typeof ThreadState>;

export function isMaintainer(c: Pick<IssueComment, 'author_association'>): boolean {
  return MAINTAINER_ASSOCIATIONS.has(c.author_association ?? '');
}

export function isBot(c: IssueComment): boolean {
  return c.user?.type === 'Bot' || (c.user?.login ?? '').endsWith('[bot]');
}

/** Comments shown to the model: the most recent ones, since they say where the work stands. */
const MAX_COMMENTS = 30;
const MAX_THREAD_CHARS = 12_000;

/**
 * Every body line is quoted, so no line of a comment, whatever characters it starts with (zero-width,
 * Unicode dashes), can pose as a code-built "--- comment by" header.
 */
export function quoteBody(body: string): string {
  return body
    .split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)
    .map((l) => `> ${l}`)
    .join('\n');
}

/**
 * The last human comment. Null when there is none, or when the comments read do not reach the end
 * of the thread (then the real last comment is unknown).
 */
export function threadState(
  issue: PublicIssue,
  comments: IssueComment[],
  coversEnd = issue.comments <= comments.length,
): ThreadState | null {
  if (!coversEnd) return null;
  const last = comments.filter((c) => !isBot(c)).at(-1);
  if (!last) return null;
  return {
    lastCommentAt: last.created_at,
    lastCommentBy: safeLogin(last.user?.login),
    lastByMaintainer: isMaintainer(last),
  };
}

/** Distinct maintainer logins among the commenters (GitHub-set association, safe charset). */
export function maintainersInThread(comments: IssueComment[]): string[] {
  return [
    ...new Set(
      comments
        .filter((c) => isMaintainer(c) && !isBot(c))
        .map((c) => safeLogin(c.user?.login))
        .filter((l) => l !== 'unknown'),
    ),
  ];
}

export interface LinkedPull {
  number: number;
  state: 'open' | 'merged' | 'closed';
  /** GitHub login (safe charset) or 'unknown'. */
  author: string;
  /** Untrusted: shown to the model inside an envelope, never outside one. */
  title: string;
}

/** Same-repository pull requests that reference the issue, with their state, from its timeline. */
export function linkedPulls(repo: string, timeline: TimelineEvent[]): LinkedPull[] {
  const out = new Map<number, LinkedPull>();
  for (const e of timeline) {
    const src = e.source?.issue;
    if (e.event !== 'cross-referenced' || !src?.pull_request) continue;
    if (src.repository?.full_name.toLowerCase() !== repo.toLowerCase()) continue;
    // A PR is cross-referenced once per mention: one that says merged is not undone by another.
    const state =
      typeof src.pull_request.merged_at === 'string' || out.get(src.number)?.state === 'merged'
        ? 'merged'
        : src.state === 'open'
          ? 'open'
          : 'closed';
    out.set(src.number, {
      number: src.number,
      state,
      author: safeLogin(src.user?.login),
      title: clip(src.title ?? '', 150),
    });
  }
  // Ten at most, in timeline order, and a merged one is never among those left out: anyone can
  // open pull requests that mention an issue, and ten of those must not hide the one that did
  // the work.
  const all = [...out.values()];
  const merged = all.filter((p) => p.state === 'merged').slice(0, 10);
  const rest = all.filter((p) => p.state !== 'merged').slice(0, 10 - merged.length);
  return all.filter((p) => merged.includes(p) || rest.includes(p));
}

/** The code-built "Last comment" line, outside any envelope. */
export function lastCommentLine(state: ThreadState | null, coversEnd: boolean): string {
  return state
    ? `Last comment: by @${state.lastCommentBy} (${state.lastByMaintainer ? 'maintainer' : 'not a maintainer'}) on ${state.lastCommentAt.slice(0, 10)}`
    : `Last comment: ${coversEnd ? '(none)' : 'unknown (not all comments were read)'}`;
}

/**
 * Human comments for a prompt: code-built headers, quoted bodies, at most the last
 * MAX_COMMENTS, and over the character budget the oldest go first (the newest say where the work
 * stands). The caller wraps the result in an untrusted envelope.
 */
export function formatThread(comments: IssueComment[], maxChars = MAX_THREAD_CHARS): string {
  const entries = comments
    .filter((c) => !isBot(c))
    .slice(-MAX_COMMENTS)
    .map(
      (c) =>
        `--- comment by @${safeLogin(c.user?.login)} on ${c.created_at.slice(0, 10)}\n${quoteBody(clip(c.body ?? '', 1500))}`,
    );
  while (entries.length > 1 && entries.join('\n').length > maxChars) entries.shift();
  return entries.join('\n');
}

/**
 * Comments come oldest first, 100 a page: the page with the newest (the broker allows 10), and
 * whether that page reaches the end of the thread.
 */
export async function readNewestComments(
  reader: Pick<SpecialistDeps['reader'], 'listComments'>,
  repo: string,
  issue: PublicIssue,
): Promise<{ comments: IssueComment[]; coversEnd: boolean }> {
  if (issue.comments <= 0) return { comments: [], coversEnd: true };
  const page = Math.min(MAX_COMMENT_PAGES, Math.ceil(issue.comments / 100));
  const comments = await reader.listComments(repo, issue.number, page > 1 ? page : undefined);
  return { comments, coversEnd: issue.comments <= page * 100 };
}

/** The broker's highest comments page (ReadQuery.page). */
const MAX_COMMENT_PAGES = 10;
/** Cheat sheets loaded into one assessment. */
export const MAX_FILES = 4;
