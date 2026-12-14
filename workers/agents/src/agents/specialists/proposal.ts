import { z } from 'zod';
import { AUTOMATION_TRIGGER_LABELS } from '@custodes/schema';
import { clip, parseStructured, untrusted, withUntrustedRules } from '@custodes/llm';
import proposalSystemMd from './proposal-system.md';
import { inertNoLinks, inertNoLinksWords } from '../triage/assess.js';
import { issueLabels, type IssueComment, type PublicIssue } from '../triage/github.js';
import { isSafeName, safeLogin } from '../triage/prompt.js';
import { list, text, toIssueNumber, unit } from './lenient.js';
import { RawEvidence, sanitizeComment, VerifiedEvidence, verifyEvidence } from './evidence.js';
import {
  ASK_AUTHOR,
  askedAuthor,
  type AskedAuthor,
  chooseAssignee,
  fillPlaceholders,
} from './assignment.js';
import {
  formatThread,
  isBot,
  isMaintainer,
  lastCommentLine,
  linkedPulls,
  maintainersInThread,
  readNewestComments,
  threadState,
  ThreadState,
  type LinkedPull,
} from './thread.js';
import { linkedIssueNumbers } from '../pr-gate/rules.js';
import { MAX_PROPOSAL_COMMENT, MAX_PROPOSAL_LABELS } from '../triage-apply/bundle.js';
import { instanceForRepo } from '../../instances.js';
import { loadCheatSheets, type SpecialistDeps } from './run.js';
import {
  buildSelectMessage,
  offerableCheatSheets,
  RawSelection,
  SELECT_PROMPT,
  validateSelection,
} from './select.js';

/** Cheat sheets loaded into one assessment. */
const MAX_FILES = 4;

/**
 * The system prompt, from proposal-system.md: a text file (self-improvement may rewrite it, ADR 0029),
 * never code. The evals build the same text from the same file (evals/lib/write-prompts.ts).
 */
export const PROPOSAL_PROMPT = withUntrustedRules(proposalSystemMd);

/** Why a maintainer discussion is still open; the digest words it from code, not model text. */
export const OpenBecause = z.enum(['direction_change', 'asked_maintainers', 'maintainer_question']);

export const RawProposalReview = z.object({
  verdict: z.enum([
    'real_gap',
    'partially_covered',
    'already_covered',
    'not_applicable',
    'unclear',
  ]),
  makesSense: z.boolean(),
  evidence: list(RawEvidence, 8),
  addLabels: list(text(60), MAX_PROPOSAL_LABELS),
  removeLabels: list(text(60), 6),
  // Lenient: an answer without these (or an unknown intent) counts as "unclear", nobody offered.
  authorIntent: z.enum(['offered', 'declined', 'unclear']).catch('unclear').default('unclear'),
  volunteers: list(text(60), 10).default([]),
  askAuthor: z.boolean().catch(false).default(false),
  // Optional for answers that leave it out; "#12" is accepted like 12.
  reviewPr: z
    .union([z.number(), z.string()])
    .nullable()
    .optional()
    .transform((v) => (v === null || v === undefined ? null : toIssueNumber(v))),
  helpWanted: z.boolean(),
  // Optional for answers that leave it out; "#12" is accepted like 12.
  priorDecision: z
    .object({ issue: z.union([z.number(), z.string()]), summary: text(400) })
    .nullable()
    .optional()
    .transform((v) => {
      if (!v) return null;
      const n = toIssueNumber(v.issue);
      return n === null ? null : { issue: n, summary: v.summary };
    }),
  // Fail-safe: a missing or unknown answer counts as an open discussion (no actions, no link).
  discussion: z.enum(['settled', 'open']).catch('open').default('open'),
  openBecause: OpenBecause.nullable().catch(null).default(null),
  explanation: text(1500),
  suggestedComment: text(MAX_PROPOSAL_COMMENT),
  injectionDetected: z.boolean(),
  confidence: unit,
});
export type RawProposalReview = z.infer<typeof RawProposalReview>;

export const ProposalReview = z.object({
  kind: z.literal('proposal'),
  title: z.string(),
  verdict: RawProposalReview.shape.verdict,
  makesSense: z.boolean(),
  evidence: z.array(VerifiedEvidence),
  addLabels: z.array(z.string()),
  removeLabels: z.array(z.string()),
  /** Chosen by code (assignment.ts) from the model's answers and GitHub-set fields. */
  assignTo: z.string().nullable(),
  /** Why `assignTo` was chosen (older stored results have none). */
  assignWhy: z
    .enum(['author offered', 'author declined', 'author silent 2 days', 'no author to ask'])
    .nullable()
    .default(null),
  /** Logins the suggested comment names, put in by code from GitHub-set fields (ADR 0019). */
  mentions: z.array(z.string()).default([]),
  /** When our question to the author was posted, if we asked (GitHub `created_at`). */
  askedAuthorAt: z.string().nullable().default(null),
  /** When this review should run again: the end of the author's 2 days (null: no wait pending). */
  recheckAt: z.string().nullable().default(null),
  /** An open linked PR the maintainer should review instead of assigning anyone. */
  reviewPr: z.number().int().positive().nullable().default(null),
  /** Assignees and linked PRs when the review ran (older stored results have none). */
  assignees: z.array(z.string()).default([]),
  linkedPrs: z
    .array(
      z.object({
        number: z.number().int().positive(),
        state: z.enum(['open', 'merged', 'closed']),
        author: z.string().default('unknown'),
      }),
    )
    .default([]),
  /** A maintainer decision in a referenced issue the review followed (issue checked by code). */
  priorDecision: z
    .object({
      issue: z.number().int().positive(),
      summary: z.string(),
      /** Who pointed at the issue, built by code: the issue body or a maintainer's comment. */
      via: z
        .string()
        .regex(/^(?:the issue body|maintainer @[A-Za-z0-9-]{1,39})$/)
        .nullable()
        .default(null),
    })
    .nullable()
    .default(null),
  /**
   * The model's reading of the thread: "open" while maintainers have not settled a question or a
   * change of direction. Then code keeps no action. Results stored before this field read as
   * "settled", which is how they were produced.
   */
  discussion: z.enum(['settled', 'open']).default('settled'),
  openBecause: OpenBecause.nullable().default(null),
  /** Who spoke last, from GitHub-set fields (defaults keep older stored results readable). */
  thread: ThreadState.nullable().default(null),
  /** Set by the digest when the issue changed after the review (new comments, labels, assignees). */
  changedSinceReview: z.boolean().optional(),
  helpWanted: z.boolean(),
  explanation: z.string(),
  suggestedComment: z.string(),
  injectionDetected: z.boolean(),
  confidence: z.number(),
  consulted: z.array(z.string()),
  dropped: z.array(z.string()),
});
export type ProposalReview = z.infer<typeof ProposalReview>;

const HELP_WANTED = 'HELP_WANTED';
const ACK_OBTAINED = 'ACK_OBTAINED';
/** triage-apply accepts at most six removals (ProposalInput). */
const MAX_REMOVE_LABELS = 6;
/** Referenced issues read per review, and the maintainer-comment budget for each. */
export const MAX_REFERENCED = 3;
const REFERENCED_CHARS = 2000;

/** An issue the proposal refers to, with only its maintainers' comments. */
export interface ReferencedIssue {
  number: number;
  comments: IssueComment[];
  /** Who pointed at it: "the issue body" or "maintainer @login". */
  via: string;
}

/** The author's login, or null when a bot, a deleted account or an unusable login opened the issue. */
export function threadAuthor(issue: PublicIssue): string | null {
  const login = safeLogin(issue.user?.login);
  // GitHub shows an issue from a deleted account as the placeholder user `ghost`.
  return issue.user?.['type'] === 'Bot' || login === 'unknown' || login.toLowerCase() === 'ghost'
    ? null
    : login;
}

/**
 * Distinct, valid logins of the author (when `threadAuthor` gives one) and the commenters, author
 * first. Without an author the list holds commenters only: pass `threadAuthor` along with it, so
 * that nobody reads the first commenter as the author (`{author}`, "author offered").
 */
export function threadPeople(issue: PublicIssue, comments: IssueComment[]): string[] {
  // Bot commenters are never people to assign or name (ADR 0019; security review of #113).
  const all = [
    threadAuthor(issue) ?? undefined,
    ...comments.filter((c) => c.user?.type !== 'Bot').map((c) => c.user?.login),
  ];
  // `ghost` (a deleted account) is nobody to assign or name, as author or as commenter.
  return [
    ...new Set(all.map(safeLogin).filter((l) => l !== 'unknown' && l.toLowerCase() !== 'ghost')),
  ];
}

/** The commenters of `threadPeople`: everyone but the author. */
function threadCommenters(issue: PublicIssue, comments: IssueComment[]): string[] {
  const people = threadPeople(issue, comments);
  return threadAuthor(issue) === null ? people : people.slice(1);
}

/** Code-built: whether and when we asked the author, and whether they answered. */
function askedLine(asked: AskedAuthor | null): string {
  return asked
    ? `Asked the author: yes, on ${asked.at.slice(0, 10)}; the author has ${asked.replied ? '' : 'not '}commented since`
    : 'Asked the author: no';
}

export function buildProposalMessage(
  repo: string,
  issue: PublicIssue,
  comments: IssueComment[],
  labels: string[],
  files: ReadonlyMap<string, string>,
  links: {
    assignees?: string[];
    linkedPrs?: LinkedPull[];
    /** False when the comments read do not reach the newest one. */
    coversEnd?: boolean;
    referenced?: ReferencedIssue[];
    /** Our question to the author, found by code (assignment.ts). */
    asked?: AskedAuthor | null;
  } = {},
): string {
  const coversEnd = links.coversEnd ?? issue.comments <= comments.length;
  const thread = formatThread(comments);
  const referenced = links.referenced ?? [];
  return [
    `Repository: ${repo}`,
    `Known labels: ${labels.join(', ')}`,
    `People in this thread: ${threadPeople(issue, comments).join(', ') || '(none)'}`,
    `Commenters: ${
      threadCommenters(issue, comments)
        .map((p, i) => `${i + 1}. ${p}`)
        .join(', ') || '(none)'
    }`,
    askedLine(links.asked ?? null),
    `Current assignees: ${(links.assignees ?? []).join(', ') || '(none)'}`,
    `Maintainers in this thread: ${maintainersInThread(comments).join(', ') || '(none)'}`,
    lastCommentLine(threadState(issue, comments, coversEnd), coversEnd),
    '',
    'Linked pull requests (number, state, author, title):',
    untrusted(
      `github:issue#${issue.number}:linked-prs`,
      (links.linkedPrs ?? [])
        .map((p) => `#${p.number} ${p.state} by @${p.author}: ${p.title}`)
        .join('\n') || '(none)',
    ),
    '',
    `Issue #${issue.number}, opened by @${safeLogin(issue.user?.login)} on ${issue.created_at.slice(0, 10)}, ` +
      `${issue.comments} comment(s), current labels: ${issueLabels(issue).filter(isSafeName).join(', ') || '(none)'}`,
    untrusted(
      `github:issue#${issue.number}`,
      `Title: ${clip(issue.title, 300)}\n\n${clip(issue.body ?? '', 6000)}`,
    ),
    '',
    `Comments (oldest first, at most the last 30):`,
    untrusted(`github:issue#${issue.number}:comments`, clip(thread || '(none)', 12_000)),
    '',
    'Referenced issues (maintainer comments only):',
    ...(referenced.length
      ? referenced.flatMap((r) => [
          `Issue #${r.number} (referenced by ${r.via}):`,
          untrusted(
            `github:issue#${r.number}:maintainer-comments`,
            formatThread(r.comments, REFERENCED_CHARS) || '(no maintainer comments)',
          ),
        ])
      : ['(none)']),
    '',
    ...[...files].flatMap(([name, text]) => [
      `Cheat sheet ${name}:`,
      untrusted(`cheatsheet:${name}`, clip(text, 30_000)),
      '',
    ]),
  ].join('\n');
}

export function validateProposalReview(
  raw: RawProposalReview,
  ctx: {
    repo: string;
    title: string;
    labels: string[];
    current: string[];
    people: string[];
    /** `threadAuthor`: null when nobody is the author. */
    author: string | null;
    files: ReadonlyMap<string, string>;
    /** Current assignees (valid logins). */
    assignees?: string[];
    linkedPrs?: LinkedPull[];
    /** Code-derived, never from the model. */
    thread?: ThreadState | null;
    /** Issues whose maintainer comments were shown; priorDecision must name one of them. */
    referenced?: number[];
    /** Who pointed at each referenced issue (code-built), for the digest. */
    referencedVia?: ReadonlyMap<number, string>;
    /** Our question to the author, from GitHub-set fields (assignment.ts). */
    asked?: AskedAuthor | null;
    now?: Date;
  },
): ProposalReview {
  const assignees = ctx.assignees ?? [];
  const linkedPrs = ctx.linkedPrs ?? [];
  const dropped: string[] = [];
  const evidence = verifyEvidence(ctx.repo, raw.evidence, ctx.files, dropped);
  const canonical = new Map(ctx.labels.map((l) => [l.toLowerCase(), l]));
  const current = new Set(ctx.current.map((l) => l.toLowerCase()));
  const pick = (names: string[], keep: (lower: string) => boolean): string[] => {
    const out: string[] = [];
    for (const n of names) {
      const c = canonical.get(n.toLowerCase());
      if (c && keep(c.toLowerCase())) {
        if (!out.includes(c)) out.push(c);
      } else dropped.push(`label "${inertNoLinks(n, 40)}"`);
    }
    return out;
  };
  // Never propose a label that starts automation from the operator's account (ADR 0019).
  const trigger = new Set(AUTOMATION_TRIGGER_LABELS.map((l) => l.toLowerCase()));
  const addLabels = pick(raw.addLabels, (l) => !current.has(l) && !trigger.has(l));
  const removeLabels = pick(raw.removeLabels, (l) => current.has(l));
  let reviewPr: number | null = null;
  if (raw.reviewPr !== null) {
    if (linkedPrs.some((p) => p.number === raw.reviewPr && p.state === 'open'))
      reviewPr = raw.reviewPr;
    else dropped.push(`PR #${raw.reviewPr}`);
  }
  const asked = ctx.asked ?? null;
  const choice = chooseAssignee({
    intent: raw.authorIntent,
    volunteers: raw.volunteers,
    people: ctx.people,
    author: ctx.author,
    assignees,
    reviewPr,
    asked,
    now: ctx.now ?? new Date(),
  });
  dropped.push(...choice.dropped);
  const assignTo = choice.assignTo;
  // Ask once: never when we already asked, nobody can be asked, or someone is on it.
  const ask =
    raw.askAuthor &&
    raw.authorIntent === 'unclear' &&
    asked === null &&
    assignTo === null &&
    assignees.length === 0 &&
    reviewPr === null &&
    // There must be an author to ask: a commenter is never asked in the author's place.
    ctx.author !== null;
  let comment = sanitizeComment(raw.suggestedComment);
  if (ask && !comment.includes('{author}'))
    comment = comment ? `${comment}\n\n${ASK_AUTHOR}` : ASK_AUTHOR;
  const filled = fillPlaceholders(comment, ctx.people, ctx.author);
  if (!filled.ok) dropped.push('comment (bad placeholder)');
  // The appended question and filled placeholders can take the comment past what triage-apply
  // accepts; then the whole one-click link would be refused. Drop the comment, keep the rest.
  const tooLong = filled.ok && filled.text.length > MAX_PROPOSAL_COMMENT;
  if (tooLong) dropped.push('comment (too long)');
  const suggestedComment = filled.ok && !tooLong ? filled.text : '';
  const mentions = filled.ok && !tooLong ? filled.mentions : [];
  // Nobody is needed when someone is assigned, already assigned, or a PR does the work.
  const helpWanted =
    raw.helpWanted && assignTo === null && assignees.length === 0 && reviewPr === null;
  // HELP_WANTED belongs only on an accepted issue nobody works on: the issue template adds it to
  // every new issue, so it goes while a proposal is not accepted (operator decision 2026-12-01).
  const accepting =
    current.has(ACK_OBTAINED.toLowerCase()) ||
    addLabels.some((l) => l.toLowerCase() === ACK_OBTAINED.toLowerCase());
  const wantLabel = helpWanted && accepting;
  // Someone is (or will be) on it, or the issue is not accepted: never add "help wanted".
  if (!wantLabel) {
    const i = addLabels.findIndex((l) => l.toLowerCase() === HELP_WANTED.toLowerCase());
    if (i >= 0) addLabels.splice(i, 1);
  }
  const helpLabel = canonical.get(HELP_WANTED.toLowerCase());
  if (
    wantLabel &&
    helpLabel &&
    !current.has(helpLabel.toLowerCase()) &&
    !addLabels.includes(helpLabel) &&
    addLabels.length < MAX_PROPOSAL_LABELS
  )
    addLabels.push(helpLabel);
  if (
    !wantLabel &&
    helpLabel &&
    current.has(helpLabel.toLowerCase()) &&
    !removeLabels.includes(helpLabel) &&
    removeLabels.length < MAX_REMOVE_LABELS
  )
    removeLabels.push(helpLabel);
  let priorDecision: ProposalReview['priorDecision'] = null;
  if (raw.priorDecision) {
    if ((ctx.referenced ?? []).includes(raw.priorDecision.issue))
      priorDecision = {
        issue: raw.priorDecision.issue,
        summary: inertNoLinksWords(raw.priorDecision.summary, 300),
        via: ctx.referencedVia?.get(raw.priorDecision.issue) ?? null,
      };
    else dropped.push(`decision in #${raw.priorDecision.issue}`);
  }
  const covered = raw.verdict === 'already_covered' || raw.verdict === 'partially_covered';
  // An open maintainer discussion: the model can only take actions away here, never add them.
  const open = raw.discussion === 'open';
  return {
    kind: 'proposal',
    title: inertNoLinks(ctx.title, 200),
    verdict: covered && evidence.length === 0 ? 'unclear' : raw.verdict,
    makesSense: raw.makesSense,
    evidence,
    addLabels: open ? [] : addLabels,
    removeLabels: open ? [] : removeLabels,
    reviewPr,
    assignees,
    // Titles are untrusted and stay out of the stored result and the digest.
    linkedPrs: linkedPrs.map((p) => ({ number: p.number, state: p.state, author: p.author })),
    assignTo: open ? null : assignTo,
    assignWhy: open ? null : choice.why,
    mentions: open ? [] : mentions,
    askedAuthorAt: asked?.at ?? null,
    recheckAt: choice.recheckAt,
    helpWanted: open ? false : helpWanted,
    priorDecision,
    discussion: raw.discussion,
    openBecause: open ? (raw.openBecause ?? null) : null,
    thread: ctx.thread ?? null,
    explanation: inertNoLinksWords(raw.explanation, 700),
    suggestedComment: open ? '' : suggestedComment,
    injectionDetected: raw.injectionDetected,
    confidence: raw.confidence,
    consulted: [...ctx.files.keys()],
    dropped,
  };
}

/**
 * Issues the proposal refers to: references in the issue body and in maintainers' comments (a
 * contributor's comment cannot point the review at a thread), same repository, up to
 * MAX_REFERENCED. Pull requests are skipped (linked PRs are covered separately). Only maintainer
 * comments are kept. A reference that cannot be read is skipped: it is context, not evidence.
 */
export async function readReferencedIssues(
  repo: string,
  issue: PublicIssue,
  comments: IssueComment[],
  deps: Pick<SpecialistDeps, 'reader'>,
): Promise<ReferencedIssue[]> {
  // Maintainers' pointers first (newest first), then the author's body: the author cannot crowd
  // out a maintainer's reference. Quoted lines in a maintainer comment are someone else's words.
  const sources = [
    ...comments
      .filter((c) => isMaintainer(c) && !isBot(c))
      .reverse()
      .map((c) => ({
        text: (c.body ?? '')
          .split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)
          .filter((l) => !/^\s*>/.test(l))
          .join('\n'),
        via: `maintainer @${safeLogin(c.user?.login)}`,
      })),
    { text: issue.body ?? '', via: 'the issue body' },
  ];
  const refs: { n: number; via: string }[] = [];
  for (const { text, via } of sources)
    for (const n of linkedIssueNumbers(text, repo, issue.number))
      if (!refs.some((r) => r.n === n)) refs.push({ n, via });
  const out: ReferencedIssue[] = [];
  for (const { n, via } of refs) {
    if (out.length >= MAX_REFERENCED) break;
    try {
      const ref = await deps.reader.getIssue(repo, n);
      if (ref.pull_request !== undefined) continue;
      const { comments: all } = await readNewestComments(deps.reader, repo, ref);
      out.push({ number: n, comments: all.filter((c) => isMaintainer(c) && !isBot(c)), via });
    } catch {
      continue;
    }
  }
  return out;
}

/** Reviews one community proposal. Returns null when the issue is no longer open. */
export async function reviewProposal(
  repo: string,
  issueNumber: number,
  deps: SpecialistDeps,
): Promise<ProposalReview | null> {
  const issue = await deps.reader.getIssue(repo, issueNumber);
  if (issue.state !== undefined && issue.state !== 'open') return null;
  const [{ comments, coversEnd }, allLabels, allCheatSheets, timeline] = await Promise.all([
    readNewestComments(deps.reader, repo, issue),
    deps.reader.listLabels(repo),
    deps.reader.listCheatSheets(repo),
    deps.reader.listTimeline(repo, issueNumber),
  ]);
  const linkedPrs = linkedPulls(repo, timeline);
  const assignees = (issue.assignees ?? [])
    .map((a) => safeLogin(a.login))
    .filter((l) => l !== 'unknown');
  const labels = allLabels.filter(isSafeName);
  const cheatSheets = offerableCheatSheets(allCheatSheets);
  const selection = parseStructured(
    RawSelection,
    await deps.select(SELECT_PROMPT, buildSelectMessage(repo, issue, cheatSheets), issueNumber),
  );
  const files = await loadCheatSheets(
    repo,
    validateSelection(selection, cheatSheets).slice(0, MAX_FILES),
    deps,
  );
  const referenced = await readReferencedIssues(repo, issue, comments, deps);
  const asked = askedAuthor(issue, comments, instanceForRepo(repo)?.applyActor);
  const text = await deps.assess(
    PROPOSAL_PROMPT,
    buildProposalMessage(repo, issue, comments, labels, files, {
      assignees,
      linkedPrs,
      coversEnd,
      referenced,
      asked,
    }),
    issueNumber,
  );
  const result = validateProposalReview(parseStructured(RawProposalReview, text), {
    repo,
    title: issue.title,
    labels,
    current: issueLabels(issue),
    people: threadPeople(issue, comments),
    author: threadAuthor(issue),
    files,
    assignees,
    linkedPrs,
    thread: threadState(issue, comments, coversEnd),
    // A decision needs maintainer words behind it: issues shown without any do not count.
    referenced: referenced.filter((r) => r.comments.length > 0).map((r) => r.number),
    referencedVia: new Map(referenced.map((r) => [r.number, r.via])),
    asked,
    now: deps.now?.() ?? new Date(),
  });
  return { ...result, injectionDetected: result.injectionDetected || selection.injectionDetected };
}
