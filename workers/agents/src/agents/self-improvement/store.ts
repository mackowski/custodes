/** One backlog-review verdict with its routed actions, as self-improvement reads it. */
export interface VerdictRow {
  id: number;
  repo: string;
  issue: number;
  at: string;
  state: string | null;
  confidence: string | null;
  needs_human: number;
  /** backlog-review's model text (capped, redacted): untrusted. */
  reason: string;
  /** JSON array of {action, route, live}; `action` is the BrokerAction JSON (model output). */
  actions: string | null;
}

/** Verdicts read per run at most. */
export const MAX_VERDICTS = 200;

/**
 * backlog-review's digest (D1 `custodes-backlog`), read by self-improvement (#133). D1 has no
 * read-only binding, so read-only is enforced here: this is the only code that touches the binding,
 * it accepts a single SELECT statement and nothing else, and a unit test checks that this file holds
 * no write statement. The digest stays written only by custodes-backlog-review.
 */
export class ReadOnlyBacklog {
  constructor(private readonly db: D1Database) {}

  private select<T>(sql: string, ...binds: (string | number)[]): Promise<D1Result<T>> {
    if (!/^\s*SELECT\s/i.test(sql) || sql.includes(';'))
      throw new Error('ReadOnlyBacklog runs one SELECT statement only');
    return this.db
      .prepare(sql)
      .bind(...binds)
      .all<T>();
  }

  /**
   * Verdicts (not stopped children) recorded between `since` and `until`, newest first (the agent
   * keeps the latest per issue). `action` is stored as JSON text: `json()` nests it as an object,
   * not as a string inside the string.
   */
  async verdicts(since: string, until: string): Promise<VerdictRow[]> {
    const { results } = await this.select<VerdictRow>(
      `SELECT v.id, v.repo, v.issue, v.at, v.state, v.confidence, v.needs_human, v.reason,
         (SELECT json_group_array(
                   json_object('action', json(a.action), 'route', a.route, 'live', a.live))
            FROM verdict_actions a WHERE a.verdict_id = v.id) AS actions
       FROM verdicts v
       WHERE v.status = 'ok' AND v.at >= ? AND v.at <= ?
       ORDER BY v.at DESC LIMIT ?`,
      since,
      until,
      MAX_VERDICTS,
    );
    return results;
  }
}
