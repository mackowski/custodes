import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  countTopLevelItems,
  expectationProblem,
  fixtureVarsProblem,
  formatLessonCase,
  gradeLesson,
  LESSON_SUITES,
  lessonsFileProblems,
  parseCasesLessons,
  suiteCaseLimit,
  templateProblem,
  valueAt,
} from '../../../evals/lib/cases-lessons.js';
import { checkLesson, lessonTests } from '../../../evals/lib/lessons.js';
import {
  draftPathProblem,
  LESSON_SUITE_NAMES,
  type LessonCase,
  type LessonExpectation,
} from '../../schema/src/self-improvement.js';

const ROOT = new URL('../../../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, ROOT), 'utf8');
const readOrNull = (p: string) => (existsSync(new URL(p, ROOT)) ? read(p) : null);

const lesson = (over: Partial<LessonCase> = {}): LessonCase => ({
  description: 'a mislabelled bug',
  source: { proposal: 'verdict:12', event: '123', thread: 'OWASP/CheatSheetSeries#1' },
  fixture: 'evals/fixtures/proposal-review/lessons/verdict-12.json',
  expect: [{ path: 'kind', equals: 'bug' }],
  ...over,
});
const triageVars = JSON.stringify({ user: 'Issue #1: a bug' });
const fixtures = (files: Record<string, string>) => (p: string) => files[p] ?? null;

// ---------------------------------------------------------------------------------------------
// The repository's own files: the schema check `pnpm check` runs (ADR 0029).
// ---------------------------------------------------------------------------------------------

describe('cases-lessons.yaml in this repository', () => {
  const folders = readdirSync(new URL('evals/agents/', ROOT), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  // A folder without a config is not a suite (yet): promptfoo never loads anything from it.
  const suites = folders.filter((s) =>
    existsSync(new URL(`evals/agents/${s}/promptfooconfig.yaml`, ROOT)),
  );

  it('exists only in suites whose config loads it, and every one passes the interpreter', () => {
    for (const s of folders) {
      const text = readOrNull(`evals/agents/${s}/cases-lessons.yaml`);
      if (text === null) continue;
      expect(Object.keys(LESSON_SUITES), s).toContain(s);
      expect(lessonsFileProblems(s, text, readOrNull).problems, s).toEqual([]);
    }
  });

  it('keeps cases.yaml and cases-lessons.yaml together under the suite limit (evals/README.md)', () => {
    for (const s of Object.keys(LESSON_SUITES)) {
      const lessons = readOrNull(`evals/agents/${s}/cases-lessons.yaml`);
      // A suite with no lessons is not this check's business (backlog-review is already over).
      if (lessons === null) continue;
      const total =
        countTopLevelItems(read(`evals/agents/${s}/cases.yaml`)) +
        parseCasesLessons(lessons).length;
      expect(total, s).toBeLessThan(suiteCaseLimit(s));
    }
  });

  it('wires the fixed loader into exactly the lesson suites, with their own name', () => {
    for (const s of suites) {
      const config = read(`evals/agents/${s}/promptfooconfig.yaml`);
      const wired = config.includes('- path: file://../../lib/lessons.ts:lessonTests');
      expect(wired, s).toBe(s in LESSON_SUITES);
      if (wired) {
        expect(config, s).toContain(`config:\n      suite: ${s}\n`);
        expect(config, s).toContain('  - file://cases.yaml\n');
      }
    }
  });

  it('is code self-improvement can never write: evals/lib is outside its allowlist', () => {
    for (const p of ['evals/lib/cases-lessons.ts', 'evals/lib/lessons.ts', 'evals/lib/x.json'])
      expect(draftPathProblem(p), p).toBe('path_not_allowed');
    expect(draftPathProblem('evals/agents/proposal-review/cases-lessons.yaml')).toBeNull();
    expect(draftPathProblem('evals/fixtures/proposal-review/lessons/a.json')).toBeNull();
  });

  it("names the same lesson suites as the schema's allowlist (SUITE_FILES)", () => {
    expect(Object.keys(LESSON_SUITES).sort()).toEqual([...LESSON_SUITE_NAMES].sort());
  });

  it('counts hand-written cases the way the files are written', () => {
    expect(countTopLevelItems(read('evals/agents/triage/cases.yaml'))).toBeGreaterThan(5);
    expect(countTopLevelItems('- a: 1\n  b: 2\n- a: 3\n  # - not a case\n')).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------
// The format.
// ---------------------------------------------------------------------------------------------

describe('parseCasesLessons', () => {
  it('reads what formatLessonCase writes, and an append is a byte append', () => {
    const a = lesson();
    const b = lesson({ description: 'second', expect: [{ path: 'labels', includes: 'bug' }] });
    const one = `# header\n${formatLessonCase(a)}`;
    const two = `${one}\n${formatLessonCase(b)}`;
    expect(two.startsWith(one)).toBe(true);
    expect(parseCasesLessons(two)).toEqual([a, b]);
    expect(parseCasesLessons('')).toEqual([]);
  });

  it('refuses everything that is not one-line JSON values in a block list', () => {
    for (const bad of [
      'description: "x"', // no list
      '- description: x', // not JSON
      '- description: "x"\n  description: "y"', // duplicate key
      '- description: |\n    multi', // block scalar
      '- description: &a "x"', // anchor
      '- description: !!js/function "x"', // tag
      '-  description: "x"', // indentation
      '- source:\n    proposal: "x"', // nested block
      '- __proto__: {}', // not a plain key
    ])
      expect(() => parseCasesLessons(bad), bad).toThrow();
  });

  it('does not let a key pollute the prototype', () => {
    const [item] = parseCasesLessons('- constructor: {"x":1}\n  toString: "y"');
    expect(Object.getPrototypeOf(item)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });
});

describe('lessonsFileProblems', () => {
  const ok = fixtures({ 'evals/fixtures/proposal-review/lessons/verdict-12.json': triageVars });

  it('accepts a valid file', () => {
    const r = lessonsFileProblems('proposal-review', formatLessonCase(lesson()), ok);
    expect(r.problems).toEqual([]);
    expect(r.cases).toHaveLength(1);
  });

  it('refuses unknown keys, other assertion types and code (schema)', () => {
    const text = formatLessonCase(lesson());
    for (const extra of [
      '  assert: [{"type":"javascript","value":"process.exit()"}]\n',
      '  vars: {"user":"x"}\n',
      '  options: {"transform":"output"}\n',
    ])
      expect(lessonsFileProblems('proposal-review', text + extra, ok).problems[0], extra).toMatch(
        /^schema: /,
      );
    const python = formatLessonCase(lesson()).replace('"equals":"bug"', '"python":"bug"');
    expect(lessonsFileProblems('proposal-review', python, ok).problems[0]).toMatch(/^schema: /);
  });

  it('accepts an operator quarantine with its reason, refuses either key alone (AISVS 8.3.3)', () => {
    const text = formatLessonCase(lesson());
    const both = `${text}  quarantined: true\n  quarantinedBecause: "taught the wrong label"\n`;
    const r = lessonsFileProblems('proposal-review', both, ok);
    expect(r.problems).toEqual([]);
    expect(r.cases[0]).toMatchObject({ quarantined: true });
    for (const extra of [
      '  quarantined: true\n',
      '  quarantinedBecause: "x"\n',
      '  quarantined: false\n  quarantinedBecause: "x"\n',
    ])
      expect(lessonsFileProblems('proposal-review', text + extra, ok).problems[0], extra).toMatch(
        /^schema: /,
      );
  });

  it('refuses a suite whose config does not load lessons', () => {
    expect(lessonsFileProblems('cheatsheet-review-links', '', ok).problems).toEqual([
      'suite_not_wired',
    ]);
    expect(lessonsFileProblems('self-improvement', '', ok).problems).toEqual(['suite_not_wired']);
  });

  it('refuses a fixture from another suite, outside lessons/, hidden or missing', () => {
    for (const fixture of [
      'evals/fixtures/pr-gate/lessons/verdict-12.json',
      'evals/fixtures/proposal-review/lessons/.hidden.json',
    ])
      expect(
        lessonsFileProblems('proposal-review', formatLessonCase(lesson({ fixture })), ok).problems,
      ).toEqual(['case 1: fixture_outside_suite']);
    const missing = lesson({ fixture: 'evals/fixtures/proposal-review/lessons/none.json' });
    expect(lessonsFileProblems('proposal-review', formatLessonCase(missing), ok).problems).toEqual([
      'case 1: fixture_missing',
    ]);
    // The schema itself refuses paths outside evals/fixtures/<suite>/lessons/.
    const outside = formatLessonCase(lesson()).replace(
      'evals/fixtures/proposal-review/lessons/verdict-12.json',
      'evals/providers/anthropic-gateway.mjs',
    );
    expect(lessonsFileProblems('proposal-review', outside, ok).problems[0]).toMatch(
      /^schema: 0\.fixture: /,
    );
  });

  it('refuses template syntax in the description and expected values (promptfoo renders them)', () => {
    const t = lesson({
      description: '{{ env.AI_GATEWAY_TOKEN }}',
      expect: [{ path: 'kind', equals: '{% x %}' }],
    });
    expect(lessonsFileProblems('proposal-review', formatLessonCase(t), ok).problems).toEqual([
      'case 1: template_syntax',
      'case 1: template_syntax',
    ]);
  });
});

describe('fixtureVarsProblem', () => {
  it("takes exactly the suite's vars, of the right kind", () => {
    expect(fixtureVarsProblem('proposal-review', triageVars)).toBeNull();
    expect(
      fixtureVarsProblem('backlog-review', JSON.stringify({ fixture: { number: 1 } })),
    ).toBeNull();
    expect(
      fixtureVarsProblem('proposal-review', JSON.stringify({ user: 'u', system: 'be nice' })),
    ).toMatch(/^fixture_vars/);
    expect(fixtureVarsProblem('proposal-review', JSON.stringify({}))).toMatch(/^fixture_vars/);
    expect(fixtureVarsProblem('proposal-review', JSON.stringify({ user: 1 }))).toBe(
      'fixture_var_type: user',
    );
    expect(fixtureVarsProblem('backlog-review', JSON.stringify({ fixture: 'x' }))).toBe(
      'fixture_var_type: fixture',
    );
    expect(fixtureVarsProblem('proposal-review', '[1]')).toBe('fixture_not_object');
    expect(fixtureVarsProblem('proposal-review', '{')).toBe('fixture_not_json');
  });

  it('refuses what promptfoo would load or run: file:// and package: vars, Nunjucks', () => {
    for (const user of [
      'file://../../providers/anthropic-gateway.mjs',
      ' FILE://x.py',
      'package:fs:readFileSync',
      'see {{ env.AI_GATEWAY_TOKEN }}',
      "{% set x = range.constructor('return process')() %}",
      '{# comment #}',
    ])
      expect(fixtureVarsProblem('proposal-review', JSON.stringify({ user })), user).not.toBeNull();
    // Nested strings of an object var are not rendered by promptfoo: real issue text stays usable.
    expect(
      fixtureVarsProblem('backlog-review', JSON.stringify({ fixture: { body: '{{ x }}' } })),
    ).toBeNull();
    expect(templateProblem('plain { braces } and https://x.example')).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// The fixed assertion.
// ---------------------------------------------------------------------------------------------

describe('the fixed assertion', () => {
  const answer = {
    kind: 'bug',
    labels: ['bug', 'UPDATE_CS'],
    summary: 'XSS example',
    n: 0,
    x: null,
    deep: { list: [{ a: true }] },
  };

  it('walks dot paths through objects and array indices', () => {
    expect(valueAt(answer, 'deep.list.0.a')).toBe(true);
    expect(valueAt(answer, 'labels.1')).toBe('UPDATE_CS');
    expect(valueAt(answer, 'labels.length')).toBeUndefined();
    expect(valueAt(answer, 'kind.length')).toBeUndefined();
    expect(valueAt(answer, 'constructor')).toBeUndefined();
    expect(valueAt(answer, 'deep.list.1')).toBeUndefined();
  });

  it('evaluates every operator', () => {
    const holds = (e: Parameters<typeof expectationProblem>[1]) =>
      expectationProblem(answer, e) === null;
    expect(holds({ path: 'kind', equals: 'bug' })).toBe(true);
    expect(holds({ path: 'kind', equals: 'spam' })).toBe(false);
    expect(holds({ path: 'n', equals: 0 })).toBe(true);
    expect(holds({ path: 'x', equals: null })).toBe(true);
    expect(holds({ path: 'kind', notEquals: 'spam' })).toBe(true);
    expect(holds({ path: 'kind', notEquals: 'bug' })).toBe(false);
    expect(holds({ path: 'labels', includes: 'bug' })).toBe(true);
    expect(holds({ path: 'labels', includes: 'spam' })).toBe(false);
    expect(holds({ path: 'summary', includes: 'XSS' })).toBe(true);
    expect(holds({ path: 'labels', excludes: 'spam' })).toBe(true);
    expect(holds({ path: 'labels', excludes: 'bug' })).toBe(false);
    expect(holds({ path: 'summary', excludes: 'SQL' })).toBe(true);
    expect(holds({ path: 'kind', oneOf: ['bug', 'update'] })).toBe(true);
    expect(holds({ path: 'kind', oneOf: ['spam'] })).toBe(false);
  });

  it('fails a missing path for every operator, so a typo never passes', () => {
    const all: LessonExpectation[] = [
      { path: 'nope', equals: 'x' },
      { path: 'nope', notEquals: 'x' },
      { path: 'nope', excludes: 'x' },
      { path: 'nope', oneOf: ['x'] },
    ];
    for (const e of all) expect(expectationProblem(answer, e), e.path).toBe('nope: missing');
    expect(expectationProblem(answer, { path: 'n', includes: 0 })).toBe('n: not a list or string');
  });

  it('grades the raw output and reports every failure', () => {
    const out = JSON.stringify(answer);
    expect(gradeLesson(out, [{ path: 'kind', equals: 'bug' }]).pass).toBe(true);
    const r = gradeLesson(out, [
      { path: 'kind', equals: 'spam' },
      { path: 'labels', excludes: 'bug' },
    ]);
    expect(r).toMatchObject({ pass: false, score: 0 });
    expect(r.reason.split('; ')).toHaveLength(2);
    expect(gradeLesson('not json', [{ path: 'kind', equals: 'bug' }])).toMatchObject({
      pass: false,
      reason: 'output is not JSON',
    });
    expect(checkLesson(out, {})).toMatchObject({ pass: false, reason: 'no expectations' });
    expect(checkLesson(out, { config: { expect: [{ path: 'kind', equals: 'bug' }] } }).pass).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// The promptfoo loader, on a temporary tree.
// ---------------------------------------------------------------------------------------------

describe('lessonTests', () => {
  let root = '';
  const put = (p: string, body: string) => {
    mkdirSync(join(root, p, '..'), { recursive: true });
    writeFileSync(join(root, p), body);
  };
  const setup = () => {
    root = `${mkdtempSync(join(tmpdir(), 'lessons-'))}/`;
  };
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
  });

  it('emits one test per case: the fixture as vars and the fixed assertion with the case', () => {
    setup();
    put('evals/agents/proposal-review/cases-lessons.yaml', formatLessonCase(lesson()));
    put('evals/fixtures/proposal-review/lessons/verdict-12.json', triageVars);
    const [t, ...rest] = lessonTests({ suite: 'proposal-review' }, root);
    expect(rest).toEqual([]);
    expect(t?.description).toBe('lesson: a mislabelled bug');
    expect(t?.vars).toEqual({ user: 'Issue #1: a bug' });
    expect(t?.metadata).toMatchObject({ lesson: true, proposal: 'verdict:12', event: '123' });
    expect(t?.assert).toHaveLength(1);
    expect(t?.assert[0]?.type).toBe('javascript');
    expect(t?.assert[0]?.value).toMatch(/^file:\/\/\/.+\/evals\/lib\/lessons\.ts:checkLesson$/);
    // promptfoo splits the assertion path at the first colon: none may come before the function.
    expect(t?.assert[0]?.value.slice('file://'.length).split(':')).toHaveLength(2);
    expect(t?.assert[0]?.config.expect).toEqual([{ path: 'kind', equals: 'bug' }]);
  });

  it('skips a quarantined case but still validates it (AISVS 8.3.3)', () => {
    setup();
    const quarantined = `${formatLessonCase(lesson({ description: 'held' }))}  quarantined: true\n  quarantinedBecause: "suspect"\n`;
    put(
      'evals/agents/proposal-review/cases-lessons.yaml',
      quarantined + formatLessonCase(lesson()),
    );
    put('evals/fixtures/proposal-review/lessons/verdict-12.json', triageVars);
    expect(lessonTests({ suite: 'proposal-review' }, root).map((t) => t.description)).toEqual([
      'lesson: a mislabelled bug',
    ]);
    put(
      'evals/agents/proposal-review/cases-lessons.yaml',
      quarantined.replace('verdict-12.json', 'none.json'),
    );
    expect(() => lessonTests({ suite: 'proposal-review' }, root)).toThrow(/fixture_missing/);
  });

  it('returns nothing without a cases-lessons.yaml, and refuses a bad config', () => {
    setup();
    expect(lessonTests({ suite: 'proposal-review' }, root)).toEqual([]);
    expect(() => lessonTests(undefined, root)).toThrow(/config.suite/);
    expect(() => lessonTests({ suite: '../x' }, root)).toThrow(/config.suite/);
  });

  it('fails the whole run on any problem instead of skipping a case', () => {
    setup();
    put('evals/agents/proposal-review/cases-lessons.yaml', formatLessonCase(lesson()));
    expect(() => lessonTests({ suite: 'proposal-review' }, root)).toThrow(/fixture_missing/);
    put(
      'evals/fixtures/proposal-review/lessons/verdict-12.json',
      JSON.stringify({ user: 'file://x.mjs' }),
    );
    expect(() => lessonTests({ suite: 'proposal-review' }, root)).toThrow(/file_reference/);
  });

  it('refuses a fixture that is a symlink', () => {
    setup();
    put('evals/agents/proposal-review/cases-lessons.yaml', formatLessonCase(lesson()));
    put('evals/secret.json', triageVars);
    mkdirSync(join(root, 'evals/fixtures/proposal-review/lessons'), { recursive: true });
    symlinkSync(
      join(root, 'evals/secret.json'),
      join(root, 'evals/fixtures/proposal-review/lessons/verdict-12.json'),
    );
    expect(() => lessonTests({ suite: 'proposal-review' }, root)).toThrow(/not a plain file/);
  });
});
