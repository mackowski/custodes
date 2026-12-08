/**
 * Process facts the operator used to check by hand (#161 items 9, 12, 16, 17, 22), established by
 * code from broker reads: CI at the head, reviewer states, the Index.md count against master and
 * headings the pull request removed while something still links to them. Everything here that came
 * from GitHub (run and job names, logins, log text) is untrusted and is made inert before it is shown.
 * Pure.
 */
import { inertText } from '@custodes/llm';
import { latestRunPerWorkflow, type FailedJobLog } from '@custodes/schema';
import { MAINTAINER_ASSOCIATIONS } from '../pr-gate/rules.js';
import { safeLogin } from '../triage/prompt.js';
import type { PullReview } from '../triage/github.js';
import { addedLines, type Hunk } from './diff.js';
import { OWN_REVIEW_MARKER, ownPost } from './requests.js';

/** A finding made by code, not by a model: shown in the review's lists under its own label. */
export interface ProcessItem {
  severity: 'MAJOR' | 'MINOR' | 'NIT';
  label: 'Scope & process' | 'Links & sources';
  file: string;
  line?: number;
  text: string;
}

interface WorkflowRunFields {
  id: number;
  workflow_id: number;
  name?: string | null | undefined;
  status?: string | null | undefined;
  conclusion?: string | null | undefined;
  created_at?: string | undefined;
}

/**
 * Operator decision on #161 (2026-12-02): these checks failing is a must-fix; Markdown Link Check
 * and Citation Density Check (and any check not named here) a should-fix. Names come from the
 * workflow files, which a fork's pull request can change: they only choose the level, never more.
 */
const MUST_CHECKS = new Set([
  'Index Drift Check',
  'Markdown Lint Check',
  'Build website',
  'PR Scope Check',
]);
/** Lines of a log excerpt the public review shows at most (decisions on #161). */
export const PUBLIC_LOG_LINES = 15;

export interface CiReport {
  items: ProcessItem[];
  /** Fact lines for "Scope & process" and the judge. */
  facts: string[];
  /** Failed jobs with their log excerpt, for the judge (untrusted) and the public review (inert). */
  logs: FailedJobLog[];
}

/** Every OWASP check this agent names; any other workflow is named by its id. */
const KNOWN_CHECKS = new Set([...MUST_CHECKS, 'Markdown Link Check', 'Citation Density Check']);

/**
 * Workflow, job and step names come from a fork's workflow files, and these lines reach every
 * reviewer as facts established by code: only a fixed name, never the fork's text (security review
 * of #184, finding 2). Job and step names stay inside the enveloped log excerpt.
 */
export const runName = (r: { name?: string | null | undefined; workflow_id: number }): string => {
  const name = r.name ?? '';
  return KNOWN_CHECKS.has(name) ? name : `workflow #${r.workflow_id}`;
};

/**
 * CI at the head (#161 item 9): only the latest run of each workflow counts (by `workflow_id`, not
 * by name); `cancelled` and `skipped` are ignored; a run held for approval (`action_required`) is a
 * note, not a failure.
 */
export function ciReport(
  runs: readonly WorkflowRunFields[],
  logs: readonly FailedJobLog[] | null,
  sheetFile: string,
): CiReport {
  const runsNow = latestRunPerWorkflow(runs);
  const failed = runsNow.filter((r) => r.conclusion === 'failure' || r.conclusion === 'timed_out');
  const held = runsNow.filter(
    (r) => r.status === 'action_required' || r.conclusion === 'action_required',
  );
  const pending = runsNow.filter(
    (r) => r.status !== 'completed' && r.status !== 'action_required' && r.conclusion == null,
  );
  const items: ProcessItem[] = failed.map((r) => {
    const name = runName(r);
    return {
      severity: MUST_CHECKS.has(r.name ?? '') ? 'MAJOR' : 'MINOR',
      label: 'Scope & process',
      file: sheetFile,
      text: `CI check \`${name}\` fails at the head commit. Fix it before merge; the log excerpt is under Scope & process.`,
    };
  });
  const facts: string[] = [];
  if (runsNow.length === 0) facts.push('- CI: no workflow runs at the head commit.');
  else {
    const passed = runsNow.filter((r) => r.conclusion === 'success').length;
    facts.push(
      `- CI at the head commit (latest run of each workflow): ${passed} passed, ${failed.length} failed${failed.length ? ` (${failed.map((r) => `\`${runName(r)}\``).join(', ')})` : ''}${pending.length ? `, ${pending.length} still running` : ''}.`,
    );
  }
  if (held.length > 0)
    facts.push(
      `- CI: ${held.length} workflow run(s) wait for a maintainer to approve them (a first-time contributor's fork), so those checks have not run.`,
    );
  if (failed.length > 0 && logs === null)
    facts.push('- CI logs could not be read; open the failed runs from the pull request.');
  return { items, facts, logs: [...(logs ?? [])] };
}

/**
 * The last `PUBLIC_LOG_LINES` lines of a log excerpt for the public review, inside a code block:
 * no control characters, no run of three backticks that could close the block, no mention or link
 * (a log is contributor-controlled for a fork's pull request).
 */
export function publicLogTail(excerpt: string): string {
  return excerpt
    .split('\n')
    .slice(-PUBLIC_LOG_LINES)
    .map((l) =>
      inertText(l, 200)
        .replace(/`{3,}/g, '``')
        .replace(/@/g, '＠')
        .replace(/\bhttps?:\/\/\S+/gi, '[link]'),
    )
    .join('\n');
}

export interface ReviewerState {
  login: string;
  state: 'APPROVED' | 'CHANGES_REQUESTED';
  maintainer: boolean;
  commit: string;
  /** An earlier review by this agent (it posts as the operator's account). */
  custodes: boolean;
}

/**
 * The latest state of each reviewer (#161 item 16): GitHub's own rule, where a later APPROVED,
 * CHANGES_REQUESTED or DISMISSED replaces the earlier one and COMMENTED changes nothing.
 */
export function reviewerStates(reviews: readonly PullReview[], prAuthor: string): ReviewerState[] {
  const last = new Map<string, PullReview>();
  for (const r of reviews) {
    const login = r.user?.login ?? '';
    if (!login || login.toLowerCase() === prAuthor.toLowerCase()) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) continue;
    last.set(login.toLowerCase(), r);
  }
  return [...last.values()]
    .filter((r) => r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED')
    .map((r) => ({
      login: safeLogin(r.user?.login),
      state: r.state as ReviewerState['state'],
      maintainer: MAINTAINER_ASSOCIATIONS.has(r.author_association ?? ''),
      commit: (typeof r['commit_id'] === 'string' ? r['commit_id'] : '').slice(0, 7),
      custodes: ownPost(r, OWN_REVIEW_MARKER, prAuthor),
    }));
}

/** Fact lines for reviewer states: open change requests and approvals that do not count. */
export function reviewerFacts(states: readonly ReviewerState[]): string[] {
  const out: string[] = [];
  const open = states.filter((s) => s.state === 'CHANGES_REQUESTED');
  if (open.length > 0)
    out.push(
      `- Open change requests: ${open
        .map(
          (s) =>
            `\`${s.login}\`${s.custodes ? ' (an earlier automated review)' : s.maintainer ? '' : ' (not a maintainer)'}${s.commit ? ` on ${s.commit}` : ''}`,
        )
        .join(', ')}. GitHub blocks the merge until each is re-reviewed or dismissed.`,
    );
  const outside = states.filter((s) => s.state === 'APPROVED' && !s.maintainer);
  if (outside.length > 0)
    out.push(
      `- Approved by ${outside.map((s) => `\`${s.login}\``).join(', ')}, not a maintainer: it does not count towards the merge.`,
    );
  return out;
}

/** A cheat sheet file under `cheatsheets/` (what `Update_CheatSheets_Index.py` counts). */
const PUBLISHED = /^cheatsheets\/[^/]+\.md$/;

/**
 * #161 item 17: the Index.md total against current master. The script counts the sheets in
 * `cheatsheets/`, so after a merge the total is master's count plus the sheets this pull request
 * adds, minus the ones it removes. Two pull requests that each add a sheet both write the same new
 * total and merge cleanly with the wrong number (OWASP PRs 2976, 2982, 3038).
 */
export function indexCountItem(
  files: readonly { file: { filename: string; status: string }; hunks: readonly Hunk[] }[],
  masterSheets: readonly string[],
): ProcessItem | null {
  const index = files.find((f) => f.file.filename === 'Index.md');
  if (!index) return null;
  const said = addedLines(index.hunks)
    .map((l) => ({ line: l.newLine, m: /\*\*(\d{1,4})\*\*/.exec(l.text) }))
    .find((x) => x.m);
  if (!said?.m) return null;
  const onMaster = new Set(masterSheets);
  const name = (p: string) => p.slice('cheatsheets/'.length);
  const added = files.filter(
    (f) =>
      PUBLISHED.test(f.file.filename) &&
      f.file.status === 'added' &&
      !onMaster.has(name(f.file.filename)),
  ).length;
  const removed = files.filter(
    (f) =>
      PUBLISHED.test(f.file.filename) &&
      f.file.status === 'removed' &&
      onMaster.has(name(f.file.filename)),
  ).length;
  const expected = onMaster.size + added - removed;
  const n = Number(said.m[1]);
  if (n === expected) return null;
  return {
    severity: 'NIT',
    label: 'Scope & process',
    file: 'Index.md',
    ...(said.line !== undefined ? { line: said.line } : {}),
    text: `Index.md says **${n}** cheat sheets, but master has ${onMaster.size} and this pull request adds ${added}${removed ? ` and removes ${removed}` : ''}, so the regenerated index says ${expected}. Merge master and run \`cd scripts && python Update_CheatSheets_Index.py\`.`,
  };
}

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
export function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

const HEADING = /^#{1,6}\s+(.+?)\s*#*\s*$/;

export interface Removed {
  file: string;
  /** Headings removed and not added back, with their anchor. */
  headings: { text: string; anchor: string }[];
  /** Fenced code blocks removed, by their info string (`python`, or '' when none). */
  codeBlocks: string[];
}

/**
 * #161 item 22: what a pull request removes from one sheet that other text may still point to.
 * A heading counts only when no added line has the same heading (a rename keeps its anchor or is a
 * new one); a code block counts when a removed line opens a fence that no added line opens again.
 */
export function removedContent(file: string, hunks: readonly Hunk[]): Removed {
  const fence = (t: string) => /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/.exec(t);
  // Headings outside code only (`# comment` in a removed Python block is not a heading), on each
  // side of the diff: old side = context and removed lines, new side = context and added lines.
  const side = (skip: '+' | '-') => {
    const headings: { text: string; removed: boolean }[] = [];
    const blocks: string[] = [];
    for (const h of hunks) {
      let inCode = false;
      for (const l of h.lines) {
        if (l.kind === skip) continue;
        const f = fence(l.text);
        if (f) {
          if (!inCode && l.kind !== ' ') blocks.push(f[2] ?? '');
          inCode = !inCode;
          continue;
        }
        const m = inCode ? null : HEADING.exec(l.text);
        if (m?.[1]) headings.push({ text: m[1], removed: l.kind !== ' ' });
      }
    }
    return { headings, blocks };
  };
  const before = side('+');
  const after = side('-');
  const kept = new Set(after.headings.map((h) => slug(h.text)));
  const headings = before.headings
    .filter((h) => h.removed)
    .map((h) => ({ text: h.text, anchor: slug(h.text) }))
    .filter((h) => h.anchor !== '' && !kept.has(h.anchor));
  // A block removed and one of the same language added is an edit, not a removal.
  const addedBlocks = [...after.blocks];
  const codeBlocks = before.blocks.filter((lang) => {
    const i = addedBlocks.indexOf(lang);
    if (i < 0) return true;
    addedBlocks.splice(i, 1);
    return false;
  });
  return { file, headings, codeBlocks };
}

/**
 * Links in the head text (this sheet: `#anchor`; other sheets: `Name.md#anchor`) to a heading
 * this pull request removed: the pull request broke them, so each is a finding, never "existing
 * text" (OWASP PR 3056).
 */
export function brokenAnchorItems(
  removed: readonly Removed[],
  heads: ReadonlyMap<string, string>,
): ProcessItem[] {
  const out: ProcessItem[] = [];
  for (const r of removed) {
    if (r.headings.length === 0) continue;
    const base = r.file.split('/').pop() ?? r.file;
    for (const [path, text] of heads) {
      const lines = text.split('\n');
      for (const h of r.headings) {
        // Another file: the sheet name must start the link target (`(` or `/` before it), so
        // Multi_X_Cheat_Sheet.md is not X_Cheat_Sheet.md (lean review of #184).
        const at = lines.findIndex((l) =>
          path === r.file
            ? l.includes(`](#${h.anchor})`)
            : l.includes(`(${base}#${h.anchor})`) || l.includes(`/${base}#${h.anchor})`),
        );
        if (at < 0) continue;
        out.push({
          severity: 'MAJOR',
          label: 'Links & sources',
          file: path,
          line: at + 1,
          text: `This line links to \`#${inertText(h.anchor, 80)}\`, the heading "${inertText(h.text, 80).replace(/`/g, "'")}" that this pull request removes from \`${inertText(base, 120)}\`. Point it to the new place or drop the reference.`,
        });
      }
    }
  }
  return out;
}

/** Fact lines that tell the judge what the pull request removed (#161 item 22). */
export function removedFacts(removed: readonly Removed[]): string[] {
  return removed
    .filter((r) => r.headings.length > 0 || r.codeBlocks.length > 0)
    .map((r) => {
      const parts = [
        // A code span, as file names: heading text is shown in the public review (sixth security
        // review of #184).
        ...r.headings.map((h) => `heading \`${inertText(h.text, 80).replace(/`/g, "'")}\``),
        ...r.codeBlocks.map((c) => (c ? `a \`${inertText(c, 20)}\` code block` : 'a code block')),
      ];
      return `- Removed by this pull request from ${r.file}: ${parts.join(', ')}. If unchanged text still refers to them, this pull request broke that reference.`;
    });
}

/**
 * #161 item 12: template text left in the ticked "I have used AI tools" option, e.g. "the prompt
 * used is [your prompt here]". The other option's template text is not the author's (OWASP PR 3016).
 */
export function disclosurePlaceholder(body: string): boolean {
  const start = body.search(/AI Tool Usage Disclosure/i);
  if (start < 0) return false;
  const section = body.slice(start, start + 4_000);
  const ticked = section.search(/^[ \t]*[-*][ \t]*\[[xX]\][ \t]*I have used AI\b/m);
  if (ticked < 0) return false;
  const rest = section.slice(ticked);
  const end = rest.slice(1).search(/\n[ \t]*[-*][ \t]*\[[ xX]\]|\n[ \t]*\n|\n#/);
  const option = end < 0 ? rest : rest.slice(0, end + 1);
  return /\[\s*(?:your|insert|add|paste|llm)\b[^\]\n]{0,40}\]|<\s*(?:your|insert)\b[^>\n]{0,40}>/i.test(
    option,
  );
}
