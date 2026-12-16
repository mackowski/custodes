import { DEFER_MAX_MS, type HotlClass, type DeferReason } from './hotl.js';

/** The Agents SDK's tagged SQL on the Durable Object's own SQLite. */
export type SqlTag = <T = Record<string, string | number | boolean | null>>(
  strings: TemplateStringsArray,
  ...values: (string | number | boolean | null)[]
) => T[];

/** One deferred HOTL action (ADR 0033), as kept in the Durable Object. */
export interface DeferredRow {
  id: number;
  issue: number;
  kind: 'issue' | 'pull';
  /** The child run that proposed it: its D1 verdict's `run_id`. */
  run_id: string;
  /** Its position in that verdict's D1 actions (`verdict_actions.position`). */
  position: number;
  /** The BrokerAction as JSON (model text: untrusted, parsed again before a replay). */
  action: string;
  hotl_class: HotlClass;
  reason: DeferReason;
  retry_after: string;
  /** When it was first deferred: after DEFER_MAX_MS it is listed under "Needs a look". */
  first_at: string;
  /** The item's `updated_at` as D1 recorded it with the verdict: a later one means it changed. */
  item_updated_at: string;
  /** The model that drafted it, for the broker's `llm` disclosure; '' when unknown. */
  model: string;
  /** 1: listed under "Needs a look"; 2: a sent e-mail listed it. Neither is tried again. */
  needs_look: number;
}

export type NewDeferred = Omit<DeferredRow, 'id' | 'needs_look'>;

/** Rows are kept at most this long, like the D1 verdicts (threat model backlog-review, I1). */
const KEEP_MS = 90 * 24 * 3_600_000;

/**
 * backlog-review's deferred HOTL actions (ADR 0033) in its Durable Object's SQLite: no D1
 * migration (D1 keeps such an action as route `drop` with detail `deferred:<reason>`). Only the
 * newest verdict of an item keeps rows: a new verdict replaces them.
 */
export class DeferredStore {
  constructor(private readonly sql: SqlTag) {
    this.sql`CREATE TABLE IF NOT EXISTS deferred_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, issue INTEGER NOT NULL, kind TEXT NOT NULL,
      run_id TEXT NOT NULL, position INTEGER NOT NULL, action TEXT NOT NULL,
      hotl_class TEXT NOT NULL, reason TEXT NOT NULL, retry_after TEXT NOT NULL,
      first_at TEXT NOT NULL, item_updated_at TEXT NOT NULL, model TEXT NOT NULL,
      needs_look INTEGER NOT NULL DEFAULT 0)`;
  }

  /**
   * The item's new verdict replaces whatever it had deferred. An action of a class that was
   * already deferred keeps its first date, so re-reviews do not keep it from "Needs a look".
   */
  replaceFor(issue: number, rows: readonly NewDeferred[]): void {
    const first = new Map(
      this.sql<{
        hotl_class: string;
        first_at: string;
      }>`SELECT hotl_class, MIN(first_at) AS first_at
        FROM deferred_actions WHERE issue = ${issue} GROUP BY hotl_class`.map(
        (r) => [r.hotl_class, r.first_at] as const,
      ),
    );
    this.sql`DELETE FROM deferred_actions WHERE issue = ${issue}`;
    for (const row of rows) {
      const r = { ...row, first_at: first.get(row.hotl_class) ?? row.first_at };
      const look = Date.parse(row.first_at) - Date.parse(r.first_at) >= DEFER_MAX_MS ? 1 : 0;
      this.sql`INSERT INTO deferred_actions (issue, kind, run_id, position, action, hotl_class,
          reason, retry_after, first_at, item_updated_at, model, needs_look)
        VALUES (${r.issue}, ${r.kind}, ${r.run_id}, ${r.position}, ${r.action}, ${r.hotl_class},
          ${r.reason}, ${r.retry_after}, ${r.first_at}, ${r.item_updated_at}, ${r.model}, ${look})`;
    }
  }

  /** Rows due for a try, oldest first; those already under "Needs a look" are not tried again. */
  due(now: Date): DeferredRow[] {
    return this.sql<DeferredRow>`SELECT * FROM deferred_actions
      WHERE needs_look = 0 AND retry_after <= ${now.toISOString()} ORDER BY first_at, id`;
  }

  reschedule(id: number, reason: DeferReason, retryAfter: Date): void {
    this
      .sql`UPDATE deferred_actions SET reason = ${reason}, retry_after = ${retryAfter.toISOString()}
      WHERE id = ${id}`;
  }

  /** After a replayed write on `issue`: its other rows read the write's time as unchanged. */
  wroteOn(issue: number, at: string): void {
    this.sql`UPDATE deferred_actions SET item_updated_at = ${at} WHERE issue = ${issue}`;
  }

  markNeedsLook(id: number): void {
    this.sql`UPDATE deferred_actions SET needs_look = 1 WHERE id = ${id}`;
  }

  /** A "Needs a look" row a sent e-mail listed: not listed again, not tried again (2). */
  markLookReported(ids: readonly number[]): void {
    for (const id of ids) this.sql`UPDATE deferred_actions SET needs_look = 2 WHERE id = ${id}`;
  }

  remove(id: number): void {
    this.sql`DELETE FROM deferred_actions WHERE id = ${id}`;
  }

  /** Every row, for the summary e-mail and tests. */
  all(): DeferredRow[] {
    return this.sql<DeferredRow>`SELECT * FROM deferred_actions ORDER BY first_at, id`;
  }

  prune(now: Date): void {
    const cutoff = new Date(now.getTime() - KEEP_MS).toISOString();
    this.sql`DELETE FROM deferred_actions WHERE first_at < ${cutoff}`;
  }
}
