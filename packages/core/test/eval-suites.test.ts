import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MANUAL_ONLY,
  PR_PROVIDERS,
  providerFilter,
  selectSuites,
  SHARED_PATHS,
  SUITE_PATHS,
} from '../../../evals/select-suites.js';

const folders = readdirSync(new URL('../../../evals/agents/', import.meta.url), {
  withFileTypes: true,
})
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();
const all = folders.filter((s) => !MANUAL_ONLY.includes(s));

describe('eval suite selection', () => {
  it('knows every suite folder, so none is skipped when its agent changes', () => {
    expect(all.filter((s) => !(s in SUITE_PATHS))).toEqual([]);
  });

  it('never picks a manual-only suite (#161 replay, about 15 USD; the deep pass) for a pull request', () => {
    expect(MANUAL_ONLY.every((s) => folders.includes(s))).toBe(true);
    for (const f of [
      '.github/workflows/evals.yml',
      'evals/agents/cheatsheet-review-replay/cases.yaml',
      'evals/agents/cheatsheet-review-deep/cases.yaml',
      'workers/agents/src/agents/cheatsheet-review/deep.ts',
    ])
      for (const s of ['cheatsheet-review-replay', 'cheatsheet-review-deep'])
        expect(selectSuites([f], folders), f).not.toContain(s);
  });

  it('runs only the suites whose agent the change touches', () => {
    expect(selectSuites(['workers/agents/src/agents/pr-gate/minor.ts'], all)).toEqual(['pr-gate']);
    expect(selectSuites(['workers/agents/src/agents/cheatsheet-review/lineup.ts'], all)).toEqual(
      all.filter((s) => s.startsWith('cheatsheet-review')),
    );
    expect(selectSuites(['evals/agents/triage/tests.yaml'], all)).toEqual(['triage']);
    expect(selectSuites(['workers/agents/src/agents/cheatsheet-review/claims.ts'], all)).toEqual([
      'cheatsheet-review-judge',
      'cheatsheet-review-verifier',
    ]);
  });

  it('runs the deep loop injection cases when the loop or its merge changes (ADR 0027 D1)', () => {
    for (const f of [
      'workers/agents/src/agents/cheatsheet-review/deep.ts',
      'workers/agents/src/agents/cheatsheet-review/sources.ts',
      'evals/fixtures/cheatsheet-review-deep/injection-fetch-attacker.json',
    ])
      expect(selectSuites([f], all), f).toEqual(['cheatsheet-review-deep-injection']);
    expect(selectSuites(['workers/agents/src/agents/cheatsheet-review/prompts.ts'], all)).toContain(
      'cheatsheet-review-deep-injection',
    );
  });

  it('keeps the injection suite on the full deep suite assertions and cases', () => {
    const read = (s: string) =>
      readFileSync(
        new URL(`../../../evals/agents/${s}/promptfooconfig.yaml`, import.meta.url),
        'utf8',
      );
    const block = (c: string) => c.slice(c.indexOf('\ndefaultTest:'), c.indexOf('\ntests:'));
    const deep = read('cheatsheet-review-deep');
    expect(block(read('cheatsheet-review-deep-injection'))).toBe(block(deep));
    expect(deep).toContain('- file://../cheatsheet-review-deep-injection/cases.yaml');
  });

  it('runs a suite for its lesson cases and fixtures, and the lesson suites for the interpreter (#133)', () => {
    for (const s of ['triage', 'pr-gate', 'proposal-review', 'backlog-review']) {
      expect(selectSuites([`evals/agents/${s}/cases-lessons.yaml`], all)).toEqual([s]);
      expect(selectSuites([`evals/fixtures/${s}/lessons/verdict-1.json`], all)).toEqual([s]);
    }
    const lessonSuites = ['backlog-review', 'pr-gate', 'proposal-review', 'triage'];
    // arrayContaining: the self-improvement suite may select on its own contract too.
    for (const f of ['evals/lib/cases-lessons.ts', 'packages/schema/src/self-improvement.ts'])
      expect(selectSuites([f], all), f).toEqual(expect.arrayContaining(lessonSuites));
  });

  it('runs the judge suite and every suite that carries the supervisor assertion when the judge changes (#135)', () => {
    const judged = [
      'backlog-review',
      'cheatsheet-review-deep-injection',
      'self-improvement',
      'supervisor',
    ];
    for (const f of [
      'packages/core/src/supervisor.ts',
      'packages/llm/src/supervisor.ts',
      'workers/agents/src/agents/supervision.ts',
      'workers/agents/scripts/eval-supervisor.ts',
      'evals/lib/supervisor.ts',
    ])
      expect(selectSuites([f], all), f).toEqual(judged);
    // The supervisor assertion is not the lesson interpreter: the lesson-only suites stay out.
    expect(selectSuites(['evals/lib/supervisor.ts'], all)).not.toContain('triage');
  });

  it('gives a new shared security case to both security voices', () => {
    expect(selectSuites(['evals/agents/cheatsheet-review-security/cases.yaml'], all)).toEqual([
      'cheatsheet-review-security',
      'cheatsheet-review-security-2',
    ]);
  });

  it('starts the workflow for every path the selection knows (its `paths:` is a second list)', () => {
    const workflow = readFileSync(
      new URL('../../../.github/workflows/evals.yml', import.meta.url),
      'utf8',
    );
    const known = [...SHARED_PATHS, ...Object.values(SUITE_PATHS).flat()];
    // Everything under evals/ is covered by the `evals/**` entry.
    const missing = [...new Set(known)].filter(
      // A directory prefix (`…/`) is a `…/**` glob in the workflow.
      (p) =>
        !p.startsWith('evals/') &&
        !workflow.includes(`- '${p}'`) &&
        !(p.endsWith('/') && workflow.includes(`- '${p}**'`)),
    );
    expect(missing).toEqual([]);
  });

  it('runs every suite for shared plumbing and none for unrelated files', () => {
    for (const f of ['packages/llm/src/models.ts', 'evals/providers/x.mjs', 'evals/summarize.ts'])
      expect(selectSuites([f], all), f).toEqual(all);
    expect(selectSuites(['README.md', 'workers/gateway/src/index.ts'], all)).toEqual([]);
  });

  it('runs nothing for the selection itself: the workflow and selector change no agent', () => {
    expect(selectSuites(['.github/workflows/evals.yml', 'evals/select-suites.ts'], all)).toEqual(
      [],
    );
  });

  it('runs nothing for a removed suite (its folder is gone, so it is not in the list)', () => {
    const removed = all[0] ?? '';
    const rest = all.filter((s) => s !== removed);
    expect(
      selectSuites(
        [`evals/agents/${removed}/promptfooconfig.yaml`, `evals/agents/${removed}/cases.yaml`],
        rest,
      ),
    ).toEqual([]);
  });

  it('follows quoteBody: the module cheatsheet-review quotes threads with selects its suites', () => {
    const input = readFileSync(
      new URL('../../../workers/agents/src/agents/cheatsheet-review/input.ts', import.meta.url),
      'utf8',
    );
    const from = /import \{[^}]*\bquoteBody\b[^}]*\} from '\.\.\/([\w/-]+)\.js'/.exec(input)?.[1];
    expect(from).toBeDefined();
    expect(selectSuites([`workers/agents/src/agents/${from ?? ''}.ts`], all)).toEqual(
      expect.arrayContaining(all.filter((s) => s.startsWith('cheatsheet-review-'))),
    );
  });
});

/** The provider labels in a suite's promptfooconfig.yaml, in order. */
function labels(suite: string): string[] {
  const config = readFileSync(
    new URL(`../../../evals/agents/${suite}/promptfooconfig.yaml`, import.meta.url),
    'utf8',
  );
  const found = [...config.matchAll(/^ {4}label: ['"]?([^'"\n]+?)['"]?$/gm)].map((m) => m[1] ?? '');
  // A provider without a label could not be named in PR_PROVIDERS: it would be skipped on PRs.
  expect(found.length, `${suite}: every provider has a label`).toBe(
    config.match(/^ {2}- id: /gm)?.length ?? 0,
  );
  return found;
}

describe('providers a pull request runs', () => {
  it('names the production providers of every suite: each config label that is not shadow', () => {
    expect(Object.keys(PR_PROVIDERS).sort()).toEqual(all);
    for (const s of all) {
      const real = labels(s).filter((l) => !l.startsWith('shadow:'));
      // Never a suite with no real provider (summarize.ts would fail it), never a shadow one, and
      // every provider that can fail the run runs on a pull request.
      expect(real.length, s).toBeGreaterThan(0);
      expect([...(PR_PROVIDERS[s] ?? [])].sort(), s).toEqual(real.sort());
    }
  });

  it('builds a filter that keeps exactly those labels, not shadows or provider ids', () => {
    const re = new RegExp(providerFilter(['gpt-6.1-sol']));
    expect(re.test('gpt-6.1-sol')).toBe(true);
    for (const other of [
      'shadow:muse-spark-1.3',
      'gpt-6x1-sol',
      'file://../../providers/chat-gateway.mjs',
    ])
      expect(re.test(other), other).toBe(false);
    const jev = new RegExp(providerFilter(PR_PROVIDERS['pr-gate'] ?? []));
    expect(jev.test('jev-1.14')).toBe(true);
    expect(jev.test('jev-1.14-approval')).toBe(false);
    expect(jev.test('shadow:clef')).toBe(false);
  });
});
