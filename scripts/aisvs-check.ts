// Checks docs/security/aisvs.md, the status of every OWASP AISVS requirement (ADR 0032, #145),
// against the vendored id list docs/security/aisvs-1.0.json: every requirement exactly once at its
// level, a known status, evidence for Met and Partial, a reason for everything not Met, every
// evidence path still in the tree, and the summary equal to the rows. Run by
// packages/core/test/aisvs-check.test.ts (so by `pnpm check` and CI) and by the /aisvs skill.
//
//   node --experimental-strip-types scripts/aisvs-check.ts           # check
//   node --experimental-strip-types scripts/aisvs-check.ts --write   # also rewrite the summary
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const PAGE = 'docs/security/aisvs.md';
const IDS = 'docs/security/aisvs-1.0.json';
const STATUSES = ['Met', 'Partial', 'Not met', 'N/A'] as const;
type Status = (typeof STATUSES)[number];

/** Evidence that exercises a control: a test file or folder, an eval, or a CI workflow. */
const TEST_PATH = /(^|\/)test\/|\.test\.|^\.github\/workflows\/|^evals\//;
const SUMMARY_START = '<!-- aisvs-summary:start -->';
const SUMMARY_END = '<!-- aisvs-summary:end -->';

export interface Requirement {
  id: string;
  level: number;
}

interface Row {
  id: string;
  /** Table cells in the line: 6 unless a stray `|` split one. */
  cells: number;
  level: string;
  status: string;
  evidence: string;
  reason: string;
}

const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

/** Requirement rows: a table line whose first cell is an id such as 9.2.1. */
export function parseRows(page: string): Row[] {
  const rows: Row[] = [];
  for (const line of page.split('\n')) {
    if (!/^\|\s*\d+\.\d+\.\d+\s*\|/.test(line)) continue;
    const c = cells(line);
    const [id = '', level = '', , status = '', evidence = '', reason = ''] = c;
    rows.push({ id, cells: c.length, level, status, evidence, reason });
  }
  return rows;
}

/** Backticked tokens with a slash are repository paths; `:line` or `#anchor` suffixes are dropped. */
export function evidencePaths(evidence: string): string[] {
  return [...evidence.matchAll(/`([^`\s]+)`/g)]
    .map((m) => m[1] ?? '')
    .filter((t) => t.includes('/') && !t.includes('://'))
    .map((t) => t.replace(/[:#].*$/, ''));
}

const chapterOf = (id: string): string => `C${id.split('.')[0]}`;

/** The summary table: one line per chapter, per level and in total. */
export function summary(rows: readonly Row[], reqs: readonly Requirement[]): string {
  const level = new Map(reqs.map((r) => [r.id, r.level]));
  const groups = new Map<string, Row[]>();
  const add = (key: string, row: Row) => groups.set(key, [...(groups.get(key) ?? []), row]);
  for (const row of rows) add(chapterOf(row.id), row);
  for (const l of [1, 2, 3]) for (const row of rows) if (level.get(row.id) === l) add(`L${l}`, row);
  for (const row of rows) add('Total', row);
  const order = [...new Set(reqs.map((r) => chapterOf(r.id))), 'L1', 'L2', 'L3', 'Total'];
  const lines = [
    `| Scope | ${STATUSES.join(' | ')} | All |`,
    `| --- | ${STATUSES.map(() => '---').join(' | ')} | --- |`,
  ];
  for (const key of order) {
    const group = groups.get(key) ?? [];
    const counts = STATUSES.map((s) => group.filter((r) => r.status === s).length);
    lines.push(`| ${key} | ${counts.join(' | ')} | ${group.length} |`);
  }
  return lines.join('\n');
}

const tableCells = (table: string): string[][] =>
  table
    .split('\n')
    .filter((l) => l.trim().startsWith('|') && !/^\|[\s|:-]+\|$/.test(l.trim()))
    .map(cells);

export function checkAisvs(
  page: string,
  reqs: readonly Requirement[],
  exists: (path: string) => boolean,
): string[] {
  const errors: string[] = [];
  const rows = parseRows(page);
  const known = new Map(reqs.map((r) => [r.id, r]));
  const seen = new Set<string>();
  for (const row of rows) {
    const req = known.get(row.id);
    if (req === undefined) {
      errors.push(`${row.id}: not an AISVS requirement`);
      continue;
    }
    if (seen.has(row.id)) errors.push(`${row.id}: listed more than once`);
    if (row.cells !== 6) errors.push(`${row.id}: needs 6 cells (a \`|\` inside a cell splits it)`);
    seen.add(row.id);
    if (row.level !== String(req.level)) errors.push(`${row.id}: level must be ${req.level}`);
    if (!STATUSES.includes(row.status as Status))
      errors.push(`${row.id}: status must be one of ${STATUSES.join(', ')}`);
    const paths = evidencePaths(row.evidence);
    if ((row.status === 'Met' || row.status === 'Partial') && paths.length === 0)
      errors.push(`${row.id}: ${row.status} needs at least one evidence path`);
    if (row.status === 'Met' && !paths.some((p) => TEST_PATH.test(p)))
      errors.push(`${row.id}: Met needs a test, eval or workflow path in its evidence`);
    if (row.status !== 'Met' && row.reason === '')
      errors.push(`${row.id}: ${row.status} needs a gap or reason`);
    for (const p of paths)
      if (p.startsWith('/') || p.split('/').includes('..'))
        errors.push(`${row.id}: evidence path ${p} must be inside the repository`);
      else if (!exists(p)) errors.push(`${row.id}: evidence path ${p} is missing`);
  }
  for (const req of reqs) if (!seen.has(req.id)) errors.push(`${req.id}: missing`);

  const start = page.indexOf(SUMMARY_START);
  const end = page.indexOf(SUMMARY_END);
  if (start === -1 || end < start) errors.push(`missing ${SUMMARY_START} ... ${SUMMARY_END}`);
  else {
    const have = tableCells(page.slice(start + SUMMARY_START.length, end));
    const want = tableCells(summary(rows, reqs));
    if (JSON.stringify(have) !== JSON.stringify(want))
      errors.push('the summary does not match the rows (run with --write)');
  }
  return errors;
}

/** The page with its summary block regenerated from the rows. */
export function withSummary(page: string, reqs: readonly Requirement[]): string {
  const start = page.indexOf(SUMMARY_START);
  const end = page.indexOf(SUMMARY_END);
  if (start === -1 || end < start) return page;
  const table = summary(parseRows(page), reqs);
  return `${page.slice(0, start + SUMMARY_START.length)}\n\n${table}\n\n${page.slice(end)}`;
}

export function loadRequirements(root: string): Requirement[] {
  return (JSON.parse(readFileSync(join(root, IDS), 'utf8')) as { requirements: Requirement[] })
    .requirements;
}

if (process.argv[1]?.endsWith('aisvs-check.ts')) {
  const root = process.cwd();
  const reqs = loadRequirements(root);
  let page = readFileSync(join(root, PAGE), 'utf8');
  if (process.argv.includes('--write')) {
    page = withSummary(page, reqs);
    writeFileSync(join(root, PAGE), page);
  }
  const errors = checkAisvs(page, reqs, (p) => existsSync(join(root, p)));
  for (const e of errors) console.log(`::error::${PAGE}: ${e}`);
  if (errors.length > 0) process.exit(1);
  console.log(`${PAGE}: ${parseRows(page).length} requirements, all checked.`);
}
