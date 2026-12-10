import { z } from 'zod';
import { clip, inertText, untrusted } from '@custodes/llm';
import {
  CasesLessonsFile,
  DRAFT_MAX_FILE_BYTES,
  DRAFT_MAX_FILES,
  DRAFT_MAX_TOTAL_BYTES,
  draftPathProblem,
  existingFileProblem,
  LessonCase,
  LessonExpectation,
  LessonSource,
  type DraftFile,
} from '@custodes/schema';
import type { Lesson } from './lessons.js';
import { INJECTION_WARNING } from './mail.js';
import type { Window } from './proposals.js';
import {
  countTopLevelItems,
  fixtureVarsProblem,
  formatLessonCase,
  LESSON_SUITES,
  suiteCaseLimit,
  templateProblem,
} from '../../../../../evals/lib/cases-lessons.js';
import { casesLessonsPath } from './suites.js';

/** One file the model may rewrite, as read from `main` this run. */
export interface GivenFile {
  path: string;
  suite: string;
  content: string;
}

/** The draft step's answer. Model output: code checks every part before anything reaches the broker. */
export const DraftAnswer = z.object({
  changes: z
    .array(
      z.object({
        path: z.string().min(1).max(255),
        content: z.string().max(DRAFT_MAX_FILE_BYTES),
        lessons: z.array(LessonSource.shape.proposal).min(1).max(20),
      }),
    )
    .max(6),
  cases: z
    .array(
      z.object({
        proposal: LessonSource.shape.proposal,
        description: z.string().min(1).max(200),
        vars: z.record(
          z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,40}$/),
          z.union([z.string().max(20_000), z.record(z.string(), z.unknown())]),
        ),
        expect: z.array(LessonExpectation).min(1).max(10),
      }),
    )
    .max(10),
  injectionDetected: z.boolean(),
});
export type DraftAnswer = z.infer<typeof DraftAnswer>;

/** Why a draft is refused; the run sends no pull request and e-mails this code. */
export type DraftRefusal =
  | 'empty_draft'
  | 'path_not_given'
  | 'no_change'
  | 'uncited_change'
  | 'uncited_case'
  | 'invalid_case'
  | 'prompt_change_without_case'
  | 'too_many_cases'
  | 'cases_unreadable'
  | 'too_many_files'
  | 'file_too_large'
  | 'too_large'
  | 'frontmatter_changed'
  | `path:${string}`;

export type DraftResult =
  { ok: true; files: DraftFile[]; cases: number } | { ok: false; code: DraftRefusal };

/** A fresh `cases-lessons.yaml` starts with this comment; the cases follow it. */
export const CASES_LESSONS_HEADER =
  '# Lesson cases added by self-improvement (ADR 0029). Data only: one fixed assertion in this\n' +
  "# suite's promptfooconfig.yaml interprets `expect`. Only the operator retires cases.\n";

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** A sub-agent definition (`agent.md`): its frontmatter holds tools, model and tier. */
const AGENT_MD = /(^|\/)agent\.md$/;

/**
 * The frontmatter of a markdown file: from an opening `---` line up to and including the closing
 * one; '' when there is none. An opening line without a closing one makes the whole file count,
 * so any change to it is refused (fail closed).
 */
export function frontmatterOf(text: string): string {
  if (!/^---\r?\n/.test(text)) return '';
  const m = /\r?\n---[ \t]*(\r?\n|$)/.exec(text.slice(3));
  return m === null ? text : text.slice(0, 3 + m.index + m[0].length);
}

/**
 * Turns the model's draft into the files of one `pr.draft.create`, or refuses it. The same checks
 * the broker makes (`draftPathProblem`, `existingFileProblem`, the size caps) run here first, so a
 * refused draft costs no broker call; on top of them:
 * - a change may only rewrite a file the model was given, and must cite surviving lessons;
 * - each case cites a surviving lesson, and code, not the model, writes its source, suite and paths;
 * - every change under `workers/agents/src/` comes with at least one new case of its suite;
 * - an `agent.md` keeps its frontmatter byte for byte (its tools, model and tier are not lessons).
 */
export function buildDraft(
  answer: DraftAnswer,
  lessons: readonly Lesson[],
  given: readonly GivenFile[],
  casesLessons: ReadonlyMap<string, string | null>,
  runId: string,
  /** Cases in each suite's cases.yaml; a suite missing here could not be read and gets no case. */
  suiteCases: ReadonlyMap<string, number>,
): DraftResult {
  if (answer.changes.length === 0 && answer.cases.length === 0)
    return { ok: false, code: 'empty_draft' };
  const lessonOf = new Map(lessons.map((l) => [l.proposal.id, l]));
  const files: DraftFile[] = [];

  const suitesWithCases = new Set<string>();
  const newLines = new Map<string, string[]>();
  const built: LessonCase[] = [];
  for (const [i, c] of answer.cases.entries()) {
    const lesson = lessonOf.get(c.proposal);
    if (lesson === undefined) return { ok: false, code: 'uncited_case' };
    const suite = lesson.proposal.suite;
    const fixture = `evals/fixtures/${suite}/lessons/${runId.slice(0, 8)}-${String(i + 1)}.json`;
    const parsed = LessonCase.safeParse({
      description: c.description,
      source: { proposal: lesson.proposal.id, event: lesson.event.id, thread: lesson.thread },
      fixture,
      expect: c.expect,
    });
    const fixtureJson = `${JSON.stringify(c.vars, null, 2)}\n`;
    // The CI loader's own checks (evals/lib/cases-lessons.ts, fs-free): vars and template syntax.
    if (!parsed.success || fixtureVarsProblem(suite, fixtureJson) !== null)
      return { ok: false, code: 'invalid_case' };
    const strings = [
      c.description,
      ...c.expect.flatMap((e): unknown[] => Object.values(e as Record<string, unknown>).flat()),
    ].filter((v): v is string => typeof v === 'string');
    if (strings.some((v) => templateProblem(v) !== null))
      return { ok: false, code: 'invalid_case' };
    built.push(parsed.data);
    files.push({ path: fixture, content: fixtureJson });
    newLines.set(suite, [...(newLines.get(suite) ?? []), formatLessonCase(parsed.data)]);
    suitesWithCases.add(suite);
  }

  // The whole set again, as the CI schema check will read it.
  if (!CasesLessonsFile.safeParse(built).success) return { ok: false, code: 'invalid_case' };

  const givenOf = new Map(given.map((g) => [g.path, g]));
  for (const ch of answer.changes) {
    const g = givenOf.get(ch.path);
    if (g === undefined) return { ok: false, code: 'path_not_given' };
    if (ch.content === g.content) return { ok: false, code: 'no_change' };
    if (AGENT_MD.test(ch.path) && frontmatterOf(ch.content) !== frontmatterOf(g.content))
      return { ok: false, code: 'frontmatter_changed' };
    if (!ch.lessons.every((id) => lessonOf.has(id))) return { ok: false, code: 'uncited_change' };
    if (ch.path.startsWith('workers/agents/src/') && !suitesWithCases.has(g.suite))
      return { ok: false, code: 'prompt_change_without_case' };
    if (files.some((f) => f.path === ch.path)) return { ok: false, code: 'path_not_given' };
    files.push({ path: ch.path, content: ch.content });
  }

  for (const [suite, lines] of newLines) {
    const current = casesLessons.get(suite) ?? null;
    // The suite's limit counts cases.yaml and cases-lessons.yaml together (CI checks it again).
    const handWritten = suiteCases.get(suite);
    if (handWritten === undefined) return { ok: false, code: 'cases_unreadable' };
    const existingCases = handWritten + (current === null ? 0 : countTopLevelItems(current));
    if (existingCases + lines.length >= suiteCaseLimit(suite))
      return { ok: false, code: 'too_many_cases' };
    const prefix = current ?? CASES_LESSONS_HEADER;
    const next = `${prefix}${prefix.endsWith('\n') || prefix === '' ? '' : '\n'}${lines.join('')}`;
    const path = casesLessonsPath(suite);
    const problem = existingFileProblem(path, current, next);
    if (problem !== null) return { ok: false, code: `path:${problem}` };
    files.push({ path, content: next });
  }

  if (files.length > DRAFT_MAX_FILES) return { ok: false, code: 'too_many_files' };
  let total = 0;
  for (const f of files) {
    const problem = draftPathProblem(f.path);
    if (problem !== null) return { ok: false, code: `path:${problem}` };
    // Fixtures are new files: the run id names them, and the broker refuses one that exists.
    const size = bytes(f.content);
    if (size > DRAFT_MAX_FILE_BYTES) return { ok: false, code: 'file_too_large' };
    total += size;
  }
  if (total > DRAFT_MAX_TOTAL_BYTES) return { ok: false, code: 'too_large' };
  return { ok: true, files, cases: answer.cases.length };
}

/** The draft step's user message: lessons, the files the model may rewrite, existing cases. */
export function buildDraftMessage(
  lessons: readonly Lesson[],
  given: readonly GivenFile[],
  casesLessons: ReadonlyMap<string, string | null>,
): string {
  const ls = lessons
    .map(
      (l) =>
        `- lesson for proposal ${l.proposal.id} (${l.proposal.agentId}, suite ${l.proposal.suite}, ` +
        `${l.proposal.actionType}) on ${l.thread}, outcome event ${l.event.id} (${l.event.kind} by ` +
        `${l.event.actor ?? 'unknown'})\n` +
        untrusted(`lesson:${l.proposal.id}`, l.mismatch),
    )
    .join('\n');
  const fs = given
    .map((g) => `### ${g.path} (suite ${g.suite})\n${untrusted(`file:${g.path}`, g.content)}`)
    .join('\n\n');
  const cs = [...casesLessons]
    .filter(([, text]) => text !== null)
    .map(
      ([suite, text]) =>
        `### ${casesLessonsPath(suite)}\n${untrusted(`file:${suite}`, clip(text ?? '', 20_000))}`,
    )
    .join('\n\n');
  const suites = [...new Set(lessons.map((l) => l.proposal.suite))];
  const vars = suites
    .map((suite) => {
      const spec = LESSON_SUITES[suite] ?? {};
      const names = Object.entries(spec).map(([k, kind]) => `${k} (${kind})`);
      return `- suite ${suite}: ${names.join(', ') || 'takes no cases'}`;
    })
    .join('\n');
  return `Lessons:\n${ls}\n\nCase vars per suite (exactly these, nothing else):\n${vars}\n\nFiles you may change:\n${fs}\n\nExisting lesson cases:\n${cs || '(none)'}`;
}

/**
 * A thread as plain text: the broker's comment rules refuse links and `owner/repo#N` in the title
 * and body (they would cross-reference someone else's timeline), so `OWASP/CheatSheetSeries#12`
 * becomes `OWASP/CheatSheetSeries issue 12`.
 */
export function plainThread(thread: string): string {
  const [repo, n] = thread.split('#');
  return `${repo ?? ''} issue ${n ?? ''}`;
}

/**
 * Model text in the PR body: one line, and nothing the comment rules refuse (links, mentions,
 * `#N` references, character references, angle brackets, so no HTML comment marker) or that breaks out of a code span.
 */
function inert(s: string): string {
  return inertText(s, 300)
    .replace(/https?:\S*|www\.\S*/gi, '[link removed]')
    .replace(/@/g, '(at)')
    .replace(/#/g, 'no. ')
    .replace(/&/g, 'and')
    .replace(/[<>]/g, '')
    .replace(/`/g, "'");
}

/** A GitHub login as plain text (no `@`, so nobody is notified), or `unknown`. */
function login(actor: string | null): string {
  return actor !== null && /^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(actor) ? actor : 'unknown';
}

/** GitHub's author association (OWNER, MEMBER, NONE, ...), or `unknown` (label and close events). */
function association(a: string | null): string {
  return a !== null && /^[A-Z_]{1,30}$/.test(a) ? a : 'unknown';
}

/** The pull request's title: code-written, no model text. */
export function prTitle(lessons: number, w: Window): string {
  return `self-improvement: ${String(lessons)} lesson(s) from proposals ${w.since.slice(0, 10)} to ${w.until.slice(0, 10)}`;
}

/**
 * The pull request's body: every lesson with its cited ids and who wrote the outcome (any author
 * may be cited; operator decision 2026-12-10, so the reviewer sees whose word became a lesson),
 * then the files. Plain text only (no links, mentions or cross-references), as the broker's comment
 * rules require; ids identify the proposal (broker audit or approval, or backlog-review verdict)
 * and the GitHub event or comment. `injection`: one code-written warning line on top.
 */
export function prBody(
  lessons: readonly Lesson[],
  files: readonly DraftFile[],
  w: Window,
  runId: string,
  injection = false,
): string {
  const ls = lessons
    .map(
      (l, i) =>
        `${String(i + 1)}. ${l.proposal.agentId} proposal \`${l.proposal.id}\` (${l.proposal.actionType}) on ` +
        `${plainThread(l.thread)}; outcome ${l.event.kind} \`${l.event.id}\` by ${login(l.event.actor)} ` +
        `(${association(l.event.association)})\n   > ${inert(l.mismatch)}`,
    )
    .join('\n');
  const fs = files.map((f) => `- \`${f.path}\``).join('\n');
  return [
    ...(injection ? [INJECTION_WARNING, ''] : []),
    `Draft by the Custodes agent \`self-improvement\` (ADR 0029), run \`${runId}\`, from proposals made between ${w.since} and ${w.until}.`,
    '',
    'Review the diff on GitHub before marking this ready (ready runs the evals with eval secrets), and do not check this branch out locally before merge. Close the pull request and delete the branch to undo.',
    '',
    `## Lessons (${String(lessons.length)})`,
    '',
    ls,
    '',
    '## Files',
    '',
    fs,
  ].join('\n');
}
