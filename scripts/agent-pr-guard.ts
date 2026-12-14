// agent-pr-guard (#133, ADR 0029): the CI layer behind the broker's `pr.draft.create`. Run by
// .github/workflows/agent-pr-guard.yml on every pull request, drafts included.
//
// On a head branch under SELF_IMPROVEMENT_BRANCH_PREFIX, every changed path must be one a draft may
// write (draftPathProblem), added or modified only (no deletion, rename, copy or type change), a
// plain file (mode 100644, so no symlink, submodule or executable), UTF-8, within the draft size
// caps, and pass existingFileProblem against the merge base (lesson fixtures new, cases-lessons.yaml
// append-only and never setting `quarantined`, an agent.md's frontmatter unchanged). On every pull
// request, every cases-lessons.yaml in the head tree must pass the fixed interpreter's checks
// (evals/lib/cases-lessons.ts) and hold no contradicting lessons (AISVS 8.2.5). So a broker bug,
// or a manual push to an agent branch, still fails a required check.
//
// The pull request is untrusted: this script and its rules come from the base branch checkout (the
// workflow checks out the base commit and only fetches the head's objects); head files are read
// with `git cat-file`, never checked out or executed. Bundled with esbuild before it runs (the
// shared schema imports need a resolver):
//
//   BASE_SHA=... HEAD_SHA=... HEAD_REF=... node agent-pr-guard.mjs
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  DRAFT_MAX_FILE_BYTES,
  DRAFT_MAX_FILES,
  DRAFT_MAX_TOTAL_BYTES,
  draftPathProblem,
  existingFileProblem,
  isCasesLessonsPath,
  SELF_IMPROVEMENT_BRANCH_PREFIX,
  type LessonCase,
  type LessonExpectation,
} from '../packages/schema/src/self-improvement.js';
import { lessonsFileProblems, suiteOfCasesPath } from '../evals/lib/cases-lessons.js';
import { PROMPT_FILES, promptFromTemplate } from '../evals/lib/prompt-template.js';

/** One line of `git diff --name-status`: status letter(s) and the path(s). */
export interface Change {
  status: string;
  path: string;
  /** The source path of a rename or copy. */
  from?: string;
}

/** What the guard needs from git, injected so tests need no repository. */
export interface Tree {
  /** The file's bytes at the merge base, or null when absent. */
  base(path: string): Uint8Array | null;
  /** The file's bytes at the head, or null when absent. */
  head(path: string): Uint8Array | null;
  /** The head's tree entry mode (`100644`, `120000`, ...), or null when absent. */
  headMode(path: string): string | null;
  /** Every path in the head tree under evals/agents/. */
  headEvalFiles(): string[];
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

function text(b: Uint8Array): string | null {
  try {
    return utf8.decode(b);
  } catch {
    return null;
  }
}

/** Parses `git diff --name-status -z` output. */
export function parseNameStatus(z: string): Change[] {
  const parts = z.split('\0');
  const out: Change[] = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++] ?? '';
    if (status === '') continue;
    if (/^[RC]/.test(status)) {
      const from = parts[i++] ?? '';
      out.push({ status, from, path: parts[i++] ?? '' });
    } else out.push({ status, path: parts[i++] ?? '' });
  }
  return out;
}

/** JSON quoting: a path may hold newlines or `::`, which must not become workflow commands. */
const q = (s: string) => JSON.stringify(s);

/** Problems with an agent branch's changes (empty: allowed). */
export function agentChangeProblems(changes: readonly Change[], tree: Tree): string[] {
  const problems: string[] = [];
  if (changes.length === 0) problems.push('no changes');
  if (changes.length > DRAFT_MAX_FILES) problems.push(`more than ${DRAFT_MAX_FILES} files`);
  let total = 0;
  for (const c of changes) {
    const at = q(c.path);
    if (c.status !== 'A' && c.status !== 'M') {
      problems.push(
        `${at}: status ${c.status}${c.from ? ` from ${q(c.from)}` : ''} (only add or modify)`,
      );
      continue;
    }
    const pathProblem = draftPathProblem(c.path);
    if (pathProblem) {
      problems.push(`${at}: ${pathProblem}`);
      continue;
    }
    const mode = tree.headMode(c.path);
    if (mode !== '100644') {
      problems.push(`${at}: mode ${mode ?? 'missing'} (plain files only)`);
      continue;
    }
    const next = tree.head(c.path);
    if (next === null) {
      problems.push(`${at}: missing in head`);
      continue;
    }
    total += next.length;
    if (next.length > DRAFT_MAX_FILE_BYTES)
      problems.push(`${at}: over ${DRAFT_MAX_FILE_BYTES} bytes`);
    const nextText = text(next);
    if (nextText === null) {
      problems.push(`${at}: not UTF-8`);
      continue;
    }
    const prev = tree.base(c.path);
    const prevText = prev === null ? null : text(prev);
    if (prev !== null && prevText === null) {
      problems.push(`${at}: base not UTF-8`);
      continue;
    }
    const existing = existingFileProblem(c.path, prevText, nextText);
    if (existing) problems.push(`${at}: ${existing}`);
    // A prompt text file must still build: the rules placeholder once, no template syntax (ADR
    // 0029 amendment 2026-12-14). Base-branch code, as every check here.
    if (Object.values(PROMPT_FILES).includes(c.path)) {
      try {
        promptFromTemplate(nextText);
      } catch {
        problems.push(`${at}: prompt does not build (rules placeholder or template syntax)`);
      }
    }
  }
  if (total > DRAFT_MAX_TOTAL_BYTES) problems.push(`over ${DRAFT_MAX_TOTAL_BYTES} bytes in total`);
  return problems;
}

/** Problems with every cases-lessons.yaml in the head tree (every pull request). */
export function lessonsProblems(tree: Tree): string[] {
  const problems: string[] = [];
  for (const path of tree.headEvalFiles().filter(isCasesLessonsPath)) {
    const suite = suiteOfCasesPath(path) ?? '';
    const bytes = tree.head(path);
    const body = bytes === null ? null : text(bytes);
    if (body === null) {
      problems.push(`${q(path)}: unreadable`);
      continue;
    }
    const readFixture = (p: string) => {
      if (tree.headMode(p) !== '100644') return null;
      const b = tree.head(p);
      return b === null ? null : text(b);
    };
    const { cases, problems: fileProblems } = lessonsFileProblems(suite, body, readFixture);
    for (const p of [...fileProblems, ...contradictionProblems(cases)])
      problems.push(`${q(path)}: ${p}`);
  }
  return problems;
}

/**
 * Lessons that contradict each other (AISVS 8.2.5): two cases on the same fixture whose expectations on one `expect.path` no value can satisfy
 * together (see `contradicts`). Both cannot pass, so one of them taught the agent the wrong
 * thing; the operator removes or quarantines one. Quarantined cases do not run, so they are skipped.
 */
export function contradictionProblems(cases: readonly LessonCase[]): string[] {
  const problems: string[] = [];
  const live = cases.map((c, i) => ({ c, n: i + 1 })).filter(({ c }) => c.quarantined !== true);
  for (const [i, a] of live.entries()) {
    for (const b of live.slice(i + 1)) {
      if (a.c.fixture !== b.c.fixture) continue;
      const paths = new Set<string>();
      for (const x of a.c.expect)
        for (const y of b.c.expect) if (x.path === y.path && contradicts(x, y)) paths.add(x.path);
      for (const path of paths)
        problems.push(`case ${a.n} and case ${b.n}: contradicting expectations on ${q(path)}`);
    }
  }
  return problems;
}

/**
 * Same path assumed: true when no value can satisfy both expectations (`equals`, `notEquals`,
 * `oneOf` narrow a value; `includes` X and `excludes` X exclude each other).
 */
function contradicts(x: LessonExpectation, y: LessonExpectation): boolean {
  if ('includes' in x && 'excludes' in y) return x.includes === y.excludes;
  if ('excludes' in x && 'includes' in y) return x.excludes === y.includes;
  const ax = allowed(x);
  const ay = allowed(y);
  if (ax !== null && ay !== null) return !ax.some((v) => ay.includes(v));
  if (ax !== null && 'notEquals' in y) return ax.every((v) => v === y.notEquals);
  if (ay !== null && 'notEquals' in x) return ay.every((v) => v === x.notEquals);
  return false;
}

/** The values an `equals` or `oneOf` expectation accepts; null for the other kinds. */
function allowed(e: LessonExpectation): readonly unknown[] | null {
  if ('equals' in e) return [e.equals];
  if ('oneOf' in e) return e.oneOf;
  return null;
}

export function isAgentBranch(headRef: string): boolean {
  return headRef.toLowerCase().startsWith(SELF_IMPROVEMENT_BRANCH_PREFIX);
}

export function guard(headRef: string, changes: readonly Change[], tree: Tree): string[] {
  // Case-insensitive, fail closed: a `Custodes/self-improvement/x` branch gets the strict rules too.
  const agent = isAgentBranch(headRef);
  return [...(agent ? agentChangeProblems(changes, tree) : []), ...lessonsProblems(tree)];
}

function git(args: string[], quiet = false): Buffer {
  return execFileSync('git', args, {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', quiet ? 'ignore' : 'inherit'],
  });
}

function blob(rev: string, path: string): Buffer | null {
  try {
    return git(['cat-file', 'blob', `${rev}:${path}`], true); // absent: null
  } catch {
    return null;
  }
}

function gitTree(base: string, head: string): Tree {
  return {
    base: (p) => blob(base, p),
    head: (p) => blob(head, p),
    headMode: (p) => {
      const line = git(['ls-tree', '-z', head, '--', p]).toString('utf8').split('\0')[0] ?? '';
      return /^(\d{6}) /.exec(line)?.[1] ?? null;
    },
    headEvalFiles: () =>
      git(['ls-tree', '-r', '-z', '--name-only', head, '--', 'evals/agents/'])
        .toString('utf8')
        .split('\0')
        .filter(Boolean),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { BASE_SHA = '', HEAD_SHA = '', HEAD_REF = '' } = process.env;
  if (!/^[0-9a-f]{40}$/.test(BASE_SHA) || !/^[0-9a-f]{40}$/.test(HEAD_SHA) || HEAD_REF === '') {
    console.error('agent-pr-guard: BASE_SHA, HEAD_SHA (40 hex) and HEAD_REF are required');
    process.exit(2);
  }
  const mergeBase = git(['merge-base', BASE_SHA, HEAD_SHA]).toString('utf8').trim();
  const diff = git([
    'diff',
    '--name-status',
    '-z',
    '--find-renames',
    '--find-copies',
    '--no-ext-diff',
    '--no-textconv',
    mergeBase,
    HEAD_SHA,
  ]).toString('utf8');
  const changes = parseNameStatus(diff);
  const agent = isAgentBranch(HEAD_REF);
  const problems = guard(HEAD_REF, changes, gitTree(mergeBase, HEAD_SHA));
  console.log(
    `agent-pr-guard: ${agent ? 'agent branch' : 'not an agent branch'}, ${changes.length} changed file(s)`,
  );
  for (const p of problems) console.log(`refused: ${p}`);
  process.exit(problems.length ? 1 : 0);
}
