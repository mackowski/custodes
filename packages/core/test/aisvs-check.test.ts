import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PAGE,
  checkAisvs,
  evidencePaths,
  loadRequirements,
  withSummary,
  type Requirement,
} from '../../../scripts/aisvs-check.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const reqs: Requirement[] = [
  { id: '1.1.1', level: 1, chapter: 'C01-X' },
  { id: '1.1.2', level: 2, chapter: 'C01-X' },
  { id: '2.1.1', level: 3, chapter: 'C02-Y' },
];
const files = new Set(['packages/llm/src/untrusted.ts', 'packages/llm/test']);
const exists = (p: string) => files.has(p);

const page = (rows: string) =>
  withSummary(
    `# AISVS\n\n<!-- aisvs-summary:start -->\n<!-- aisvs-summary:end -->\n\n| # | L | Requirement | Status | Evidence | Gap |\n| --- | --- | --- | --- | --- | --- |\n${rows}\n`,
    reqs,
  );
const good = [
  '| 1.1.1 | 1 | Wrap input | Met | `packages/llm/src/untrusted.ts`, `untrusted()`, C8 | |',
  '| 1.1.2 | 2 | Test it | Partial | `packages/llm/test/x.test.ts:12` | no fuzzing |',
  '| 2.1.1 | 3 | Train data | N/A | | no training |',
].join('\n');

describe('AISVS status page check (ADR 0032)', () => {
  it('passes a complete page', () => {
    expect(
      checkAisvs(page(good), reqs, (p) => exists(p) || p.startsWith('packages/llm/test/')),
    ).toEqual([]);
  });

  it('reads only backticked tokens with a slash as paths', () => {
    expect(evidencePaths('`a/b.ts:3`, `fn()`, `c/d#x`, `https://x/y`, C8')).toEqual([
      'a/b.ts',
      'c/d',
    ]);
  });

  it('fails a missing, duplicate or unknown id and a wrong level', () => {
    const rows = [
      '| 1.1.1 | 2 | Wrap input | Met | `packages/llm/src/untrusted.ts` | |',
      '| 1.1.1 | 1 | Wrap input | Met | `packages/llm/src/untrusted.ts` | |',
      '| 9.9.9 | 1 | Made up | Met | `packages/llm/src/untrusted.ts` | |',
    ].join('\n');
    const errors = checkAisvs(page(rows), reqs, exists).join('\n');
    expect(errors).toMatch(/1\.1\.1: level must be 1/);
    expect(errors).toMatch(/1\.1\.1: listed more than once/);
    expect(errors).toMatch(/9\.9\.9: not an AISVS requirement/);
    expect(errors).toMatch(/1\.1\.2: missing/);
    expect(errors).toMatch(/2\.1\.1: missing/);
  });

  it('fails a bad status, Met without evidence, and a gap without a reason', () => {
    const rows = [
      '| 1.1.1 | 1 | Wrap input | Done | `packages/llm/src/untrusted.ts` | |',
      '| 1.1.2 | 2 | Test it | Met | `untrusted()` | |',
      '| 2.1.1 | 3 | Train data | Not met | | |',
    ].join('\n');
    const errors = checkAisvs(page(rows), reqs, exists).join('\n');
    expect(errors).toMatch(/1\.1\.1: status must be one of/);
    expect(errors).toMatch(/1\.1\.2: Met needs at least one evidence path/);
    expect(errors).toMatch(/2\.1\.1: Not met needs a gap or reason/);
  });

  it('fails an evidence path that is no longer in the tree', () => {
    const rows = good.replace('packages/llm/src/untrusted.ts', 'packages/llm/src/gone.ts');
    expect(checkAisvs(page(rows), reqs, (p) => p !== 'packages/llm/src/gone.ts')).toEqual([
      '1.1.1: evidence path packages/llm/src/gone.ts is missing',
    ]);
  });

  it('fails a summary that does not match the rows', () => {
    const stale = page(good).replace(
      '| 1.1.2 | 2 | Test it | Partial |',
      '| 1.1.2 | 2 | Test it | Met |',
    );
    expect(checkAisvs(stale, reqs, () => true)).toContain(
      'the summary does not match the rows (run with --write)',
    );
  });

  it('the real page is complete and its evidence exists', () => {
    const real = readFileSync(`${ROOT}${PAGE}`, 'utf8');
    expect(checkAisvs(real, loadRequirements(ROOT), (p) => existsSync(`${ROOT}${p}`))).toEqual([]);
  });
});
