import { z } from 'zod';
import { AgentId } from './agent.js';
import { WrongVerdictRecord } from './backlog-state.js';

/**
 * self-improvement (#133, ADR 0029): the shared rules for its draft pull requests. The broker
 * (`pr.draft.create`) and CI (`agent-pr-guard`) both use these, so the two layers cannot drift.
 */

/** The only agent `pr.draft.create` may run for (ADR 0029); pinned in code in `actionDenial`. */
export const SELF_IMPROVEMENT_AGENT = 'self-improvement';

/** The only repository `pr.draft.create` may write to (ADR 0029; the exception lapses elsewhere). */
export const SELF_IMPROVEMENT_REPO = 'mackowski/custodes';

/** Every branch the broker creates for the agent starts with this; CI guards by it. */
export const SELF_IMPROVEMENT_BRANCH_PREFIX = 'custodes/self-improvement/';

/**
 * At most this many agent pull requests open at once: the agent checks before any model call and
 * the broker refuses a second (review round 1 of #133).
 */
export const SELF_IMPROVEMENT_MAX_OPEN_PRS = 1;

export const DRAFT_MAX_FILES = 12;
export const DRAFT_MAX_FILE_BYTES = 100_000;
export const DRAFT_MAX_TOTAL_BYTES = 300_000;

const A = 'workers/agents/src/agents/';

/**
 * The eval suites self-improvement writes lessons to, and the only prompt and rule files it may
 * rewrite for each (#133, ADR 0029; operator decision 2026-12-10: an explicit list, not a prefix).
 * The broker (`draftPathProblem`), CI (`agent-pr-guard`) and the agent all read this one list.
 * evals/lib/cases-lessons.ts `LESSON_SUITES` must name the same suites (tested).
 */
export const SUITE_FILES: Readonly<Record<string, readonly string[]>> = {
  // Its system prompt as a text file: the agent writes no TypeScript (ADR 0029, 2026-12-14
  // addendum). triage and pr-gate are not lesson suites: triage has no action of its own (its
  // proposals are carried out by triage-apply from proposal-review's answer), and pr-gate's prompt
  // is still code (shortcut: move it to a text file before adding it back).
  'proposal-review': [`${A}specialists/proposal-system.md`, 'docs/agents/proposal-review.md'],
  'backlog-review': [
    // Its frontmatter (tools, model, tier) may not change (`existingFileProblem`).
    `${A}backlog-review/item-review/agent.md`,
    `${A}backlog-review/context/backlog-rules.md`,
    `${A}backlog-review/context/operator-preferences.md`,
    'docs/agents/backlog-review.md',
  ],
};

/** The lesson suites, in `SUITE_FILES` order. */
export const LESSON_SUITE_NAMES: readonly string[] = Object.keys(SUITE_FILES);

const ALLOWED_FILES: ReadonlySet<string> = new Set(Object.values(SUITE_FILES).flat());

/** The data-only eval case file of a suite (any name: the guard checks every one it finds). */
const CASES_LESSONS = /^evals\/agents\/([a-z0-9-]+)\/cases-lessons\.yaml$/;
/** New fixtures for those cases; existing fixture files are out of reach. */
const LESSON_FIXTURE = /^evals\/fixtures\/([a-z0-9-]+)\/lessons\/[A-Za-z0-9_.-]+\.json$/;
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

const SAFE_PATH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;

/**
 * Why `path` may not be written by a self-improvement draft, or null when it may. Only: the files
 * of `SUITE_FILES` (an explicit list, no prefix: its agent pages included), a lesson suite's
 * `cases-lessons.yaml` and a new fixture under `evals/fixtures/<lesson suite>/lessons/`. Pure: whether the file already exists is checked separately
 * (`existingFileProblem`).
 */
export function draftPathProblem(path: string): string | null {
  if (path.length === 0 || path.length > 255) return 'path_length';
  if (!SAFE_PATH.test(path)) return 'path_characters';
  if (path.split('/').some((s) => s === '.' || s === '..' || s.startsWith('.')))
    return 'path_dot_segment';
  if (ALLOWED_FILES.has(path)) return null;
  const suite = CASES_LESSONS.exec(path)?.[1] ?? LESSON_FIXTURE.exec(path)?.[1];
  if (suite !== undefined) return LESSON_SUITE_NAMES.includes(suite) ? null : 'path_not_allowed';
  return 'path_not_allowed';
}

/**
 * Why writing `next` over `current` (null: the file does not exist on `main`) is refused, or null.
 * Lesson fixtures must be new files; `cases-lessons.yaml` is append-only, so cases already on `main`
 * cannot be edited or deleted by the agent (only the operator retires or quarantines cases, and no
 * appended line may set `quarantined`); an `agent.md` keeps its
 * frontmatter byte for byte (its tools, model and tier are not lessons; a new one has none to keep).
 */
export function existingFileProblem(
  path: string,
  current: string | null,
  next: string,
): string | null {
  if (LESSON_FIXTURE.test(path)) return current === null ? null : 'fixture_exists';
  if (AGENT_MD.test(path) && current !== null && frontmatterOf(next) !== frontmatterOf(current))
    return 'frontmatter_changed';
  if (CASES_LESSONS.test(path)) {
    if (current !== null && !(next.startsWith(current) && next.length > current.length))
      return 'cases_not_append_only';
    // From the start of the line the append begins on: an append that completes a partial last
    // line, or adds a `  quarantined:` line to the last case already on `main`, is caught too.
    const from = current === null ? 0 : next.lastIndexOf('\n', current.length - 1) + 1;
    return QUARANTINE_KEY.test(next.slice(from)) ? 'quarantine_by_agent' : null;
  }
  return null;
}

/**
 * A `quarantined` or `quarantinedBecause` key line in the cases-lessons.yaml format (AISVS 8.3.3).
 * Only the operator quarantines a lesson; a draft that adds one is refused (`existingFileProblem`).
 */
const QUARANTINE_KEY = /^(- | {2})quarantined[A-Za-z]*:/m;

export function isCasesLessonsPath(path: string): boolean {
  return CASES_LESSONS.test(path);
}

/** A suite's hand-written cases, read only to count them against the suite limit. */
const SUITE_CASES = /^evals\/agents\/[a-z0-9-]+\/cases\.yaml$/;

/** The operator's feedback notes per suite (historical: written by the retired /backlog-digest), read as lesson input. */
const FEEDBACK_NOTES =
  /^evals\/fixtures\/[a-z0-9-]+\/feedback\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.jsonl$/;

/**
 * Whether the broker's `contents` read may serve `path` of `SELF_IMPROVEMENT_REPO` (#133): what a
 * draft may write (the current prompts and rules it would change), every suite's
 * `cases-lessons.yaml` (to skip lessons already cited), every suite's `cases.yaml` (read only, to
 * count it against the suite limit; operator decision 2026-12-10) and the operator's feedback notes. Nothing
 * else: not the broker, the policy, CI, or the agent's own files beyond its lessons.
 */
export function contentsPathAllowed(path: string): boolean {
  return (
    draftPathProblem(path) === null ||
    CASES_LESSONS.test(path) ||
    SUITE_CASES.test(path) ||
    FEEDBACK_NOTES.test(path)
  );
}

/** Bytes a `contents` read serves at most; a larger file is refused, not cut. */
export const CONTENTS_MAX_BYTES = 200_000;

/** One file of a draft: the full new content (UTF-8). */
export const DraftFile = z.strictObject({
  path: z.string().min(1).max(255),
  content: z.string().max(DRAFT_MAX_FILE_BYTES),
});
export type DraftFile = z.infer<typeof DraftFile>;

// ---------------------------------------------------------------------------------------------
// cases-lessons.yaml: eval cases as data (ADR 0029). One fixed assertion in each suite's
// promptfooconfig.yaml interprets `expect`; no code, no other assertion types, no unknown keys.
// ---------------------------------------------------------------------------------------------

/** A JSON path into the agent's parsed answer: dot-separated keys and array indices. */
const AnswerPath = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*(\.([A-Za-z_][A-Za-z0-9_]*|\d+))*$/)
  .max(120);
const Scalar = z.union([z.string().max(500), z.number(), z.boolean(), z.null()]);

/** One declarative check on the parsed answer. Exactly one operator per entry. */
export const LessonExpectation = z.union([
  z.strictObject({ path: AnswerPath, equals: Scalar }),
  z.strictObject({ path: AnswerPath, notEquals: Scalar }),
  z.strictObject({ path: AnswerPath, includes: Scalar }),
  z.strictObject({ path: AnswerPath, excludes: Scalar }),
  z.strictObject({ path: AnswerPath, oneOf: z.array(Scalar).min(1).max(20) }),
]);
export type LessonExpectation = z.infer<typeof LessonExpectation>;

/** Where the lesson came from: both ids are checked in the agent's code against its input. */
export const LessonSource = z.strictObject({
  /** An audit record id, approval id or `verdict:<n>` of a backlog-review verdict. */
  proposal: z.string().regex(/^([0-9a-f-]{36}|verdict:\d{1,12})$/),
  /**
   * The GitHub timeline event or comment id that showed the outcome, or, for a "Wrong verdict"
   * rejection (ADR 0029 amendment, ADR 0033), the approval id itself.
   */
  event: z.string().regex(/^(\d{1,20}|[0-9a-f-]{36})$/),
  /** The issue or pull request, `owner/repo#n`. */
  thread: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d{1,9}$/),
});
export type LessonSource = z.infer<typeof LessonSource>;

export const LessonCase = z
  .strictObject({
    description: z.string().min(1).max(200),
    source: LessonSource,
    /** The agent input, as a fixture file under `evals/fixtures/<suite>/lessons/`. */
    fixture: z.string().regex(LESSON_FIXTURE),
    expect: z.array(LessonExpectation).min(1).max(10),
    /**
     * Operator-set only (AISVS 8.3.3): a lesson under suspicion stays in the file, the eval loader
     * skips it, and self-improvement still counts it as cited, so it is never proposed again. A
     * self-improvement draft that adds the key is refused (`existingFileProblem`).
     */
    quarantined: z.literal(true).optional(),
    /** Why the operator quarantined it; required with `quarantined`. */
    quarantinedBecause: z.string().min(1).max(200).optional(),
  })
  .refine((c) => (c.quarantined === true) === (c.quarantinedBecause !== undefined), {
    error: 'quarantined and quarantinedBecause go together',
    path: ['quarantined'],
  });
export type LessonCase = z.infer<typeof LessonCase>;

/** The whole `cases-lessons.yaml`: a list of cases, nothing else. */
export const CasesLessonsFile = z.array(LessonCase).max(60);
export type CasesLessonsFile = z.infer<typeof CasesLessonsFile>;

// ---------------------------------------------------------------------------------------------
// /v1/history: the broker's own records of what agents proposed and did (ADR 0029). Ids, types and
// the action JSON only; no attestation signatures, no request bodies beyond the action.
// ---------------------------------------------------------------------------------------------

export const HistoryRequest = z.strictObject({
  agentId: AgentId,
  /** ISO times; the broker caps the window at 60 days and the page at `HISTORY_PAGE`. */
  since: z.iso.datetime(),
  until: z.iso.datetime(),
  cursor: z.string().max(80).optional(),
});
export type HistoryRequest = z.infer<typeof HistoryRequest>;

export const HISTORY_PAGE = 200;

export const HistoryEntry = z.strictObject({
  kind: z.enum(['audit', 'approval']),
  id: z.uuid(),
  at: z.iso.datetime(),
  agentId: AgentId,
  actionType: z.string().max(40),
  repo: z.string().max(140),
  /** audit: allowed | denied | halted; approval: pending | approved | rejected | expired. */
  status: z.string().max(20),
  /** The BrokerAction as JSON. Bodies in it are model text: untrusted for the reader. */
  action: z.unknown(),
  githubUrl: z.url().optional(),
  /**
   * approval only: the operator rejected it as a wrong verdict (ADR 0033), with the state they say
   * was right and their note (untrusted for the reader, like every history field).
   */
  feedback: WrongVerdictRecord.optional(),
});
export type HistoryEntry = z.infer<typeof HistoryEntry>;

export const HistoryResponse = z.strictObject({
  entries: z.array(HistoryEntry).max(HISTORY_PAGE),
  nextCursor: z.string().max(80).optional(),
});
export type HistoryResponse = z.infer<typeof HistoryResponse>;
