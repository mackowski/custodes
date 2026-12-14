/**
 * Whether an issue's timeline rules out adding `HELP_WANTED` without a human (backlog-review's
 * HOTL class, ADR 0032): an open pull request cross-references the issue (someone works on it),
 * or a listed maintainer removed the label (they meant it; the operator's own account counts, so
 * an agent removal is never undone). An `unlabeled` event with no actor counts as a maintainer's
 * (fails safe). One rule for the agent (`hotl.ts`) and the broker (`hotl.ts`), from GitHub's raw
 * timeline events; never model text.
 */
export function helpWantedAddProblem(
  timeline: readonly unknown[],
  maintainers: readonly string[],
): 'open_linked_pr' | 'maintainer_removed' | null {
  const listed = new Set(maintainers.map((m) => m.toLowerCase()));
  let openPr = false;
  for (const e of timeline) {
    const x = e as {
      event?: unknown;
      label?: { name?: unknown } | null;
      actor?: { login?: unknown } | null;
      source?: { issue?: { pull_request?: unknown; state?: unknown } | null } | null;
    } | null;
    if (
      x?.event === 'unlabeled' &&
      typeof x.label?.name === 'string' &&
      x.label.name.toLowerCase() === 'help_wanted'
    ) {
      const login = x.actor?.login;
      if (typeof login !== 'string' || listed.has(login.toLowerCase())) return 'maintainer_removed';
    }
    const src = x?.event === 'cross-referenced' ? x.source?.issue : undefined;
    if (src?.pull_request !== undefined && src.pull_request !== null && src.state === 'open')
      openPr = true;
  }
  return openPr ? 'open_linked_pr' : null;
}
