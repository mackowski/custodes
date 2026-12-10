import { quoteBody } from '../specialists/thread.js';
import { z } from 'zod';
import { clip, untrusted } from '@custodes/llm';
import { LessonSource } from '@custodes/schema';
import type { OutcomeEvent } from './client.js';
import type { Proposal, Window } from './proposals.js';

/** Threads whose outcome is read per run (two broker reads each, more for long timelines). */
export const MAX_THREADS = 40;
/** Outcome events shown per thread, oldest first after the thread's first proposal. */
export const MAX_EVENTS_PER_THREAD = 60;
const EVENT_BODY_CHARS = 600;
const DETAIL_CHARS = 1_500;
const FEEDBACK_CHARS = 20_000;
/** The whole user message; threads that do not fit are left for a later run. */
export const MAX_LESSONS_INPUT_CHARS = 150_000;

/** One thread as the model sees it: its proposals and the outcome events after them. */
export interface ThreadInput {
  thread: string;
  proposals: Proposal[];
  events: OutcomeEvent[];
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
  return `## Thread ${t.thread}\nProposals:\n${proposals}\nOutcome events after the first proposal:\n${events}`;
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
  /** Model text: shown only as inert text in the PR body. */
  mismatch: string;
}

export type DropReason =
  | 'unknown_proposal'
  | 'thread_mismatch'
  | 'unknown_event'
  | 'event_before_proposal'
  | 'already_cited'
  | 'duplicate';

/**
 * The citation filter (ADR 0029): code, not the prompt, keeps a lesson only when its proposal id and
 * its event id were both in the input given to the model, on the thread the lesson names, and the
 * event came after the proposal. A proposal already cited in a cases-lessons.yaml, or cited twice
 * in this answer, gives no second lesson.
 */
export function citedLessons(
  answer: LessonsAnswer,
  input: LessonsInput,
  alreadyCited: ReadonlySet<string>,
): { kept: Lesson[]; dropped: DropReason[] } {
  const proposals = new Map<string, Proposal>();
  const events = new Map<string, Map<string, OutcomeEvent>>();
  for (const t of input.threads) {
    for (const p of t.proposals) proposals.set(p.id, p);
    events.set(t.thread, new Map(t.events.map((e) => [e.id, e])));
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
                  : null;
    if (reason !== null || p === undefined || e === undefined) {
      dropped.push(reason ?? 'unknown_event');
      continue;
    }
    kept.push({ proposal: p, event: e, thread: l.thread, mismatch: l.mismatch });
  }
  return { kept, dropped };
}
