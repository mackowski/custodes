import { z } from 'zod';
import { AgentId } from './agent.js';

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

/** At most this many agent pull requests open at once; the broker refuses a third. */
export const SELF_IMPROVEMENT_MAX_OPEN_PRS = 2;

export const DRAFT_MAX_FILES = 12;
export const DRAFT_MAX_FILE_BYTES = 100_000;
export const DRAFT_MAX_TOTAL_BYTES = 300_000;

/** The data-only eval case file the agent may append to, one per suite. */
const CASES_LESSONS = /^evals\/agents\/[a-z0-9-]+\/cases-lessons\.yaml$/;
/** New fixtures for those cases; existing fixture files are out of reach. */
const LESSON_FIXTURE = /^evals\/fixtures\/[a-z0-9-]+\/lessons\/[A-Za-z0-9_.-]+\.json$/;

/** Prefixes the agent may write under (ADR 0029). Everything else is refused. */
const ALLOWED_PREFIXES = ['workers/agents/src/', 'docs/agents/'] as const;

/**
 * Refused even inside the allowlist: the agent's own files and the supervisor's (#135), and the
 * agents Worker's wiring (registry, manifests, crons, dispatch, env, entry points), which holds every
 * agent's mode, budget and schedule rather than its rules.
 */
const DENIED_INSIDE = [
  /^workers\/agents\/src\/agents\/self-improvement(\/|\.ts$|-)/,
  /^workers\/agents\/src\/agents\/supervisor(\/|\.ts$|-)/,
  /^workers\/agents\/src\/[^/]+\.ts$/,
  /^docs\/agents\/self-improvement\.md$/,
  /^docs\/agents\/supervisor\.md$/,
  /(^|\/)(package\.json|wrangler\.jsonc|\.npmrc|pnpm-lock\.yaml|promptfooconfig\.yaml)$/,
] as const;

const SAFE_PATH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;

/**
 * Why `path` may not be written by a self-improvement draft, or null when it may. Pure: whether the
 * file already exists is checked separately (`existingFileProblem`).
 */
export function draftPathProblem(path: string): string | null {
  if (path.length === 0 || path.length > 255) return 'path_length';
  if (!SAFE_PATH.test(path)) return 'path_characters';
  if (path.split('/').some((s) => s === '.' || s === '..' || s.startsWith('.')))
    return 'path_dot_segment';
  if (CASES_LESSONS.test(path))
    return path.startsWith('evals/agents/self-improvement') ? 'own_files' : null;
  if (LESSON_FIXTURE.test(path))
    return path.startsWith('evals/fixtures/self-improvement') ? 'own_files' : null;
  if (!ALLOWED_PREFIXES.some((p) => path.startsWith(p))) return 'path_not_allowed';
  if (DENIED_INSIDE.some((re) => re.test(path))) return 'path_denied';
  return null;
}

/**
 * Why writing `next` over `current` (null: the file does not exist on `main`) is refused, or null.
 * Lesson fixtures must be new files; `cases-lessons.yaml` is append-only, so cases already on `main`
 * cannot be edited or deleted by the agent (only the operator retires cases).
 */
export function existingFileProblem(
  path: string,
  current: string | null,
  next: string,
): string | null {
  if (LESSON_FIXTURE.test(path)) return current === null ? null : 'fixture_exists';
  if (CASES_LESSONS.test(path)) {
    if (current === null) return null;
    return next.startsWith(current) && next.length > current.length
      ? null
      : 'cases_not_append_only';
  }
  return null;
}

export function isCasesLessonsPath(path: string): boolean {
  return CASES_LESSONS.test(path);
}

/** The operator's feedback notes per suite (backlog-digest), read as lesson input. */
/** A suite's hand-written cases, read only to count them against the suite limit. */
const SUITE_CASES = /^evals\/agents\/[a-z0-9-]+\/cases\.yaml$/;

const FEEDBACK_NOTES =
  /^evals\/fixtures\/[a-z0-9-]+\/feedback\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.jsonl$/;

/**
 * Whether the broker's `contents` read may serve `path` of `SELF_IMPROVEMENT_REPO` (#133): what a
 * draft may write (the current prompts and agent code it would change), every suite's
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
  /** The GitHub timeline event or comment id that showed the outcome. */
  event: z.string().regex(/^\d{1,20}$/),
  /** The issue or pull request, `owner/repo#n`. */
  thread: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d{1,9}$/),
});
export type LessonSource = z.infer<typeof LessonSource>;

export const LessonCase = z.strictObject({
  description: z.string().min(1).max(200),
  source: LessonSource,
  /** The agent input, as a fixture file under `evals/fixtures/<suite>/lessons/`. */
  fixture: z.string().regex(LESSON_FIXTURE),
  expect: z.array(LessonExpectation).min(1).max(10),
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
});
export type HistoryEntry = z.infer<typeof HistoryEntry>;

export const HistoryResponse = z.strictObject({
  entries: z.array(HistoryEntry).max(HISTORY_PAGE),
  nextCursor: z.string().max(80).optional(),
});
export type HistoryResponse = z.infer<typeof HistoryResponse>;
