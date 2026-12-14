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
import type { IssueComment, PublicIssue } from '../triage/github.js';
import { isSafeName } from '../triage/prompt.js';
import { buildProposalMessage } from '../specialists/proposal.js';
import type { Lesson } from './lessons.js';
import { INJECTION_WARNING } from './mail.js';
import type { Window } from './proposals.js';
import {
  countTopLevelItems,
  fixtureVarsProblem,
  formatLessonCase,
  suiteCaseLimit,
  templateProblem,
} from '../../../../../evals/lib/cases-lessons.js';
import { PROMPT_FILES, promptFromTemplate } from '../../../../../evals/lib/prompt-template.js';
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
  | 'case_without_input'
  | 'prompt_template'
  | `path:${string}`;

export type DraftResult =
  { ok: true; files: DraftFile[]; cases: number } | { ok: false; code: DraftRefusal };

/** Prompt text files (ADR 0029): a rewrite must still build into a prompt the evals accept. */
const PROMPT_TEXT_FILES: ReadonlySet<string> = new Set(Object.values(PROMPT_FILES));

/**
 * Template syntax in real thread text (promptfoo renders string vars, ADR 0029) is broken up, not
 * refused: anyone can write `{{` in a comment, and that must not cost every lesson of a run.
 */
export function neutralizeTemplates(s: string): string {
  return s.replace(/\{(?=[{%#])/g, '{ ');
}

/** Label names in a proposal's action JSON (`labels: [...]`, bundles included). */
function actionLabels(detail: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === 'object' && v !== null)
      for (const [k, x] of Object.entries(v))
        if (k === 'labels' && Array.isArray(x))
          out.push(...x.filter((l): l is string => typeof l === 'string'));
        else walk(x);
  };
  try {
    walk(JSON.parse(detail));
  } catch {
    // No labels from a broken record.
  }
  return out;
}

/**
 * proposal-review's input for a lesson, rebuilt by code from the thread as it was when the
 * proposal was made: the opening post, the comments before it, the labels set before it, with the
 * agent's own message builder (2026-12-14: #217's cases were written by the model, one of them
 * with a comment the thread never had). Approximate: no cheat sheet text, referenced issues or
 * linked pull requests (self-improvement does not read them), no assignees, labels known only from
 * the thread, and the opening post as it is now.
 * Null when the opening post could not be read.
 */
export function proposalReviewInput(l: Lesson): string | null {
  const issue = l.context.issue;
  if (issue === null) return null;
  const [repo] = l.thread.split('#');
  // GitHub's times have whole seconds and the broker stamps a proposal before it runs: an event
  // in the proposal's own second (e.g. the label it added) is not "before" it.
  const before = Math.floor(Date.parse(l.proposal.at) / 1000) * 1000;
  const all = [...l.context.before, ...l.context.events];
  const earlier = all
    .filter((e) => e.at !== null && Date.parse(e.at) < before)
    .sort((a, b) => Date.parse(a.at ?? '') - Date.parse(b.at ?? ''));
  const comments: IssueComment[] = earlier
    .filter((e) => e.kind === 'comment' && e.at !== null)
    .map((e) => ({
      user: e.actor === null ? null : { login: e.actor },
      body: e.body ?? '',
      created_at: e.at ?? '',
      ...(e.association !== null ? { author_association: e.association } : {}),
    }));
  // The agent sees every repository label; the nearest we have is every label the thread ever
  // carried plus the proposal's own, so a "should have proposed X" case can pass.
  const known = new Set<string>(actionLabels(l.proposal.detail));
  for (const e of all) if (e.label !== null) known.add(e.label);
  const current = new Set<string>();
  for (const e of earlier) {
    if (e.label === null) continue;
    if (e.kind === 'labeled') current.add(e.label);
    if (e.kind === 'unlabeled') current.delete(e.label);
  }
  const publicIssue: PublicIssue = {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    html_url: `https://github.com/${repo ?? ''}/issues/${String(issue.number)}`,
    state: 'open',
    user: issue.author === null ? null : { login: issue.author },
    labels: [...current].filter(isSafeName),
    created_at: issue.createdAt,
    updated_at: issue.createdAt,
    comments: comments.length,
    assignees: [],
  };
  const message = buildProposalMessage(
    repo ?? '',
    publicIssue,
    comments,
    [...known].filter(isSafeName).sort(),
    new Map(),
    { assignees: [], linkedPrs: [], coversEnd: true, referenced: [], asked: null },
  );
  return neutralizeTemplates(message);
}

/** Suites whose case input code can rebuild; a lesson of any other suite gets no case. */
export const CASE_INPUTS: Readonly<Record<string, (l: Lesson) => Record<string, string> | null>> = {
  'proposal-review': (l) => {
    const user = proposalReviewInput(l);
    return user === null ? null : { user };
  },
};

/** Marks a case whose input code rebuilt from the thread (CASE_INPUTS). */
const APPROXIMATE = ' [input rebuilt from the thread]';

/** A fresh `cases-lessons.yaml` starts with this comment; the cases follow it. */
export const CASES_LESSONS_HEADER =
  '# Lesson cases added by self-improvement (ADR 0029). Data only: one fixed assertion in this\n' +
  "# suite's promptfooconfig.yaml interprets `expect`. Only the operator retires cases.\n";

const bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * Turns the model's draft into the files of one `pr.draft.create`, or refuses it. The same checks
 * the broker makes (`draftPathProblem`, `existingFileProblem` with its `agent.md` frontmatter rule,
 * the size caps) run here first, so a
 * refused draft costs no broker call; on top of them:
 * - a change may only rewrite a file the model was given, and must cite surviving lessons;
 * - each case cites a surviving lesson, and code, not the model, writes its source, suite, paths and
 *   input (CASE_INPUTS, from the real thread): a suite without an input builder gets no case;
 * - a prompt or rule change of a suite with an input builder comes with a new case of that suite
 *   (backlog-review's rule files may change without one: its suite runs on ready all the same);
 * - a prompt text file still builds into a prompt the evals accept (placeholder, no templates);
 */
export function buildDraft(
  answer: DraftAnswer,
  lessons: readonly Lesson[],
  given: readonly GivenFile[],
  casesLessons: ReadonlyMap<string, string | null>,
  runId: string,
  /** Cases in each suite's cases.yaml; a suite missing here could not be read and gets no case. */
  suiteCases: ReadonlyMap<string, number>,
  /** How each suite's case input is built; the evals pass the inputs their draft message shows. */
  caseInputs: typeof CASE_INPUTS = CASE_INPUTS,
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
    const inputOf = Object.hasOwn(caseInputs, suite) ? caseInputs[suite] : undefined;
    const vars = inputOf?.(lesson) ?? null;
    if (vars === null) return { ok: false, code: 'case_without_input' };
    const fixture = `evals/fixtures/${suite}/lessons/${runId.slice(0, 8)}-${String(i + 1)}.json`;
    const parsed = LessonCase.safeParse({
      description: `${c.description.slice(0, 200 - APPROXIMATE.length)}${APPROXIMATE}`,
      source: { proposal: lesson.proposal.id, event: lesson.event.id, thread: lesson.thread },
      fixture,
      expect: c.expect,
    });
    const fixtureJson = `${JSON.stringify(vars, null, 2)}\n`;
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
    // The broker and agent-pr-guard run the same rule: an agent.md keeps its frontmatter.
    const fileProblem = existingFileProblem(ch.path, g.content, ch.content);
    if (fileProblem !== null)
      return {
        ok: false,
        code: fileProblem === 'frontmatter_changed' ? fileProblem : `path:${fileProblem}`,
      };
    if (!ch.lessons.every((id) => lessonOf.has(id))) return { ok: false, code: 'uncited_change' };
    if (
      ch.path.startsWith('workers/agents/src/') &&
      Object.hasOwn(caseInputs, g.suite) &&
      !suitesWithCases.has(g.suite)
    )
      return { ok: false, code: 'prompt_change_without_case' };
    if (PROMPT_TEXT_FILES.has(ch.path)) {
      try {
        promptFromTemplate(ch.content);
      } catch {
        return { ok: false, code: 'prompt_template' };
      }
    }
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
  const inputs = lessons
    .map((l) => {
      const inputOf = Object.hasOwn(CASE_INPUTS, l.proposal.suite)
        ? CASE_INPUTS[l.proposal.suite]
        : undefined;
      const vars = inputOf?.(l) ?? null;
      const head = `### Case input for proposal ${l.proposal.id} (suite ${l.proposal.suite})`;
      if (vars === null) return `${head}\nNo case: code cannot rebuild this suite's input.`;
      return `${head}\n${untrusted(`case-input:${l.proposal.id}`, clip(JSON.stringify(vars, null, 2), 12_000))}`;
    })
    .join('\n\n');
  return `Lessons:\n${ls}\n\nCase inputs (built by code from each thread as it was before the proposal):\n${inputs}\n\nFiles you may change:\n${fs}\n\nExisting lesson cases:\n${cs || '(none)'}`;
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
