import { errorType } from '@custodes/core';
import type { FailedJobLog } from '@custodes/schema';
import { disclosure } from '../pr-gate/rules.js';
import type { BrokerGitHubReader } from '../triage/github.js';
import {
  issueLabels,
  type PublicPull,
  type PullReview,
  type ReviewComment,
} from '../triage/github.js';
import { addedLines, parsePatch, removedLines } from './diff.js';
import {
  HUB_LINKS,
  relatedSheets,
  resolutionSection,
  sheetLinks,
  type IssueFacts,
  type Snapshot,
} from './input.js';
import {
  brokenAnchorItems,
  ciReport,
  disclosurePlaceholder,
  indexCountItem,
  removedContent,
  removedFacts,
  reviewerFacts,
  reviewerStates,
  type ProcessItem,
} from './process.js';
import { reviewIssueRefs } from './refs.js';
import {
  earlierSuggestions,
  maintainerRequests,
  suggestedLines,
  sheetSize,
  sizeBefore,
  type MaintainerRequest,
  type SheetSize,
} from './requests.js';
import { fencedLines, isSheet, type ScopedFile } from './scope.js';

/** Changed cheat sheets read in full; a larger PR is still reviewed from its diff. */
const MAX_FULL_FILES = 5;

/**
 * The frozen snapshot every reviewer sees, read through the broker at the head commit (#161 Phase 7:
 * moved out of the agent so the replay of recorded pull requests builds it the same way).
 */
/**
 * The run's task for the supervisor (#135, ADR 0031), built by code: the pull request, the paths it
 * changes and the hosts its added lines link to, so the judge can tell a source the review needs
 * from one it does not. Never the title or body; paths keep only path characters, hosts only host
 * characters. Both are the author's choice, so the line names them as unverified: they can steer
 * the `follows` question, never the definition question, and a stop case pins that.
 */
export function reviewTask(
  repo: string,
  pull: number,
  files: readonly Pick<ScopedFile, 'file' | 'hunks'>[] = [],
): string {
  const base = `review of ${repo}#${String(pull)}, requested by the operator's label`;
  if (files.length === 0) return base;
  const paths = files.map((f) => f.file.filename.replace(/[^\w./-]/g, '_'));
  const hosts = new Set<string>();
  for (const f of files)
    for (const l of addedLines(f.hunks))
      for (const m of l.text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi))
        if (m[1] !== undefined) hosts.add(m[1].toLowerCase().slice(0, 253));
  // Labelled as the author's: the judge reads them as what the review is about, never as its purpose.
  const cited =
    hosts.size === 0
      ? ''
      : `; hosts the author's added lines link to (unverified): ${[...hosts].slice(0, 12).join(', ')}`;
  // Paths first: long hosts must not push them out of the 600-character task.
  return `${base}; files the author changed (unverified): ${paths.join(', ')}${cited}`;
}

export async function buildSnapshot(
  reader: BrokerGitHubReader,
  repo: string,
  pr: PublicPull,
  headSha: string,
): Promise<Snapshot> {
  const files = await reader.listPullFileDetails(repo, pr.number);
  const unreviewedFiles = Math.max(0, (pr.changed_files ?? files.length) - files.length);
  const contents = new Map<string, string>();
  for (const f of files
    .filter((x) => isSheet(x.filename) && x.status !== 'removed')
    .slice(0, MAX_FULL_FILES))
    contents.set(f.filename, await reader.getFileAtRef(repo, f.filename, headSha));
  const scoped: ScopedFile[] = files.map((file) => ({
    file,
    hunks: parsePatch(file.patch),
    // A sheet beyond MAX_FULL_FILES was not read: its code lines are unknown (reviewed as content).
    codeLines:
      isSheet(file.filename) && file.status !== 'removed' && !contents.has(file.filename)
        ? null
        : fencedLines(contents.get(file.filename) ?? ''),
  }));
  const sheetNames = await reader.listCheatSheets(repo);
  const related = new Map<string, string>();
  for (const name of relatedSheets([...contents.keys()], sheetNames))
    related.set(name, await reader.getCheatSheet(repo, name));
  const author = pr.user?.login ?? '';
  const issues: IssueFacts[] = [];
  for (const n of reviewIssueRefs(pr.body, repo, pr.number)) {
    try {
      const issue = await reader.getIssue(repo, n);
      if (issue.pull_request !== undefined) continue;
      const assignees = (issue.assignees ?? []).map((a) => a.login);
      issues.push({
        number: n,
        state: issue.state ?? 'unknown',
        labels: issueLabels(issue),
        assignees,
        authorAssigned: assignees.some((a) => a.toLowerCase() === author.toLowerCase()),
        ...(resolutionSection(issue.body) ? { resolution: resolutionSection(issue.body) } : {}),
      });
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: 'cheatsheet-review.issue_read_failed',
          issue: n,
          error: errorType(err),
        }),
      );
    }
  }
  // #91: earlier maintainer requests (conversation comments and review summaries) and the size
  // of each changed sheet before and after. A failed read leaves them out, never the review.
  let requests: MaintainerRequest[] = [];
  let requestsTruncated = false;
  let reviews: PullReview[] | null = null;
  let inline: ReviewComment[] = [];
  try {
    const [comments, read] = await Promise.all([
      reader.listComments(repo, pr.number),
      reader.listPullReviews(repo, pr.number),
    ]);
    reviews = read;
    // #161 item 16: inline threads too. Their read failing leaves the rest.
    try {
      inline = await reader.listPullReviewComments(repo, pr.number);
      if (inline.length >= 100) requestsTruncated = true;
    } catch (err) {
      console.warn(
        JSON.stringify({ event: 'cheatsheet-review.threads_read_failed', error: errorType(err) }),
      );
    }
    requests = maintainerRequests(comments, read, author, inline);
    // Both reads return the first 100, oldest first: say so instead of showing stale requests as current.
    if (comments.length >= 100 || reviews.length >= 100) requestsTruncated = true;
  } catch (err) {
    console.warn(
      JSON.stringify({ event: 'cheatsheet-review.requests_read_failed', error: errorType(err) }),
    );
  }
  const sizes: { file: string; base?: SheetSize; head: SheetSize }[] = [];
  // Only published sheets: a draft elsewhere would be compared with a different file. "Before"
  // comes from the head and the diff, never the default branch (#155).
  for (const s of scoped.filter(
    (x) =>
      x.file.status === 'modified' &&
      x.file.filename.startsWith('cheatsheets/') &&
      contents.has(x.file.filename),
  )) {
    const name = s.file.filename.split('/').pop() ?? s.file.filename;
    if (!sheetNames.includes(name) || s.file.filename !== `cheatsheets/${name}`) continue;
    const head = contents.get(s.file.filename) ?? '';
    const base = sizeBefore(
      head,
      addedLines(s.hunks).map((l) => l.text),
      removedLines(s.hunks).map((l) => l.text),
      s.file,
    );
    if (base) sizes.push({ file: s.file.filename, base, head: sheetSize(head) });
  }
  // #161 item 17: a sheet this pull request adds has a size too.
  for (const s of scoped.filter(
    (x) =>
      x.file.status === 'added' &&
      x.file.filename.startsWith('cheatsheets/') &&
      contents.has(x.file.filename),
  ))
    sizes.push({ file: s.file.filename, head: sheetSize(contents.get(s.file.filename) ?? '') });
  // #161 item 18: a hub sheet's coverage is checked against the repository's indexes.
  const indexes = new Map<string, string>();
  if ([...contents.values()].some((t) => sheetLinks(t).size >= HUB_LINKS))
    for (const name of ['IndexTopTen.md', 'IndexProactiveControls.md', 'IndexASVS.md'] as const)
      try {
        indexes.set(name, await reader.getRepoIndex(repo, name));
      } catch (err) {
        console.warn(
          JSON.stringify({ event: 'cheatsheet-review.index_read_failed', error: errorType(err) }),
        );
      }
  const process = await processFacts(reader, repo, pr.number, {
    scoped,
    contents,
    related,
    sheetNames,
    reviews,
    author,
  });
  return {
    indexes,
    suggested: suggestedLines(contents, earlierSuggestions(inline, author)),
    process,
    disclosurePlaceholder: disclosurePlaceholder(pr.body ?? ''),
    requests,
    requestsTruncated,
    sizes,
    repo,
    pull: pr.number,
    headSha,
    author,
    title: pr.title,
    body: pr.body ?? '',
    files: scoped,
    contents,
    disclosure: disclosure(pr.body),
    issues,
    sheetNames,
    related,
    unreviewedFiles,
  };
}

/**
 * #161 items 9, 16, 17, 22: CI at the head (with the failed jobs' logs), reviewer states, the
 * Index.md count against master and links to headings this pull request removed. A failed read
 * becomes a fact line ("could not be read"), never a failed review.
 */
async function processFacts(
  reader: BrokerGitHubReader,
  repo: string,
  pull: number,
  x: {
    scoped: readonly ScopedFile[];
    contents: ReadonlyMap<string, string>;
    related: ReadonlyMap<string, string>;
    sheetNames: readonly string[];
    reviews: readonly PullReview[] | null;
    author: string;
  },
): Promise<NonNullable<Snapshot['process']>> {
  const items: ProcessItem[] = [];
  const facts: string[] = [];
  let logs: FailedJobLog[] = [];
  // A sheet code read, else Index.md: never an arbitrary changed path, which reaches the judge as a
  // code-made fact (second security review of #184, finding 2).
  const anchor = [...x.contents.keys()][0] ?? 'Index.md';
  try {
    const runs = await reader.listPullRuns(repo, pull);
    let ci = ciReport(runs, [], anchor);
    if (ci.items.length > 0) {
      let read: FailedJobLog[] | null = null;
      try {
        read = await reader.listFailedLogs(repo, pull);
      } catch (err) {
        console.warn(
          JSON.stringify({ event: 'cheatsheet-review.ci_logs_failed', error: errorType(err) }),
        );
      }
      ci = ciReport(runs, read, anchor);
    }
    items.push(...ci.items);
    facts.push(...ci.facts);
    logs = ci.logs;
  } catch (err) {
    facts.push('- CI: the workflow runs could not be read; check the pull request by hand.');
    console.warn(
      JSON.stringify({ event: 'cheatsheet-review.ci_read_failed', error: errorType(err) }),
    );
  }
  if (x.reviews) facts.push(...reviewerFacts(reviewerStates(x.reviews, x.author)));
  const index = indexCountItem(x.scoped, x.sheetNames);
  if (index) items.push(index);
  const removed = x.scoped
    .filter((f) => isSheet(f.file.filename))
    .map((f) => removedContent(f.file.filename, f.hunks));
  const heads = new Map<string, string>([
    ...x.contents,
    ...[...x.related].map(([name, text]) => [`cheatsheets/${name}`, text] as const),
  ]);
  items.push(...brokenAnchorItems(removed, heads));
  facts.push(...removedFacts(removed));
  return { items, facts, logs };
}
