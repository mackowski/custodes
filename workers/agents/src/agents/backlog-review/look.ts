import { approvedAtHead, changesNonMarkdown, readAllPages, runsHeldAt } from '@custodes/core';
import type { ReadFn } from '@custodes/llm';
import type { ByHand, ProposalTarget } from '@custodes/schema';
import type { SqlTag } from './deferred.js';

/**
 * Why a verdict is listed under "Needs a look" in the summary e-mail (ADR 0033), an enum only:
 * - `no_proposal`: it needs a human (or is `ready_to_merge`) but nothing was proposed that
 *   survived the checks (every action dropped, or none);
 * - `by_hand:<reason>`: the model named a by-hand move (`ByHand`) and the broker's reads confirm it;
 * - `by_hand_unconfirmed`: the model named one the reads do not confirm (or could not be read).
 */
export const LOOK_WHY = [
  'no_proposal',
  'by_hand:ci_not_markdown',
  'by_hand:already_approved',
  'by_hand_unconfirmed',
] as const;
export type LookWhy = (typeof LOOK_WHY)[number];

/** One verdict under "Needs a look", as kept in the Durable Object. */
export interface LookRow {
  run_id: string;
  issue: number;
  kind: 'issue' | 'pull';
  why: LookWhy;
  at: string;
  reported_at: string | null;
}

/** Rows are kept at most this long, like the D1 verdicts (threat model backlog-review, I1). */
const KEEP_MS = 90 * 24 * 3_600_000;

/**
 * backlog-review's verdicts that need a look but carry no approval (ADR 0033), in its Durable
 * Object's SQLite: ids and enums only, no model text. Each is listed in one e-mail (`reported_at`).
 * A newer verdict on the same item replaces an unreported row.
 */
export class LookStore {
  constructor(private readonly sql: SqlTag) {
    this.sql`CREATE TABLE IF NOT EXISTS look_items (
      run_id TEXT PRIMARY KEY, issue INTEGER NOT NULL, kind TEXT NOT NULL, why TEXT NOT NULL,
      at TEXT NOT NULL, reported_at TEXT)`;
  }

  add(row: Omit<LookRow, 'reported_at'>): void {
    this.sql`DELETE FROM look_items WHERE issue = ${row.issue} AND reported_at IS NULL`;
    this.sql`INSERT OR REPLACE INTO look_items (run_id, issue, kind, why, at, reported_at)
      VALUES (${row.run_id}, ${row.issue}, ${row.kind}, ${row.why}, ${row.at}, NULL)`;
  }

  /** Rows no sent e-mail listed yet, oldest first. */
  unreported(): LookRow[] {
    return this
      .sql<LookRow>`SELECT * FROM look_items WHERE reported_at IS NULL ORDER BY at, run_id`;
  }

  markReported(runIds: readonly string[], stamp: string): void {
    for (const id of runIds)
      this.sql`UPDATE look_items SET reported_at = ${stamp} WHERE run_id = ${id}`;
  }

  prune(now: Date): void {
    const cutoff = new Date(now.getTime() - KEEP_MS).toISOString();
    this.sql`DELETE FROM look_items WHERE at < ${cutoff}`;
  }
}

/**
 * Whether the broker's reads confirm a by-hand reason (ADR 0033), now:
 * - `ci_not_markdown`: a pull request with runs held at its head and a changed file that is not
 *   Markdown (what `pr.ci.approve` would be refused for);
 * - `already_approved`: a pull request the operator approved at its head.
 * A failed read confirms nothing.
 */
export async function byHandConfirmed(
  reason: ByHand,
  target: ProposalTarget,
  read: (req: Parameters<ReadFn>[1]) => ReturnType<ReadFn>,
  operatorLogin: string,
): Promise<boolean> {
  if (target.kind !== 'pull') return false;
  const { repo, number } = target;
  const pull = await read({ repo, resource: 'pull', number, query: {} });
  const head = pull.ok ? (pull.data as { head?: { sha?: unknown } } | null)?.head?.sha : undefined;
  if (typeof head !== 'string') return false;
  if (reason === 'ci_not_markdown') {
    const runs = await read({ repo, resource: 'pull_runs', number, query: {} });
    const list = runs.ok ? (runs.data as { workflow_runs?: unknown } | null)?.workflow_runs : null;
    if (!Array.isArray(list) || !runsHeldAt(list, head)) return false;
    const files = await readAllPages((page) =>
      read({ repo, resource: 'pull_files', number, query: { per_page: 100, page } }),
    );
    return files.ok && changesNonMarkdown(files.items);
  }
  const reviews = await readAllPages((page) =>
    read({ repo, resource: 'pull_reviews', number, query: { per_page: 100, page } }),
  );
  return reviews.ok && approvedAtHead(reviews.items, operatorLogin, head);
}
