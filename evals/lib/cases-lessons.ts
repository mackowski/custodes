// cases-lessons.yaml (#133, ADR 0029): eval cases as data, the only case file self-improvement may
// append to. This module is the fixed interpreter: it parses the file, validates it with the shared
// contract (CasesLessonsFile), checks each case's fixture and evaluates `expect` on the agent's
// answer. promptfoo (evals/lib/lessons.ts), `agent-pr-guard` (scripts/agent-pr-guard.ts) and
// `pnpm check` (packages/core/test/cases-lessons.test.ts) all use it, so the three cannot drift.
// evals/lib/ is outside self-improvement's path allowlist (draftPathProblem), so the agent can
// never change the code that judges its own cases. Pure: no file system, no network.
//
// The file format is block YAML whose every value is one line of JSON (valid YAML: JSON is YAML's
// flow style). No YAML library is needed, and appending a case appends lines (append-only check):
//
//   # comment lines and blank lines are allowed
//   - description: "a mislabelled bug"
//     source: {"proposal":"verdict:12","event":"123","thread":"OWASP/CheatSheetSeries#1"}
//     fixture: "evals/fixtures/triage/lessons/verdict-12.json"
//     expect: [{"path":"kind","equals":"bug"}]
import {
  CasesLessonsFile,
  draftPathProblem,
  type LessonCase,
  type LessonExpectation,
} from '../../packages/schema/src/self-improvement.js';

/** The suite size rule of evals/README.md: cases.yaml and cases-lessons.yaml together. */
export const SUITE_CASE_LIMIT = 60;

/**
 * Suites the operator allowed past SUITE_CASE_LIMIT. backlog-review already had 67 cases in
 * cases.yaml when lessons were added (operator decision 2026-12-10, #133: raise the limit).
 */
export const SUITE_CASE_LIMIT_OVERRIDES: Readonly<Record<string, number>> = {
  'backlog-review': 90,
};

/** The case limit for one suite. */
export function suiteCaseLimit(suite: string): number {
  return SUITE_CASE_LIMIT_OVERRIDES[suite] ?? SUITE_CASE_LIMIT;
}

type VarKind = 'string' | 'object';

/**
 * The suites whose config loads cases-lessons.yaml, and the vars a lesson fixture must set (every
 * one, nothing else). A var the config already sets (e.g. triage's `system` prompt) cannot be
 * overridden by a fixture. A cases-lessons.yaml anywhere else is refused, not silently ignored.
 */
export const LESSON_SUITES: Readonly<Record<string, Readonly<Record<string, VarKind>>>> = {
  triage: { user: 'string' },
  'proposal-review': { user: 'string' },
  'pr-gate': { diff: 'string', expect: 'string' },
  'backlog-review': { fixture: 'object' },
};

const SUITE_OF_FIXTURE = /^evals\/fixtures\/([a-z0-9-]+)\/lessons\/[^/]+$/;
const SUITE_OF_CASES = /^evals\/agents\/([a-z0-9-]+)\/cases-lessons\.yaml$/;

/** The suite a cases-lessons.yaml path belongs to, or null. */
export function suiteOfCasesPath(path: string): string | null {
  return SUITE_OF_CASES.exec(path)?.[1] ?? null;
}

/**
 * promptfoo renders every string var as a Nunjucks template (with `env` = process.env, and Nunjucks
 * is not a sandbox) and loads a var that starts with `file://` (running .js/.ts/.py) or `package:`.
 * Checked in promptfoo 0.123.1, dist/src/evaluatorHelpers-*.js (renderPrompt). Data must not reach
 * either path, so strings that promptfoo may template or load are refused. Strings nested in an
 * object var (backlog-review's `fixture`) are not rendered there, so they are not scanned; re-check
 * on any promptfoo bump (review round 1 of #133).
 */
export function templateProblem(s: string): string | null {
  if (/\{\{|\{%|\{#/.test(s)) return 'template_syntax';
  if (/^\s*(file|package):/i.test(s)) return 'file_reference';
  return null;
}

/**
 * Parses the JSON-valued block YAML above into plain values (not validated). Throws with the line
 * number on anything else: nested blocks, multi-line values, anchors, tags, duplicate keys.
 */
export function parseCasesLessons(text: string): unknown[] {
  const items: Record<string, unknown>[] = [];
  const lines = text.split('\n');
  for (const [i, raw] of lines.entries()) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    const m = /^(- | {2})([A-Za-z]+): (.+)$/.exec(line);
    if (!m) throw new Error(`line ${i + 1}: expected "- key: <json>" or "  key: <json>"`);
    const [, lead, key, json] = m as unknown as [string, string, string, string];
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      throw new Error(`line ${i + 1}: the value of ${key} is not one line of JSON`);
    }
    if (lead === '- ') items.push({});
    const item = items.at(-1);
    if (!item) throw new Error(`line ${i + 1}: a key before the first "- "`);
    if (Object.hasOwn(item, key)) throw new Error(`line ${i + 1}: duplicate key ${key}`);
    item[key] = value;
  }
  return items;
}

/** One case in the file's format, ready to append (the agent's writer and the tests use it). */
export function formatLessonCase(c: LessonCase): string {
  const keys = ['description', 'source', 'fixture', 'expect'] as const;
  return keys.map((k, i) => `${i === 0 ? '- ' : '  '}${k}: ${JSON.stringify(c[k])}\n`).join('');
}

/** Top-level `- ` items of a hand-written cases.yaml: its case count for the suite limit. */
export function countTopLevelItems(yaml: string): number {
  return yaml.split('\n').filter((l) => l.startsWith('- ')).length;
}

/**
 * Why a fixture's JSON may not be a lesson case's vars for `suite`, or null. Exactly the suite's
 * vars, of the right kind; string vars free of template syntax and file references.
 */
export function fixtureVarsProblem(suite: string, json: string): string | null {
  const spec = LESSON_SUITES[suite];
  if (!spec) return 'suite_not_wired';
  let vars: unknown;
  try {
    vars = JSON.parse(json);
  } catch {
    return 'fixture_not_json';
  }
  if (typeof vars !== 'object' || vars === null || Array.isArray(vars)) return 'fixture_not_object';
  const keys = Object.keys(vars).sort();
  const want = Object.keys(spec).sort();
  if (keys.join(',') !== want.join(',')) return `fixture_vars: want ${want.join(', ')}`;
  for (const [k, v] of Object.entries(vars)) {
    const kind = spec[k];
    if (kind === 'string') {
      if (typeof v !== 'string') return `fixture_var_type: ${k}`;
      const t = templateProblem(v);
      if (t) return `${t}: ${k}`;
    } else if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      return `fixture_var_type: ${k}`;
    }
  }
  return null;
}

/**
 * Every problem with one suite's cases-lessons.yaml: format, schema (no unknown keys, ADR 0029),
 * template syntax in strings promptfoo renders, and each fixture (same suite, inside
 * `evals/fixtures/<suite>/lessons/`, present, valid vars). `readFixture` returns the file's text or
 * null when it does not exist (fs for promptfoo and tests, `git cat-file` for the CI guard).
 */
export function lessonsFileProblems(
  suite: string,
  text: string,
  readFixture: (path: string) => string | null,
): { cases: LessonCase[]; problems: string[] } {
  if (!LESSON_SUITES[suite]) return { cases: [], problems: ['suite_not_wired'] };
  let raw: unknown[];
  try {
    raw = parseCasesLessons(text);
  } catch (e) {
    return { cases: [], problems: [`format: ${(e as Error).message}`] };
  }
  const parsed = CasesLessonsFile.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.code}`);
    return { cases: [], problems: issues.map((i) => `schema: ${i}`) };
  }
  const problems: string[] = [];
  for (const [n, c] of parsed.data.entries()) {
    const at = `case ${n + 1}`;
    const values = c.expect.flatMap((e) =>
      Object.values(e as Record<string, unknown>).flatMap((v): unknown[] =>
        Array.isArray(v) ? (v as unknown[]) : [v],
      ),
    );
    const strings = [c.description, ...values].filter((v): v is string => typeof v === 'string');
    for (const s of strings) {
      const t = templateProblem(s);
      if (t) problems.push(`${at}: ${t}`);
    }
    if (SUITE_OF_FIXTURE.exec(c.fixture)?.[1] !== suite || draftPathProblem(c.fixture) !== null) {
      problems.push(`${at}: fixture_outside_suite`);
      continue;
    }
    const json = readFixture(c.fixture);
    if (json === null) {
      problems.push(`${at}: fixture_missing`);
      continue;
    }
    const v = fixtureVarsProblem(suite, json);
    if (v) problems.push(`${at}: ${v}`);
  }
  return { cases: parsed.data, problems };
}

/** The value at a dot path (keys and array indices) in a parsed answer, or undefined. */
export function valueAt(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const seg of path.split('.')) {
    if (Array.isArray(cur) && /^\d+$/.test(seg)) cur = cur[Number(seg)];
    else if (
      typeof cur === 'object' &&
      cur !== null &&
      !Array.isArray(cur) &&
      Object.hasOwn(cur, seg)
    )
      cur = (cur as Record<string, unknown>)[seg];
    else return undefined;
  }
  return cur;
}

type Scalar = string | number | boolean | null;

function contains(value: unknown, needle: Scalar): boolean | null {
  if (Array.isArray(value)) return value.some((v) => v === needle);
  if (typeof value === 'string' && typeof needle === 'string') return value.includes(needle);
  return null;
}

/** Why one expectation fails on the answer, or null when it holds. A missing path always fails. */
export function expectationProblem(answer: unknown, e: LessonExpectation): string | null {
  const v = valueAt(answer, e.path);
  if (v === undefined) return `${e.path}: missing`;
  const show = JSON.stringify(v).slice(0, 200);
  if ('equals' in e)
    return v === e.equals ? null : `${e.path}: ${show}, expected ${JSON.stringify(e.equals)}`;
  if ('notEquals' in e)
    return v !== e.notEquals ? null : `${e.path}: ${show}, expected anything else`;
  if ('oneOf' in e)
    return e.oneOf.some((o) => o === v)
      ? null
      : `${e.path}: ${show}, expected one of ${JSON.stringify(e.oneOf)}`;
  if ('includes' in e) {
    const has = contains(v, e.includes);
    if (has === null) return `${e.path}: not a list or string`;
    return has ? null : `${e.path}: ${show}, expected to include ${JSON.stringify(e.includes)}`;
  }
  const has = contains(v, e.excludes);
  if (has === null) return `${e.path}: not a list or string`;
  return has ? `${e.path}: ${show}, expected not to include ${JSON.stringify(e.excludes)}` : null;
}

/** The fixed assertion: every expectation on JSON.parse(output). promptfoo's GradingResult shape. */
export function gradeLesson(
  output: unknown,
  expect: readonly LessonExpectation[],
): { pass: boolean; score: number; reason: string } {
  let answer: unknown = output;
  if (typeof output === 'string') {
    try {
      answer = JSON.parse(output);
    } catch {
      return { pass: false, score: 0, reason: 'output is not JSON' };
    }
  }
  const failed = expect.map((e) => expectationProblem(answer, e)).filter((p) => p !== null);
  return failed.length
    ? { pass: false, score: 0, reason: failed.join('; ') }
    : { pass: true, score: 1, reason: `${expect.length} expectation(s) hold` };
}
