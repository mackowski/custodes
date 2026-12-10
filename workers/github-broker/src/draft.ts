import { mentionsIn } from '@custodes/core';
import { GitHubApiError, type FileBlob, type GitHubRest, type TreeEntry } from '@custodes/github';
import {
  DRAFT_MAX_FILE_BYTES,
  DRAFT_MAX_FILES,
  DRAFT_MAX_TOTAL_BYTES,
  draftPathProblem,
  existingFileProblem,
  SELF_IMPROVEMENT_BRANCH_PREFIX,
  SELF_IMPROVEMENT_MAX_OPEN_PRS,
  SELF_IMPROVEMENT_REPO,
  type BrokerAction,
} from '@custodes/schema';

type DraftAction = Extract<BrokerAction, { type: 'pr.draft.create' }>;

export type DraftCheck =
  | { ok: true; baseBranch: string; baseOid: string }
  | { ok: false; code: 'policy_denied' | 'github_error'; reason: string };

/** Git modes as GraphQL returns them (the octal mode as a number). */
const MODE_FILE = 0o100644;
const MODE_EXECUTABLE = 0o100755;
const MODE_TREE = 0o40000;
const MODE_SYMLINK = 0o120000;
const MODE_SUBMODULE = 0o160000;

const bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * Why `pr.draft.create` may not run, or the default branch head it was checked against (#133,
 * ADR 0029). Reasons start with a stable code: the schema's path codes (`draftPathProblem`,
 * `existingFileProblem`) or one of `wrong_repo`, `mention`, `duplicate_path`, `file_too_large`,
 * `draft_too_large`, `open_pr_limit`, `symlink`, `submodule`, `path_conflict`, `not_a_file`,
 * `existing_file_unreadable`. The reads use the agent's own token, so the commit's
 * `expectedHeadOid` is the exact tree every file was checked against.
 */
export async function draftProblem(api: GitHubRest, action: DraftAction): Promise<DraftCheck> {
  const refuse = (reason: string): DraftCheck => ({ ok: false, code: 'policy_denied', reason });
  // Also refused by `actionDenial`; repeated here because this function writes to that repository.
  if (action.repo !== SELF_IMPROVEMENT_REPO) return refuse('wrong_repo');
  // No thread to take people from: a draft pull request names nobody.
  if (mentionsIn(`${action.title}\n${action.body}`).length > 0) return refuse('mention');
  if (action.files.length > DRAFT_MAX_FILES) return refuse('too_many_files');
  const seen = new Set<string>();
  let total = 0;
  for (const [i, f] of action.files.entries()) {
    const at = ` at files[${String(i)}]`;
    if (seen.has(f.path)) return refuse(`duplicate_path${at}`);
    seen.add(f.path);
    const pathProblem = draftPathProblem(f.path);
    if (pathProblem !== null) return refuse(`${pathProblem}${at}`);
    const size = bytes(f.content);
    if (size > DRAFT_MAX_FILE_BYTES) return refuse(`file_too_large${at}`);
    total += size;
  }
  if (total > DRAFT_MAX_TOTAL_BYTES) return refuse('draft_too_large');

  try {
    const open = (await api.openPullHeads(action.repo)).filter((ref) =>
      ref.startsWith(SELF_IMPROVEMENT_BRANCH_PREFIX),
    );
    if (open.length >= SELF_IMPROVEMENT_MAX_OPEN_PRS) return refuse('open_pr_limit');
    const head = await api.defaultBranchHead(action.repo);
    const paths = action.files.map((f) => f.path);
    const dirs = [...new Set(paths.flatMap(ancestors))];
    const tree = await api.treeAt(action.repo, head.oid, dirs, paths);
    const listing = new Map(dirs.map((d, i) => [d, tree.dirs[i] ?? null]));
    for (const [i, f] of action.files.entries()) {
      const at = ` at files[${String(i)}]`;
      const found = existing(f.path, listing, tree.files[i] ?? null);
      if (!found.ok) return refuse(`${found.code}${at}`);
      const problem = existingFileProblem(f.path, found.current, f.content);
      if (problem !== null) return refuse(`${problem}${at}`);
    }
    return { ok: true, baseBranch: head.name, baseOid: head.oid };
  } catch (err) {
    // Status and path only, as for an execution failure: GitHub's text is not ours.
    const detail =
      err instanceof GitHubApiError
        ? `GitHub ${err.status} on ${err.path}`
        : 'github request failed';
    return { ok: false, code: 'github_error', reason: `cannot check the draft: ${detail}` };
  }
}

/** The directories that hold `path`, root ('') first: `a/b/c` → ['', 'a', 'a/b']. */
function ancestors(path: string): string[] {
  const parts = path.split('/');
  return parts.map((_, i) => parts.slice(0, i).join('/'));
}

/**
 * The current text of `path` at the checked commit (null: it does not exist), or why it cannot be
 * written. Every directory on the way must be a plain tree and the file a regular file: a symlink
 * or a submodule anywhere on the path is refused, so a draft can never write through or over one.
 */
export function existing(
  path: string,
  listing: ReadonlyMap<string, TreeEntry[] | null>,
  blob: FileBlob | null,
): { ok: true; current: string | null } | { ok: false; code: string } {
  const parts = path.split('/');
  for (const [i, name] of parts.entries()) {
    const entries = listing.get(parts.slice(0, i).join('/')) ?? null;
    // Reached only through a tree entry checked above (or the root), so it must list: fail closed.
    if (entries === null) return { ok: false, code: 'existing_file_unreadable' };
    const entry = entries.find((e) => e.name === name);
    if (entry === undefined) return { ok: true, current: null };
    if (entry.mode === MODE_SYMLINK) return { ok: false, code: 'symlink' };
    if (entry.mode === MODE_SUBMODULE || entry.type === 'commit')
      return { ok: false, code: 'submodule' };
    const last = i === parts.length - 1;
    if (!last && !(entry.type === 'tree' && entry.mode === MODE_TREE))
      return { ok: false, code: 'path_conflict' };
    if (
      last &&
      !(entry.type === 'blob' && (entry.mode === MODE_FILE || entry.mode === MODE_EXECUTABLE))
    )
      return { ok: false, code: 'not_a_file' };
  }
  if (blob === null || blob.isBinary || blob.isTruncated || typeof blob.text !== 'string')
    return { ok: false, code: 'existing_file_unreadable' };
  return { ok: true, current: blob.text };
}
