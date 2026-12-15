import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatLessonCase } from '../../../evals/lib/cases-lessons.js';
import {
  agentChangeProblems,
  contradictionProblems,
  guard,
  lessonsProblems,
  parseNameStatus,
  type Change,
  type Tree,
} from '../../../scripts/agent-pr-guard.js';
import {
  DRAFT_MAX_FILE_BYTES,
  SELF_IMPROVEMENT_BRANCH_PREFIX,
  type LessonExpectation,
} from '../../schema/src/self-improvement.js';

const AGENT = `${SELF_IMPROVEMENT_BRANCH_PREFIX}run-1`;
const CASES = 'evals/agents/proposal-review/cases-lessons.yaml';
const FIXTURE = 'evals/fixtures/proposal-review/lessons/verdict-12.json';
const PROMPT = 'workers/agents/src/agents/specialists/proposal-system.md';
const ONE = formatLessonCase({
  description: 'a mislabelled bug',
  source: { proposal: 'verdict:12', event: '123', thread: 'OWASP/CheatSheetSeries#1' },
  fixture: FIXTURE,
  expect: [{ path: 'kind', equals: 'bug' }],
});
const TWO = ONE + ONE.replace('a mislabelled bug', 'another');

/** A fake repository: base and head file maps, modes default to 100644. */
function tree(
  base: Record<string, string>,
  head: Record<string, string | Uint8Array>,
  modes: Record<string, string> = {},
): Tree {
  const buf = (v: string | Uint8Array | undefined) =>
    v === undefined ? null : typeof v === 'string' ? new TextEncoder().encode(v) : v;
  return {
    base: (p) => buf(base[p]),
    head: (p) => buf(head[p]),
    headMode: (p) => modes[p] ?? (p in head ? '100644' : null),
    headEvalFiles: () => Object.keys(head).filter((p) => p.startsWith('evals/agents/')),
  };
}
const add = (path: string): Change => ({ status: 'A', path });
const mod = (path: string): Change => ({ status: 'M', path });
const vars = JSON.stringify({ user: 'Issue #1' });

describe('agent-pr-guard: an agent branch', () => {
  it('accepts a prompt change, a new fixture and an appended case', () => {
    const t = tree(
      { [CASES]: ONE, [PROMPT]: 'a' },
      { [CASES]: TWO, [PROMPT]: 'b\n[[UNTRUSTED_DATA_RULES]]\n', [FIXTURE]: vars },
    );
    expect(guard(AGENT, [mod(CASES), mod(PROMPT), add(FIXTURE)], t)).toEqual([]);
  });

  it('refuses a prompt text file that no longer builds (ADR 0029 amendment 2026-12-14)', () => {
    for (const next of ['no rules\n', 'use {{ env.X }}\n[[UNTRUSTED_DATA_RULES]]\n']) {
      const t = tree({ [PROMPT]: 'a' }, { [PROMPT]: next });
      expect(guard(AGENT, [mod(PROMPT)], t), next).toEqual([
        expect.stringMatching(/prompt does not build/),
      ]);
    }
  });

  it('refuses paths outside the allowlist, whatever else is right', () => {
    for (const path of [
      '.github/workflows/ci.yml',
      'scripts/agent-pr-guard.ts',
      'evals/lib/cases-lessons.ts',
      'evals/providers/anthropic-gateway.mjs',
      'evals/agents/triage/promptfooconfig.yaml',
      'evals/agents/triage/cases.yaml',
      'packages/schema/src/self-improvement.ts',
      'workers/github-broker/policy/policy.json',
      'workers/agents/src/agents/self-improvement/prompt.ts',
      'workers/agents/src/registry.ts',
      'evals/agents/self-improvement/cases-lessons.yaml',
      // Next to the listed prompt files: the agents' other code is out of reach (security M3).
      'workers/agents/src/agents/triage/run.ts',
      'workers/agents/src/agents/backlog-review/run.ts',
      'workers/agents/src/agents/triage/prompt.js',
      'docs/agents/self-improvement.md',
      // Agent pages beyond SUITE_FILES: an explicit list, no prefix (CI security review of #205).
      'docs/agents/cheatsheet-review.md',
      'docs/agents/new-agent.md',
    ]) {
      const problems = agentChangeProblems([add(path)], tree({}, { [path]: 'x' }));
      expect(problems, path).toHaveLength(1);
      expect(problems[0], path).toMatch(/: (path_not_allowed|path_dot_segment)$/);
    }
  });

  it('refuses deletions, renames, copies and type changes', () => {
    const t = tree({ [PROMPT]: 'a' }, { [PROMPT]: 'a' });
    for (const c of [
      { status: 'D', path: PROMPT },
      { status: 'R100', from: 'workers/agents/src/agents/triage/old.ts', path: PROMPT },
      { status: 'C090', from: 'workers/agents/src/agents/triage/old.ts', path: PROMPT },
      { status: 'T', path: PROMPT },
    ])
      expect(agentChangeProblems([c], t)[0], c.status).toMatch(/only add or modify/);
  });

  it('refuses symlinks, submodules and executables', () => {
    for (const mode of ['120000', '160000', '100755'])
      expect(
        agentChangeProblems([add(PROMPT)], tree({}, { [PROMPT]: 'x' }, { [PROMPT]: mode }))[0],
      ).toMatch(/plain files only/);
  });

  it('keeps cases append-only and fixtures new (only the operator retires cases)', () => {
    const edited = tree({ [CASES]: TWO }, { [CASES]: ONE });
    expect(agentChangeProblems([mod(CASES)], edited)).toEqual([
      `"${CASES}": cases_not_append_only`,
    ]);
    const same = tree({ [CASES]: ONE }, { [CASES]: ONE });
    expect(agentChangeProblems([mod(CASES)], same)).toEqual([`"${CASES}": cases_not_append_only`]);
    const fixture = tree({ [FIXTURE]: vars }, { [FIXTURE]: vars.replace('#1', '#2') });
    expect(agentChangeProblems([mod(FIXTURE)], fixture)).toEqual([`"${FIXTURE}": fixture_exists`]);
  });

  it('refuses a draft that sets quarantined, on a new case or on the last case on main (AISVS 8.3.3)', () => {
    const quarantine = '  quarantined: true\n  quarantinedBecause: "x"\n';
    const onLast = tree({ [CASES]: ONE }, { [CASES]: ONE + quarantine, [FIXTURE]: vars });
    expect(agentChangeProblems([mod(CASES)], onLast)).toEqual([`"${CASES}": quarantine_by_agent`]);
    const newCase = tree({ [CASES]: ONE }, { [CASES]: TWO + quarantine, [FIXTURE]: vars });
    expect(agentChangeProblems([mod(CASES)], newCase)).toEqual([`"${CASES}": quarantine_by_agent`]);
    const newFile = tree({}, { [CASES]: ONE + quarantine, [FIXTURE]: vars });
    expect(agentChangeProblems([add(CASES)], newFile)).toEqual([`"${CASES}": quarantine_by_agent`]);
    // An append that completes a partial last line on main (two spaces left there) is caught too.
    const partial = tree({ [CASES]: `${ONE}  ` }, { [CASES]: `${ONE}  quarantined: true\n` });
    expect(agentChangeProblems([mod(CASES)], partial)).toEqual([`"${CASES}": quarantine_by_agent`]);
    // The word in a description is not the key.
    const word = TWO.replace('another', 'quarantined: no');
    expect(agentChangeProblems([mod(CASES)], tree({ [CASES]: ONE }, { [CASES]: word }))).toEqual(
      [],
    );
  });

  it('keeps a case the operator quarantined on main when the agent appends after it', () => {
    const quarantined = `${ONE}  quarantined: true\n  quarantinedBecause: "wrong lesson"\n`;
    const t = tree(
      { [CASES]: quarantined },
      { [CASES]: quarantined + ONE.replace('a mislabelled bug', 'another'), [FIXTURE]: vars },
    );
    expect(guard(AGENT, [mod(CASES)], t)).toEqual([]);
  });

  it("refuses a change to an agent.md's frontmatter; its body may change", () => {
    const md = 'workers/agents/src/agents/backlog-review/item-review/agent.md';
    const base = '---\ntools: [read]\n---\nbody\n';
    const body = tree({ [md]: base }, { [md]: base.replace('body', 'better body') });
    expect(agentChangeProblems([mod(md)], body)).toEqual([]);
    const tools = tree({ [md]: base }, { [md]: base.replace('[read]', '[read, act]') });
    expect(agentChangeProblems([mod(md)], tools)).toEqual([`"${md}": frontmatter_changed`]);
  });

  it('enforces the draft size caps and UTF-8', () => {
    const big = 'x'.repeat(DRAFT_MAX_FILE_BYTES + 1);
    expect(agentChangeProblems([add(PROMPT)], tree({}, { [PROMPT]: big }))).toContain(
      `"${PROMPT}": over ${DRAFT_MAX_FILE_BYTES} bytes`,
    );
    const latin1 = new Uint8Array([0xff, 0xfe, 0x41]);
    expect(agentChangeProblems([add(PROMPT)], tree({}, { [PROMPT]: latin1 }))).toEqual([
      `"${PROMPT}": not UTF-8`,
    ]);
    const many = Array.from(
      { length: 13 },
      (_, i) => `evals/fixtures/proposal-review/lessons/n${i}.json`,
    );
    expect(
      agentChangeProblems(many.map(add), tree({}, Object.fromEntries(many.map((p) => [p, 'x'])))),
    ).toContain('more than 12 files');
    expect(agentChangeProblems([], tree({}, {}))).toEqual(['no changes']);
  });

  it('quotes paths, so a file name cannot become a workflow command', () => {
    const path = 'x\n::error::forged';
    expect(agentChangeProblems([add(path)], tree({}, {}))[0]).toBe(
      `${JSON.stringify(path)}: path_characters`,
    );
  });
});

describe('agent-pr-guard: every pull request', () => {
  it('ignores the path rules on other branches', () => {
    const t = tree({}, { '.github/workflows/ci.yml': 'x' });
    expect(guard('feat/133-self-improvement', [add('.github/workflows/ci.yml')], t)).toEqual([]);
  });

  it('treats the agent prefix in any case as an agent branch (fail closed)', () => {
    const t = tree({}, { '.github/workflows/ci.yml': 'x' });
    for (const ref of ['Custodes/self-improvement/x', 'CUSTODES/SELF-IMPROVEMENT/x'])
      expect(guard(ref, [add('.github/workflows/ci.yml')], t), ref).toEqual([
        '".github/workflows/ci.yml": path_dot_segment',
      ]);
  });

  it('still validates every cases-lessons.yaml and its fixtures in the head tree', () => {
    expect(lessonsProblems(tree({}, { [CASES]: ONE, [FIXTURE]: vars }))).toEqual([]);
    expect(lessonsProblems(tree({}, { [CASES]: ONE }))).toEqual([
      `"${CASES}": case 1: fixture_missing`,
    ]);
    expect(
      lessonsProblems(tree({}, { [CASES]: ONE, [FIXTURE]: vars }, { [FIXTURE]: '120000' })),
    ).toEqual([`"${CASES}": case 1: fixture_missing`]);
    const unknownKey = `${ONE}  assert: [{"type":"javascript","value":"1"}]\n`;
    expect(guard('main-fix', [], tree({}, { [CASES]: unknownKey, [FIXTURE]: vars }))[0]).toMatch(
      /schema: /,
    );
    const elsewhere = 'evals/agents/cheatsheet-review-links/cases-lessons.yaml';
    expect(lessonsProblems(tree({}, { [elsewhere]: '' }))).toEqual([
      `"${elsewhere}": suite_not_wired`,
    ]);
  });
});

describe('agent-pr-guard: contradicting lessons (AISVS 8.2.5)', () => {
  const OTHER_FIXTURE = 'evals/fixtures/proposal-review/lessons/verdict-13.json';
  const kase = (
    description: string,
    expect: LessonExpectation[],
    over: { thread?: string; fixture?: string } = {},
  ) =>
    formatLessonCase({
      description,
      source: {
        proposal: 'verdict:12',
        event: '123',
        thread: over.thread ?? 'OWASP/CheatSheetSeries#1',
      },
      fixture: over.fixture ?? FIXTURE,
      expect,
    });
  const files = (body: string) =>
    tree({}, { [CASES]: body, [FIXTURE]: vars, [OTHER_FIXTURE]: vars });

  it('fails on equals X vs equals Y and on equals X vs notEquals X on one fixture', () => {
    const a = kase('a', [{ path: 'kind', equals: 'bug' }]);
    const b = kase('b', [
      { path: 'kind', equals: 'question' },
      { path: 'labels', includes: 'x' },
    ]);
    expect(lessonsProblems(files(a + b))).toEqual([
      `"${CASES}": case 1 and case 2: contradicting expectations on "kind"`,
    ]);
    const c = kase('c', [{ path: 'kind', notEquals: 'bug' }]);
    expect(lessonsProblems(files(a + c))).toEqual([
      `"${CASES}": case 1 and case 2: contradicting expectations on "kind"`,
    ]);
    // Same thread, another fixture: the item may have changed since, so both can be right.
    const later = kase('l', [{ path: 'kind', notEquals: 'bug' }], { fixture: OTHER_FIXTURE });
    expect(lessonsProblems(files(a + later))).toEqual([]);
    // Same fixture, another thread: still one source.
    const d = kase('d', [{ path: 'kind', equals: 'question' }], { thread: 'a/b#2' });
    expect(lessonsProblems(files(a + d))).toHaveLength(1);
  });

  it('fails on oneOf, includes and excludes pairs no value satisfies', () => {
    const pairs: [LessonExpectation, LessonExpectation][] = [
      [
        { path: 'kind', equals: 'bug' },
        { path: 'kind', oneOf: ['question', 'docs'] },
      ],
      [
        { path: 'kind', notEquals: 'bug' },
        { path: 'kind', oneOf: ['bug'] },
      ],
      [
        { path: 'kind', oneOf: ['bug'] },
        { path: 'kind', oneOf: ['question'] },
      ],
      [
        { path: 'labels', includes: 'x' },
        { path: 'labels', excludes: 'x' },
      ],
      [
        { path: 'labels', excludes: 'x' },
        { path: 'labels', includes: 'x' },
      ],
    ];
    for (const [x, y] of pairs)
      expect(lessonsProblems(files(kase('a', [x]) + kase('b', [y])))).toHaveLength(1);
    const fine =
      kase('c', [{ path: 'labels', includes: 'x' }]) +
      kase('d', [{ path: 'labels', excludes: 'y' }]);
    expect(lessonsProblems(files(fine))).toEqual([]);
  });

  it('passes agreeing cases, other paths, other operators and unrelated sources', () => {
    const a = kase('a', [{ path: 'kind', equals: 'bug' }]);
    const same = kase('b', [{ path: 'kind', equals: 'bug' }]);
    const otherPath = kase('c', [{ path: 'verdict', equals: 'close' }]);
    const notOther = kase('d', [{ path: 'kind', notEquals: 'question' }]);
    const oneOf = kase('e', [{ path: 'kind', oneOf: ['bug', 'question'] }]);
    const elsewhere = kase('f', [{ path: 'kind', equals: 'question' }], {
      thread: 'a/b#2',
      fixture: OTHER_FIXTURE,
    });
    expect(lessonsProblems(files(a + same + otherPath + notOther + oneOf + elsewhere))).toEqual([]);
  });

  it('skips a quarantined case: quarantining one is how the operator resolves a contradiction', () => {
    const a = kase('a', [{ path: 'kind', equals: 'bug' }]);
    const b = `${kase('b', [{ path: 'kind', equals: 'question' }])}  quarantined: true\n  quarantinedBecause: "contradicts case 1"\n`;
    expect(lessonsProblems(files(a + b))).toEqual([]);
    expect(contradictionProblems([])).toEqual([]);
  });
});

describe('parseNameStatus', () => {
  it('reads -z output with renames and odd names', () => {
    const z = ['M', 'a.ts', 'R087', 'old name.ts', 'new\nname.ts', 'A', 'b.json', ''].join('\0');
    expect(parseNameStatus(z)).toEqual([
      { status: 'M', path: 'a.ts' },
      { status: 'R087', from: 'old name.ts', path: 'new\nname.ts' },
      { status: 'A', path: 'b.json' },
    ]);
  });
});

describe('workflow wiring', () => {
  // The architecture-section exemption is safe only while every branch it skips is one
  // agent-pr-guard restricts: both workflows must spell the schema's prefix.
  const wf = (name: string) =>
    readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), 'utf8');

  it("pr-architecture exempts only this repository's branches with the agent prefix", () => {
    // The whole condition: the && between prefix and same-repo is what makes it safe.
    expect(wf('pr-architecture.yml')).toContain(
      `if [[ "$HEAD_REF" == ${SELF_IMPROVEMENT_BRANCH_PREFIX}* && "$HEAD_REPO" == "$GITHUB_REPOSITORY" ]]; then`,
    );
  });

  it('agent-pr-guard restricts the same prefix, any case', () => {
    expect(wf('agent-pr-guard.yml')).toContain(
      `"\${HEAD_REF,,}" == ${SELF_IMPROVEMENT_BRANCH_PREFIX}*`,
    );
  });

  it('claude-review forces the security review for the same prefix', () => {
    expect(wf('claude-review.yml')).toContain(`"$HEAD_REF" == ${SELF_IMPROVEMENT_BRANCH_PREFIX}*`);
  });
});
