import { quoteBody } from '../specialists/thread.js';
import { z } from 'zod';
import { clip, untrusted } from '@custodes/llm';
import { LessonSource } from '@custodes/schema';
import type { OutcomeEvent, ThreadIssue } from './client.js';
import type { Proposal, Window } from './proposals.js';

/** Threads whose outcome is read per run (two broker reads each, more for long timelines). */
export const MAX_THREADS = 40;
/** Outcome events shown per thread, oldest first after the thread's first proposal. */
export const MAX_EVENTS_PER_THREAD = 60;
/** Events before the thread's first proposal shown as context, newest kept. */
export const MAX_BEFORE_PER_THREAD = 20;
/** Lessons kept per run: the clearest few, so the model does not fill slots. */
export const MAX_LESSONS = 3;
const EVENT_BODY_CHARS = 600;
const ISSUE_BODY_CHARS = 3_000;
const DETAIL_CHARS = 1_500;
const FEEDBACK_CHARS = 20_000;
/** The whole user message; threads that do not fit are left for a later run. */
export const MAX_LESSONS_INPUT_CHARS = 150_000;

/**
 * One thread as the model sees it: the opening post and what happened before the first proposal
 * (context, never citable), its proposals and the outcome events after them.
 */
export interface ThreadInput {
  thread: string;
  issue: ThreadIssue | null;
  before: OutcomeEvent[];
  proposals: Proposal[];
  events: OutcomeEvent[];
}

/**
 * Labels that drive Custodes itself (`custodes_cheatsheet_review` starts a review, and the review
 * removes it when it starts). Agents act under the operator's account, so adding or removing one
 * looks like a person's decision; it is never a verdict on a proposal (#217: two false lessons).
 * shortcut: other labels an agent sets itself (e.g. cheatsheet-review's WAITING_UPDATE) still pass;
 * match them against the broker audit if one turns up in a lesson.
 */
export function isControlLabelEvent(e: OutcomeEvent): boolean {
  return (
    (e.kind === 'labeled' || e.kind === 'unlabeled') &&
    e.label !== null &&
    /^custodes_/i.test(e.label)
  );
}

/** The kind of the outcome event a "Wrong verdict" rejection becomes (ADR 0029 amendment). */
export const WRONG_VERDICT_EVENT = 'wrong_verdict';

/**
 * The outcome events of the operator's "Wrong verdict" rejections (ADR 0033, ADR 0029 amendment):
 * one per proposal that carries one, with the approval id as its event id (the citation), the
 * state the operator says was right and the note as its body. Built by code from the broker's
 * record; the note reaches the model inside the thread's `untrusted()` block like every event.
 */
export function wrongVerdictEvents(proposals: readonly Proposal[]): OutcomeEvent[] {
  return proposals.flatMap((p) =>
    p.source === 'approval' && p.feedback !== undefined
      ? [
          {
            id: p.id,
            url: null,
            kind: WRONG_VERDICT_EVENT,
            actor: 'operator',
            association: null,
            at: p.feedback.at,
            label: null,
            state: p.feedback.operatorState,
            body: p.feedback.note === '' ? null : p.feedback.note,
          },
        ]
      : [],
  );
}

/** Events before the thread's first proposal, by id once, oldest first, the newest kept. */
export function priorEvents(events: readonly OutcomeEvent[], firstAt: string): OutcomeEvent[] {
  const byId = new Map<string, OutcomeEvent>();
  const from = Date.parse(firstAt);
  for (const e of events)
    if (e.at !== null && Date.parse(e.at) < from && !byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()]
    .sort((a, b) => Date.parse(a.at ?? '') - Date.parse(b.at ?? ''))
    .slice(-MAX_BEFORE_PER_THREAD);
}

/** Exactly what the model was given: the citation filter checks lessons against this, nothing else. */
export interface LessonsInput {
  window: Window;
  threads: ThreadInput[];
  message: string;
}

/** Outcome events after the thread's first proposal, by id once, oldest first, capped. */
export function outcomeEvents(events: readonly OutcomeEvent[], firstAt: string): OutcomeEvent[] {
  const byId = new Map<string, OutcomeEvent>();
  const from = Date.parse(firstAt);
  for (const e of events)
    if (e.at !== null && Date.parse(e.at) >= from && !byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()]
    .sort((a, b) => Date.parse(a.at ?? '') - Date.parse(b.at ?? ''))
    .slice(0, MAX_EVENTS_PER_THREAD);
}

function eventLine(e: OutcomeEvent): string {
  const parts = [
    `event ${e.id}`,
    `kind=${e.kind}`,
    `by=${e.actor ?? 'unknown'}`,
    `at=${e.at ?? ''}`,
  ];
  if (e.association !== null) parts.push(`association=${e.association}`);
  if (e.label !== null) parts.push(`label=${e.label}`);
  if (e.state !== null) parts.push(`state=${e.state}`);
  const head = parts.join(' ');
  // Every body line is quoted, so a body cannot start a line that reads as another event's header
  // (security review pass 2 of #205).
  return e.body ? `${head}\n${quoteBody(clip(e.body, EVENT_BODY_CHARS))}` : head;
}

function issueBlock(t: ThreadInput): string {
  if (t.issue === null) return '(opening post not available)';
  // Outside the envelope: only a login-shaped author and an ISO-shaped time.
  const author =
    t.issue.author !== null && /^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(t.issue.author)
      ? t.issue.author
      : 'unknown';
  const at = /^[0-9TZ:.+-]{1,40}$/.test(t.issue.createdAt) ? t.issue.createdAt : 'unknown';
  const head = `opened by ${author} at ${at}`;
  return `${head}\n${untrusted(
    `github:${t.thread}:opening-post`,
    `Title: ${clip(t.issue.title, 300)}\n\n${clip(t.issue.body, ISSUE_BODY_CHARS)}`,
  )}`;
}

function threadBlock(t: ThreadInput): string {
  const proposals = t.proposals
    .map(
      (p) =>
        `- proposal ${p.id} (${p.source}) by ${p.agentId}: ${p.actionType}, status ${p.status}, at ${p.at}\n` +
        untrusted(`proposal:${p.id}`, clip(p.detail, DETAIL_CHARS)),
    )
    .join('\n');
  const events =
    t.events.length > 0
      ? untrusted(`github:${t.thread}`, t.events.map(eventLine).join('\n\n'))
      : '(no outcome events)';
  const before =
    t.before.length > 0
      ? untrusted(`github:${t.thread}:before`, t.before.map(eventLine).join('\n\n'))
      : '(none)';
  return (
    `## Thread ${t.thread}\nOpening post ${issueBlock(t)}\n` +
    `Before the first proposal (context only, never an outcome):\n${before}\n` +
    `Proposals:\n${proposals}\nOutcome events after the first proposal:\n${events}`
  );
}

/**
 * The lessons step's user message and the input it holds. Every piece from GitHub, the broker's
 * action JSON, D1 and the feedback notes is inside `untrusted()`; ids, agent names, action types
 * and times are written by code. Threads are added in order until the message cap.
 */
export function buildLessonsInput(
  window: Window,
  threads: readonly ThreadInput[],
  feedback: readonly { name: string; text: string }[],
): LessonsInput {
  const head = `Proposals made between ${window.since} and ${window.until}. Find the lessons.\n`;
  let notes = '';
  let left = FEEDBACK_CHARS;
  for (const f of feedback) {
    if (left <= 0) break;
    const text = clip(f.text, left);
    left -= text.length;
    notes += `\n${untrusted(`feedback:${f.name}`, text)}`;
  }
  const tail = notes ? `\n\nOperator feedback notes:${notes}` : '';
  const kept: ThreadInput[] = [];
  let body = '';
  for (const t of threads) {
    const block = `\n${threadBlock(t)}\n`;
    if (head.length + body.length + block.length + tail.length > MAX_LESSONS_INPUT_CHARS) break;
    body += block;
    kept.push(t);
  }
  return { window, threads: kept, message: `${head}${body}${tail}` };
}

/** The lessons step's answer. Model output: only what code checks below is used. */
export const LessonsAnswer = z.object({
  lessons: z
    .array(
      z.object({
        proposal: LessonSource.shape.proposal,
        event: LessonSource.shape.event,
        thread: LessonSource.shape.thread,
        mismatch: z.string().min(1).max(400),
      }),
    )
    .max(20),
  injectionDetected: z.boolean(),
});
export type LessonsAnswer = z.infer<typeof LessonsAnswer>;

/** A lesson that passed the citation filter, with what code knows about it. */
export interface Lesson {
  proposal: Proposal;
  event: OutcomeEvent;
  thread: string;
  /** The thread as read this run: code builds a lesson's eval input from it, never the model. */
  context: ThreadInput;
  /** Model text: shown only as inert text in the PR body. */
  mismatch: string;
}

export type DropReason =
  | 'over_limit'
  | 'unknown_proposal'
  | 'thread_mismatch'
  | 'unknown_event'
  | 'event_before_proposal'
  | 'already_cited'
  | 'duplicate';

/**
 * The citation filter (ADR 0029): code, not the prompt, keeps a lesson only when its proposal id and
 * its event id were both in the input given to the model, on the thread the lesson names, and the
 * event came after the proposal. At most `MAX_LESSONS` are kept, in the model's order. A proposal already cited in a cases-lessons.yaml, or cited twice
 * in this answer, gives no second lesson.
 */
export function citedLessons(
  answer: LessonsAnswer,
  input: LessonsInput,
  alreadyCited: ReadonlySet<string>,
): { kept: Lesson[]; dropped: DropReason[] } {
  const proposals = new Map<string, Proposal>();
  const events = new Map<string, Map<string, OutcomeEvent>>();
  const contexts = new Map<string, ThreadInput>();
  for (const t of input.threads) {
    for (const p of t.proposals) proposals.set(p.id, p);
    // Only events after the first proposal are citable; `before` is context.
    events.set(t.thread, new Map(t.events.map((e) => [e.id, e])));
    contexts.set(t.thread, t);
  }
  const kept: Lesson[] = [];
  const dropped: DropReason[] = [];
  for (const l of answer.lessons) {
    const p = proposals.get(l.proposal);
    const e = events.get(l.thread)?.get(l.event);
    const reason: DropReason | null =
      p === undefined
        ? 'unknown_proposal'
        : p.thread !== l.thread
          ? 'thread_mismatch'
          : e === undefined
            ? 'unknown_event'
            : e.at === null || !(Date.parse(e.at) >= Date.parse(p.at))
              ? 'event_before_proposal'
              : alreadyCited.has(p.id)
                ? 'already_cited'
                : kept.some((k) => k.proposal.id === p.id)
                  ? 'duplicate'
                  : kept.length >= MAX_LESSONS
                    ? 'over_limit'
                    : null;
    const context = contexts.get(l.thread);
    if (reason !== null || p === undefined || e === undefined || context === undefined) {
      dropped.push(reason ?? 'unknown_event');
      continue;
    }
    kept.push({ proposal: p, event: e, thread: l.thread, context, mismatch: l.mismatch });
  }
  return { kept, dropped };
}
