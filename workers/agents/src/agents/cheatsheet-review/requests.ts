/**
 * Earlier requests on a pull request, and the size of each changed cheat sheet before and after
 * (#91, #161, ADR 0017 amendment): comments, review summaries and inline threads by anyone but bots
 * and the PR author, plus the findings of this agent's own earlier reviews (`ownPost`) shown as
 * AUTOMATED_BY. Who counts as a maintainer comes from GitHub's `author_association` (OWNER, MEMBER,
 * COLLABORATOR), the filter of ADR 0013; only a maintainer's open request keeps a review from
 * MERGE. The bodies stay untrusted. Pure.
 */
import { AGENT_TRAILER, MAINTAINER_ASSOCIATIONS } from '../pr-gate/rules.js';
import { safeLogin } from '../triage/prompt.js';
import type { IssueComment, PullReview, ReviewComment } from '../triage/github.js';

/** The marker every review this agent posts starts with (render.ts). */
export const OWN_REVIEW_MARKER = 'Automated LLM review (multi-model)';
/** Requests shown to the judge: the newest ones (#161: threads and earlier reviews count too). */
export const MAX_REQUESTS = 20;
/** Who an earlier automated review is shown as: never a login, so never a maintainer. */
export const AUTOMATED_BY = 'earlier-automated-review';

export interface MaintainerRequest {
  /** Login in GitHub's charset (safeLogin), or AUTOMATED_BY. */
  by: string;
  at: string;
  /**
   * `comment`: a maintainer's conversation comment; `review`: a review summary; `thread`: an inline
   * review thread with the author's replies; `automated`: a must-fix or should-fix of an earlier
   * review by this agent, or its inline suggestion (#161 item 16).
   */
  kind: 'review' | 'comment' | 'thread' | 'automated';
  body: string;
  /** OWNER, MEMBER or COLLABORATOR: only their open requests keep a review from MERGE (#161). */
  maintainer: boolean;
  /** `path:line` of an inline thread. */
  where?: string;
}

interface Authored {
  user?: { login: string; type?: string | undefined } | null;
  author_association?: string | undefined;
  body?: string | null | undefined;
}

/** Lines of a body that are not Markdown quotes (a maintainer quoting the bot keeps their own words). */
function unquoted(body: string): string {
  return body
    .split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)
    .filter((l) => !/^\s*>/.test(l))
    .join('\n');
}

function counts(x: Authored, prAuthor: string, anyone = false): boolean {
  const login = x.user?.login ?? '';
  const body = x.body ?? '';
  const own = unquoted(body);
  return (
    (anyone || MAINTAINER_ASSOCIATIONS.has(x.author_association ?? '')) &&
    x.user?.type !== 'Bot' &&
    !login.endsWith('[bot]') &&
    // The PR author is never their own maintainer (as in pr-gate's maintainerComments, ADR 0013).
    login.toLowerCase() !== prAuthor.toLowerCase() &&
    body.trim() !== '' &&
    // Anything an agent posted: the broker trailer (cannot be left out) or this agent's notice.
    !AGENT_TRAILER.test(own) &&
    !own.includes(OWN_REVIEW_MARKER)
  );
}

const isMaintainer = (x: Authored) => MAINTAINER_ASSOCIATIONS.has(x.author_association ?? '');

/**
 * Text this agent posted earlier: the marker, from a maintainer account (the broker posts as the
 * operator) that is not the PR author. The marker alone is text anyone can type (security review
 * of #184, finding 1).
 */
export function ownPost(x: Authored, marker: string, prAuthor: string): boolean {
  const login = x.user?.login ?? '';
  return (
    (x.body ?? '').includes(marker) &&
    isMaintainer(x) &&
    login !== '' &&
    login.toLowerCase() !== prAuthor.toLowerCase()
  );
}

const safePath = (p: string) => p.replace(/[^A-Za-z0-9_./-]/g, '').slice(0, 120);

/** The marker on every inline suggestion this agent posts (render.ts). */
export const OWN_SUGGESTION_MARKER = 'Custodes LLM suggestion';
const THREAD_CHARS = 1_500;

/**
 * #161 item 16: the must-fix and should-fix items of an earlier review by this agent. Code wrote
 * that list ("N. **SEVERITY** `file:line` (Dimension): text"), so it parses; the text is still
 * model output and stays data.
 */
function automatedItems(r: PullReview): MaintainerRequest[] {
  const body = r.body ?? '';
  const out: MaintainerRequest[] = [];
  let section = '';
  for (const line of body.split('\n')) {
    const h = /^### (.+)$/.exec(line);
    if (h) section = h[1] ?? '';
    if (section !== 'Must-fix before merge' && section !== 'Should-fix') continue;
    const m = /^\d+\. \*\*(BLOCKER|MAJOR|MINOR|NIT)\*\* `([^`]*)` \([^)]*\): (.+)$/.exec(line);
    if (m)
      out.push({
        by: AUTOMATED_BY,
        at: r.submitted_at ?? '',
        kind: 'automated',
        body: `${section === 'Should-fix' ? 'should-fix' : 'must-fix'} ${m[1] ?? ''} at ${m[2] ?? ''}: ${m[3] ?? ''}`,
        maintainer: false,
      });
  }
  return out;
}

/**
 * Inline threads (#161 item 16): each human's first comment with the pull request author's replies
 * under it, so the judge sees what was asked and what the author says they did. This agent's own
 * inline suggestions count as `automated`.
 */
function threads(comments: readonly ReviewComment[], prAuthor: string): MaintainerRequest[] {
  const author = prAuthor.toLowerCase();
  const replies = new Map<number, ReviewComment[]>();
  for (const c of comments)
    if (c.in_reply_to_id !== undefined)
      replies.set(c.in_reply_to_id, [...(replies.get(c.in_reply_to_id) ?? []), c]);
  return comments
    .filter((c) => c.in_reply_to_id === undefined)
    .flatMap((c): MaintainerRequest[] => {
      const automated = ownPost(c, OWN_SUGGESTION_MARKER, prAuthor);
      if (!automated && !counts(c, prAuthor, true)) return [];
      const answers = (replies.get(c.id) ?? [])
        .filter((r) => (r.user?.login ?? '').toLowerCase() === author)
        // Every line carries the prefix: an unmarked second line would read as the thread
        // starter's, a maintainer's request (ninth security review of #184).
        .flatMap((r) =>
          unquoted(r.body ?? '')
            .trim()
            .split('\n')
            .map((l) => `Author replied: ${l}`),
        );
      const body = [unquoted(c.body ?? '').trim(), ...answers].join('\n').slice(0, THREAD_CHARS);
      const line = c.line ?? c.original_line;
      return [
        {
          by: automated ? AUTOMATED_BY : safeLogin(c.user?.login),
          at: c.created_at,
          kind: automated ? 'automated' : 'thread',
          body,
          maintainer: !automated && isMaintainer(c),
          // The path is the author's: only path characters reach the code-built header (fourth
          // security review of #184: a newline could forge a maintainer record).
          ...(c.path ? { where: `${safePath(c.path)}${line ? `:${line}` : ''}` } : {}),
        },
      ];
    });
}

/** Who wrote an inline suggestion the author may have applied (#161 items 19, 20). */
export type SuggestedBy = 'maintainer' | 'reviewer' | 'automated';

/**
 * Lines of the inline suggestion blocks on a pull request, by file (#161 items 19, 20): this
 * agent's, maintainers' and other reviewers', never the author's own. Lines shorter than 20
 * characters are left out: they match too much.
 */
export function earlierSuggestions(
  comments: readonly ReviewComment[],
  prAuthor: string,
): { by: SuggestedBy; path: string; lines: string[] }[] {
  return comments.flatMap((c) => {
    // Cut before the regex: on 65 KB of unclosed openers it takes ~115 ms a comment, 100 comments
    // a run (eighth security review of #184); a real suggestion fits in 8 KB.
    const body = (c.body ?? '').slice(0, 8_000);
    const automated = ownPost(c, OWN_SUGGESTION_MARKER, prAuthor);
    if (!c.path || (!automated && !counts(c, prAuthor, true))) return [];
    const by: SuggestedBy = automated ? 'automated' : isMaintainer(c) ? 'maintainer' : 'reviewer';
    return [...body.matchAll(/^(`{3,})suggestion[^\n]*\n([\s\S]*?)^\1\s*$/gm)].map((m) => ({
      by,
      path: c.path ?? '',
      lines: (m[2] ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length >= 20),
    }));
  });
}

/**
 * Head lines whose text is a line of an earlier suggestion in the same file: the author applied
 * it. A maintainer's or this agent's suggestion wins over another reviewer's on the same line.
 */
export function suggestedLines(
  contents: ReadonlyMap<string, string>,
  suggestions: readonly { by: SuggestedBy; path: string; lines: string[] }[],
): Map<string, Map<number, SuggestedBy>> {
  const out = new Map<string, Map<number, SuggestedBy>>();
  for (const [path, text] of contents) {
    const mine = suggestions.filter((s) => s.path === path);
    if (mine.length === 0) continue;
    const lines = new Map<number, SuggestedBy>();
    text.split('\n').forEach((l, i) => {
      const t = l.trim();
      if (t.length < 20) return;
      const hits = mine.filter((s) => s.lines.includes(t)).map((s) => s.by);
      const by = hits.find((b) => b !== 'reviewer') ?? hits[0];
      if (by) lines.set(i + 1, by);
    });
    if (lines.size > 0) out.set(path, lines);
  }
  return out;
}

/**
 * Earlier requests on a pull request, oldest first, the newest MAX kept (#91, #161 item 16):
 * maintainers' conversation comments, every human's review summary and inline threads, and the
 * must-fix and should-fix items and suggestions of this agent's earlier reviews. `maintainer` says
 * whose open request keeps a review from MERGE; the rest are shown and tracked only.
 */
export function maintainerRequests(
  comments: readonly IssueComment[],
  reviews: readonly PullReview[],
  prAuthor = '',
  reviewComments: readonly ReviewComment[] = [],
): MaintainerRequest[] {
  const all: MaintainerRequest[] = [
    ...comments
      .filter((c) => counts(c, prAuthor))
      .map((c) => ({
        by: safeLogin(c.user?.login),
        at: c.created_at,
        kind: 'comment' as const,
        // Only the maintainer's own words: a quote-reply carries someone else's text.
        body: unquoted(c.body ?? '').trim(),
        maintainer: true,
      })),
    ...reviews
      // A pending review is not posted; a dismissed one was withdrawn.
      .filter((r) => counts(r, prAuthor, true) && r.state !== 'PENDING' && r.state !== 'DISMISSED')
      .map((r) => ({
        by: safeLogin(r.user?.login),
        at: r.submitted_at ?? '',
        kind: 'review' as const,
        body: unquoted(r.body ?? '').trim(),
        maintainer: isMaintainer(r),
      })),
    ...reviews
      .filter((r) => r.state !== 'DISMISSED' && ownPost(r, OWN_REVIEW_MARKER, prAuthor))
      .flatMap(automatedItems),
    ...threads(reviewComments, prAuthor),
  ].filter((r) => r.by !== 'unknown' && r.body !== '');
  const byDate = (a: MaintainerRequest, b: MaintainerRequest) =>
    Date.parse(a.at) - Date.parse(b.at);
  // Maintainers first, then the newest of everyone else in the room left: anyone may now comment,
  // and a flood of other comments must not push a maintainer's request out of the window (second
  // security review of #184, finding 1).
  const maintainers = all
    .filter((r) => r.maintainer)
    .sort(byDate)
    .slice(-MAX_REQUESTS);
  const room = MAX_REQUESTS - maintainers.length;
  const others =
    room > 0
      ? all
          .filter((r) => !r.maintainer)
          .sort(byDate)
          .slice(-room)
      : [];
  return [...maintainers, ...others].sort(byDate);
}

export interface SheetSize {
  words: number;
  lines: number;
  codeBlocks: number;
}

/**
 * Words, lines and fenced code blocks of a Markdown file. Lines count every line, blank ones too,
 * as the diff and editors do (a final newline does not start another line; `wc -l` counts one fewer
 * when the file has no final newline): a maintainer compares this fact with the diff (OWASP PR 3004 showed 59 → 66 for a 96 → 107 line file).
 */
export function sheetSize(markdown: string): SheetSize {
  const lines = markdown === '' ? 0 : markdown.replace(/\r?\n$/, '').split(/\r?\n/).length;
  return {
    words: words(markdown),
    lines,
    codeBlocks: Math.floor(fences(markdown) / 2),
  };
}

const fences = (text: string) => (text.match(/^\s{0,3}(`{3,}|~{3,})/gm) ?? []).length;
const words = (text: string) => (text.match(/\S+/g) ?? []).length;

/**
 * The sheet before this pull request, from its head content and the diff (#155): head minus added
 * lines plus removed lines. The default branch is not the base: once it moves on, its size no longer
 * matches the diff (OWASP PRs 2902 → 2925 → 2927 chained 596 → 506 → 416). Undefined when the patch
 * does not account for every changed line (GitHub leaves `patch` out of large diffs).
 */
export function sizeBefore(
  head: string,
  added: readonly string[],
  removed: readonly string[],
  counts: { additions: number; deletions: number },
): SheetSize | undefined {
  if (added.length !== counts.additions || removed.length !== counts.deletions) return undefined;
  const h = sheetSize(head);
  const join = (l: readonly string[]) => l.join('\n');
  return {
    words: h.words - words(join(added)) + words(join(removed)),
    lines: h.lines - added.length + removed.length,
    codeBlocks: Math.floor((fences(head) - fences(join(added)) + fences(join(removed))) / 2),
  };
}
