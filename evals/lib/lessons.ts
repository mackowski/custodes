// promptfoo entry points for cases-lessons.yaml (#133, ADR 0029). A suite's promptfooconfig.yaml
// lists it next to its own cases:
//
//   tests:
//     - file://cases.yaml
//     - path: file://../../lib/lessons.ts:lessonTests
//       config: { suite: triage }
//
// promptfoo 0.123.1 imports a `.ts` tests file through tsx and calls the named export with
// `config` (dist/src/main.js: readTests -> readStandaloneTestsFile -> readJavascriptTestCases), then
// runs each case's assertion `file://<this file>:checkLesson`, passing the assertion's `config` as
// `context.config` (dist/src/evaluator-*.js: runAssertionInternal). The cases are data; the only code
// is this file and cases-lessons.ts, which self-improvement cannot write (evals/lib/ is outside its
// allowlist).
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { LessonExpectation } from '../../packages/schema/src/self-improvement.js';
import { gradeLesson, lessonsFileProblems } from './cases-lessons.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SELF = fileURLToPath(import.meta.url);

/** A file's text, or null when absent. Symlinks are refused (a fixture must be a plain file). */
function readPlain(root: string, path: string): string | null {
  const abs = `${root}${path}`;
  // One descriptor for the check and the read (no check-then-read race); O_NOFOLLOW refuses a
  // symlink at the last component with ELOOP.
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new Error(`not a plain file: ${path}`, { cause: e });
    throw e;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`not a plain file: ${path}`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

interface LessonTest {
  description: string;
  vars: Record<string, unknown>;
  metadata: { lesson: true; proposal: string; event: string; thread: string };
  assert: { type: 'javascript'; value: string; config: { expect: LessonExpectation[] } }[];
}

/**
 * The promptfoo tests of `suite`'s cases-lessons.yaml (none when it does not exist). Any problem
 * fails the whole run: a broken lesson must not be skipped quietly. `root` is for tests.
 */
export function lessonTests(config: { suite?: unknown } | undefined, root = ROOT): LessonTest[] {
  const suite = config?.suite;
  if (typeof suite !== 'string' || !/^[a-z0-9-]+$/.test(suite))
    throw new Error('lessonTests: config.suite missing');
  const text = readPlain(root, `evals/agents/${suite}/cases-lessons.yaml`);
  if (text === null) return [];
  const { cases, problems } = lessonsFileProblems(suite, text, (p) => readPlain(root, p));
  if (problems.length)
    throw new Error(`evals/agents/${suite}/cases-lessons.yaml: ${problems.join('; ')}`);
  // A quarantined case (operator-set, AISVS 8.3.3) is still validated above but not run.
  return cases
    .filter((c) => c.quarantined !== true)
    .map((c) => ({
      description: `lesson: ${c.description}`,
      vars: JSON.parse(readPlain(root, c.fixture) ?? '{}') as Record<string, unknown>,
      metadata: { lesson: true, ...c.source },
      // An absolute path: promptfoo resolves it against the config's folder otherwise.
      assert: [
        { type: 'javascript', value: `file://${SELF}:checkLesson`, config: { expect: c.expect } },
      ],
    }));
}

/** The fixed assertion. `context.config.expect` is the case's expectations, set above. */
export function checkLesson(
  output: unknown,
  context: { config?: { expect?: LessonExpectation[] } },
): { pass: boolean; score: number; reason: string } {
  const expect = context.config?.expect;
  if (!Array.isArray(expect) || expect.length === 0)
    return { pass: false, score: 0, reason: 'no expectations' };
  return gradeLesson(output, expect);
}
