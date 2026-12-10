import type { HistoryEntry } from '@custodes/schema';
import type { VerdictRow } from './store.js';
import { SUITE_OF_AGENT } from './suites.js';

/** Proposals younger than this have not had time for an outcome (ADR 0029). */
export const WINDOW_MIN_DAYS = 7;
/** Older ones are past the broker's history window. */
export const WINDOW_MAX_DAYS = 60;
/** Proposals checked per run at most, oldest first; the rest wait for next week's run. */
export const MAX_PROPOSALS = 80;

const DAY_MS = 86_400_000;

export interface Window {
  since: string;
  until: string;
}

/** Proposals from 60 to 7 days before `now`. */
export function windowOf(now: Date): Window {
  return {
    since: new Date(now.getTime() - WINDOW_MAX_DAYS * DAY_MS).toISOString(),
    until: new Date(now.getTime() - WINDOW_MIN_DAYS * DAY_MS).toISOString(),
  };
}

/** One thing another agent proposed or did on one thread. */
export interface Proposal {
  /** An audit record or approval id (uuid), or `verdict:<n>` (LessonSource.proposal). */
  id: string;
  source: 'audit' | 'approval' | 'verdict';
  agentId: string;
  suite: string;
  at: string;
  actionType: string;
  /** audit: allowed; approval: pending | approved | rejected | expired; verdict: its state. */
  status: string;
  repo: string;
  number: number;
  /** `owner/repo#n` (LessonSource.thread). */
  thread: string;
  /** The action (and verdict) as JSON: model text of the other agent, untrusted. */
  detail: string;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function threadOf(repo: string, number: number): string {
  return `${repo}#${String(number)}`;
}

function inWindow(at: string, w: Window): boolean {
  const t = Date.parse(at);
  return Number.isFinite(t) && t >= Date.parse(w.since) && t <= Date.parse(w.until);
}

/** The issue or pull request an action targets, if it targets one. */
function targetOf(action: unknown): { repo: string; number: number } | null {
  // A bundle approval (ADR 0019) is a list of actions on one issue: its first names the target.
  if (Array.isArray(action)) return targetOf(action[0]);
  if (typeof action !== 'object' || action === null) return null;
  const a = action as { repo?: unknown; issue?: unknown; pull?: unknown };
  const number = typeof a.issue === 'number' ? a.issue : a.pull;
  if (typeof a.repo !== 'string' || !REPO.test(a.repo)) return null;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return null;
  return { repo: a.repo, number };
}

/**
 * Proposals from the broker's history: executed actions (`audit`, allowed) and every approval
 * request, of the agents self-improvement covers, inside the window. Denied and halted records did
 * nothing on GitHub, so they have no outcome to compare.
 */
export function proposalsFromHistory(entries: readonly HistoryEntry[], w: Window): Proposal[] {
  const out: Proposal[] = [];
  for (const e of entries) {
    const suite = Object.hasOwn(SUITE_OF_AGENT, e.agentId) ? SUITE_OF_AGENT[e.agentId] : undefined;
    if (suite === undefined || !inWindow(e.at, w)) continue;
    if (e.kind === 'audit' && e.status !== 'allowed') continue;
    const target = targetOf(e.action);
    if (target === null) continue;
    out.push({
      id: e.id,
      source: e.kind,
      agentId: e.agentId,
      suite,
      at: e.at,
      actionType: e.actionType,
      status: e.status,
      ...target,
      thread: threadOf(target.repo, target.number),
      detail: JSON.stringify(e.action),
    });
  }
  return out;
}

/** Proposals from backlog-review's verdicts in D1, one per verdict (its state and its actions). */
export function proposalsFromVerdicts(rows: readonly VerdictRow[], w: Window): Proposal[] {
  const out: Proposal[] = [];
  for (const r of rows) {
    if (!REPO.test(r.repo) || !Number.isInteger(r.issue) || r.issue <= 0) continue;
    if (!inWindow(r.at, w)) continue;
    let actions: unknown = [];
    try {
      actions = JSON.parse(r.actions ?? '[]');
    } catch {
      // A broken row still carries its state.
    }
    out.push({
      id: `verdict:${String(r.id)}`,
      source: 'verdict',
      agentId: 'backlog-review',
      suite: 'backlog-review',
      at: r.at,
      actionType: 'verdict',
      status: r.state ?? 'unknown',
      repo: r.repo,
      number: r.issue,
      thread: threadOf(r.repo, r.issue),
      detail: JSON.stringify({
        state: r.state,
        confidence: r.confidence,
        needsHuman: r.needs_human === 1,
        reason: r.reason,
        actions,
      }),
    });
  }
  return out;
}

/**
 * Proposal ids already cited in a `cases-lessons.yaml` (`source.proposal`): a lesson is taught once
 * (no state of the agent's own; ADR 0029). Read from the text, whichever YAML style the file uses.
 */
export function citedProposalIds(casesLessons: readonly (string | null)[]): Set<string> {
  const out = new Set<string>();
  const re = /["']?proposal["']?\s*:\s*["']?([0-9a-f-]{36}|verdict:\d{1,12})\b/g;
  for (const text of casesLessons) {
    if (text === null) continue;
    for (const m of text.matchAll(re)) if (m[1] !== undefined) out.add(m[1]);
  }
  return out;
}

/** The proposals to check this run: not cited before, oldest first, at most MAX_PROPOSALS. */
export function selectProposals(all: readonly Proposal[], cited: ReadonlySet<string>): Proposal[] {
  const seen = new Set<string>();
  return all
    .filter((p) => !cited.has(p.id) && !seen.has(p.id) && seen.add(p.id))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1))
    .slice(0, MAX_PROPOSALS);
}
