import { redact } from '@custodes/core';
import type { Outcome } from '@custodes/llm';
import type { BacklogVerdict, ProposalTarget } from '@custodes/schema';
import type { LastVerdict } from './selector.js';

/** Rows older than this are deleted on every run (threat model backlog-review, I1). */
export const VERDICT_RETENTION_MS = 90 * 24 * 3_600_000;
/** Model text kept per verdict: `Proposal.reason` is at most 2,000 characters already. */
const REASON_CAP = 2_000;
/** A comment body or label list in an action, as stored: bounded like the broker's own limits. */
const ACTION_CAP = 70_000;

/** Verdicts newer than this count as waiting in the digest: the 72-hour re-review plus a run. */
export const WAITING_WINDOW_MS = 73 * 3_600_000;

/** One HOTL action as the summary e-mail reads it (D1 text: untrusted, rendered inert). */
export interface HotlRow {
  verdict_id: number;
  position: number;
  issue: number;
  at: string;
  reason: string;
  /** The BrokerAction as JSON. */
  action: string;
  /** The broker's answer: `ok` or its denial code, `halted`, `not run`, `error`. */
  detail: string;
}

/** One child's result, as the runtime host reports it through its child hook. */
export type ChildResult = { rootRunId: string; runId: string; target: ProposalTarget } & (
  | { ok: true; output: BacklogVerdict; outcomes: Outcome[]; halted?: boolean }
  | { ok: false; stop: string; rounds: number }
);

/**
 * backlog-review's digest in D1 (`custodes-backlog`, #132 v1). Only this Worker writes it; the
 * operator reads it through the Cloudflare API. Append-only apart from the 90-day prune.
 */
export class VerdictStore {
  constructor(private readonly db: D1Database) {}

  /**
   * The newest row per issue of `repo`. A stopped child counts too: the issue then waits for a
   * change or 72 hours like a verdict, so one thread too long for the per-child budget cannot come
   * first every hour and take the day's budget (lean review of #168, 3).
   */
  async lastVerdicts(repo: string): Promise<Map<number, LastVerdict>> {
    // SQLite returns the bare columns of the row that holds MAX(at).
    const { results } = await this.db
      .prepare(
        `SELECT issue, issue_updated_at, MAX(at) AS at FROM verdicts
         WHERE repo = ? GROUP BY issue`,
      )
      .bind(repo)
      .all<{ issue: number; issue_updated_at: string; at: string }>();
    return new Map(results.map((r) => [r.issue, { issueUpdatedAt: r.issue_updated_at, at: r.at }]));
  }

  /** Records one child's verdict and its routed actions in one batch (one transaction). */
  async record(
    r: ChildResult,
    ctx: { issueUpdatedAt: string; agentVersion: string; now: Date },
  ): Promise<void> {
    const base = [
      r.target.repo,
      r.target.number,
      ctx.issueUpdatedAt,
      ctx.now.toISOString(),
      r.rootRunId,
      r.runId,
      ctx.agentVersion,
    ];
    if (!r.ok) {
      await this.db
        .prepare(
          `INSERT INTO verdicts (repo, issue, issue_updated_at, at, root_run_id, run_id, agent_version, status, stop)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'stopped', ?)`,
        )
        .bind(...base, r.stop.slice(0, 40))
        .run();
      return;
    }
    const v = r.output;
    // A child's run id is unique: its actions find their verdict by it, inside the same batch.
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO verdicts (repo, issue, issue_updated_at, at, root_run_id, run_id, agent_version,
             status, state, confidence, uncertain_because, needs_human, evidence, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          ...base,
          v.state,
          v.confidence,
          JSON.stringify(v.uncertainBecause),
          v.needsHuman ? 1 : 0,
          JSON.stringify(v.evidence),
          redact(v.reason).slice(0, REASON_CAP),
        ),
      ...r.outcomes.map((o, position) =>
        this.db
          .prepare(
            `INSERT INTO verdict_actions (verdict_id, position, action, route, live, detail)
             VALUES ((SELECT id FROM verdicts WHERE run_id = ?), ?, ?, ?, ?, ?)`,
          )
          .bind(
            r.runId,
            position,
            redact(JSON.stringify(o.brokerAction)).slice(0, ACTION_CAP),
            // No migration for deferring (ADR 0032): route `drop`, detail `deferred:<reason>`.
            o.route === 'defer' ? 'drop' : o.route,
            o.live ?? null,
            o.detail.slice(0, 200),
          ),
      ),
    ]);
  }

  /**
   * HOTL actions (route `act`) of `repo` not yet in a sent summary e-mail, oldest first, with what
   * the e-mail shows: the item, the action, the broker's answer and the model's reason.
   */
  async unreportedHotl(repo: string, limit = 100): Promise<HotlRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT a.verdict_id, a.position, v.issue, v.at, v.reason, a.action, a.detail
         FROM verdict_actions a JOIN verdicts v ON v.id = a.verdict_id
         WHERE v.repo = ? AND a.route = 'act' AND a.reported_at IS NULL
         ORDER BY v.at, a.verdict_id, a.position LIMIT ?`,
      )
      .bind(repo, limit)
      .all<HotlRow>();
    return results;
  }

  /** Marks these actions as reported (after the e-mail that listed them was sent). */
  async markReported(rows: readonly HotlRow[], stamp: string): Promise<void> {
    if (rows.length === 0) return;
    await this.db.batch(
      rows.map((r) =>
        this.db
          .prepare(
            'UPDATE verdict_actions SET reported_at = ? WHERE verdict_id = ? AND position = ?',
          )
          .bind(stamp, r.verdict_id, r.position),
      ),
    );
  }

  /**
   * Proposals waiting in the digest, counted by state: items whose newest verdict has a digest
   * action. Only verdicts from the last WAITING_WINDOW_MS: an open item is reviewed again within
   * 72 hours, so an older newest verdict belongs to an item that was closed since.
   * shortcut: an item stays counted until it is reviewed again, even when the operator already
   * acted on it; its next review (the change makes it due within the hour) replaces the verdict.
   */
  async waitingByState(repo: string, now: Date): Promise<Record<string, number>> {
    const since = new Date(now.getTime() - WAITING_WINDOW_MS).toISOString();
    const { results } = await this.db
      .prepare(
        `SELECT v.state AS state, COUNT(*) AS n FROM verdicts v
         WHERE v.repo = ? AND v.status = 'ok' AND v.at >= ?
           AND v.at = (SELECT MAX(w.at) FROM verdicts w WHERE w.repo = v.repo AND w.issue = v.issue)
           AND EXISTS (SELECT 1 FROM verdict_actions a WHERE a.verdict_id = v.id AND a.route = 'digest')
         GROUP BY v.state`,
      )
      .bind(repo, since)
      .all<{ state: string | null; n: number }>();
    return Object.fromEntries(results.map((r) => [r.state ?? 'unknown', r.n]));
  }

  /**
   * Items of `repo` where a HOTL action of `type` was attempted since `since`, whatever the broker
   * answered (an error may follow a write): the cooldowns, whatever the model says (enforced in
   * code). Except a full-review label add the broker refused before running it (`policy_denied`):
   * that one comes back at the 72-hour re-review (`capRefusedLabelAdd`, ADR 0030); and a write the
   * supervisor held (`supervisor_hold`, ADR 0031), which never reached the broker.
   */
  async recentHotl(
    repo: string,
    since: Date,
    type: 'issue.comment' | 'issue.label.remove' | 'issue.label.add',
  ): Promise<Set<number>> {
    const { results } = await this.db
      .prepare(
        `SELECT DISTINCT v.issue AS issue FROM verdict_actions a JOIN verdicts v ON v.id = a.verdict_id
         WHERE v.repo = ? AND v.at >= ? AND a.route = 'act'
           AND json_extract(a.action, '$.type') = ?
           AND a.detail <> 'supervisor_hold'
           AND NOT (json_extract(a.action, '$.type') = 'issue.label.add' AND a.detail = 'policy_denied')`,
      )
      .bind(repo, since.toISOString(), type)
      .all<{ issue: number }>();
    return new Set(results.map((r) => r.issue));
  }

  /**
   * A deferred action that ran later (ADR 0032): its row becomes the HOTL write it is (route
   * `act`, the broker's answer), so the summary e-mail and the cooldowns see it. After a write the
   * verdict keeps the time after it, like any HOTL write (self-trigger fix).
   */
  async replayed(
    runId: string,
    position: number,
    detail: string,
    wroteAt: string | undefined,
  ): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE verdict_actions SET route = 'act', detail = ?
           WHERE verdict_id = (SELECT id FROM verdicts WHERE run_id = ?) AND position = ?`,
        )
        .bind(detail.slice(0, 200), runId, position),
      ...(wroteAt !== undefined
        ? [
            this.db
              .prepare('UPDATE verdicts SET issue_updated_at = ? WHERE run_id = ?')
              .bind(wroteAt, runId),
          ]
        : []),
    ]);
  }

  /** Deletes verdicts older than 90 days and their actions. */
  async prune(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - VERDICT_RETENTION_MS).toISOString();
    await this.db.batch([
      this.db
        .prepare(
          'DELETE FROM verdict_actions WHERE verdict_id IN (SELECT id FROM verdicts WHERE at < ?)',
        )
        .bind(cutoff),
      this.db.prepare('DELETE FROM verdicts WHERE at < ?').bind(cutoff),
    ]);
  }
}
