/**
 * Facts about a pull request's head that code checks before backlog-review's approving review and
 * its "by hand" reasons (ADR 0033), from GitHub's raw `pull_runs`, `pull_reviews` and `pull_files`
 * answers through the broker; never model text. One rule for the dispatcher's evidence check
 * (`brokerEvidence`) and the agent's `byHand` check.
 */

interface RawRun {
  status?: unknown;
  conclusion?: unknown;
  head_sha?: unknown;
}

/**
 * Whether CI at `head` has settled: at least one run, every run at that head, completed, and none
 * held for approval (`action_required`). No runs, or a run of another commit, is not settled:
 * an approval would rest on CI nobody has seen (fails safe).
 */
export function runsSettledAt(runs: readonly unknown[], head: string): boolean {
  return (
    runs.length > 0 &&
    runs.every((r) => {
      const x = r as RawRun | null;
      return x?.head_sha === head && x.status === 'completed' && x.conclusion !== 'action_required';
    })
  );
}

/** Whether any run at `head` is held for a maintainer's approval (`action_required`). */
export function runsHeldAt(runs: readonly unknown[], head: string): boolean {
  return runs.some((r) => {
    const x = r as RawRun | null;
    return x?.head_sha === head && x.conclusion === 'action_required';
  });
}

/** Whether `login` gave an `APPROVED` review at exactly `head` (case-insensitive login). */
export function approvedAtHead(reviews: readonly unknown[], login: string, head: string): boolean {
  const who = login.toLowerCase();
  return reviews.some((r) => {
    const x = r as {
      user?: { login?: unknown } | null;
      state?: unknown;
      commit_id?: unknown;
    } | null;
    const by = x?.user?.login;
    return (
      typeof by === 'string' &&
      by.toLowerCase() === who &&
      x?.state === 'APPROVED' &&
      x.commit_id === head
    );
  });
}

/**
 * Whether a pull request changes any file that is not plain Markdown (`*.md`, case as the broker's
 * `ciApproveProblem` checks it), its rename-from path included. A file with no name counts as
 * not Markdown (fails safe for "by hand"). Markdown that tools read as instructions counts as not
 * Markdown too: any path with a segment starting with `.` (`.github/`, `.claude/`, ...) and the
 * agent instruction files such as `CLAUDE.md` and `AGENTS.md` (security review of #225, L1: a held run of a pull request that changes
 * them would otherwise be approved without a human).
 */
const INSTRUCTION_FILES = new Set([
  'claude.md',
  'claude.local.md',
  'agents.md',
  'agents.override.md',
  'agent.md',
  'gemini.md',
  'warp.md',
]);
export function changesNonMarkdown(files: readonly unknown[]): boolean {
  return files.some((f) => {
    const x = f as { filename?: unknown; previous_filename?: unknown } | null;
    const md = (p: unknown) => {
      if (typeof p !== 'string' || !p.endsWith('.md')) return false;
      const parts = p.split('/');
      return (
        !parts.some((s) => s.startsWith('.')) &&
        !INSTRUCTION_FILES.has((parts[parts.length - 1] ?? '').toLowerCase())
      );
    };
    return !md(x?.filename) || (x?.previous_filename !== undefined && !md(x.previous_filename));
  });
}
