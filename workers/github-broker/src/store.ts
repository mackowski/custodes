import type {
  ApprovalBundle,
  ApprovalRequest,
  Attestation,
  BrokerRequest,
  WrongVerdict,
  WrongVerdictRecord,
} from '@custodes/schema';
import {
  Attestation as AttestationSchema,
  BrokerRequest as BrokerRequestSchema,
  numberOf,
} from '@custodes/schema';

export class AuditStore {
  constructor(private readonly db: D1Database) {}

  async insert(att: Attestation): Promise<void> {
    const r = att.record;
    await this.db
      .prepare(
        `INSERT INTO audit (id, ts, agent_id, agent_version, run_id, decision, action_type, repo, action_hash, key_id, record_json, signature)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
      )
      .bind(
        r.id,
        r.ts,
        r.agentId,
        r.agentVersion,
        r.runId,
        r.decision,
        r.action.type,
        r.action.repo,
        r.actionHash,
        att.keyId,
        JSON.stringify(r),
        att.signature,
      )
      .run();
  }

  async get(id: string): Promise<Attestation | null> {
    const row = await this.db
      .prepare('SELECT record_json, key_id, signature FROM audit WHERE id = ?1')
      .bind(id)
      .first<{ record_json: string; key_id: string; signature: string }>();
    if (!row) return null;
    return AttestationSchema.parse({
      record: JSON.parse(row.record_json) as unknown,
      keyId: row.key_id,
      signature: row.signature,
    });
  }

  /** A page size from a query string: 1 to 200, else 50. SQLite reads a negative LIMIT as "all". */
  static listLimit(raw: string | undefined): number {
    const n = Number(raw ?? 50);
    return Number.isInteger(n) && n > 0 ? Math.min(n, 200) : 50;
  }

  async list(agentId: string | undefined, limit: number): Promise<Attestation[]> {
    const stmt = agentId
      ? this.db
          .prepare(
            'SELECT record_json, key_id, signature FROM audit WHERE agent_id = ?1 ORDER BY ts DESC LIMIT ?2',
          )
          .bind(agentId, limit)
      : this.db
          .prepare('SELECT record_json, key_id, signature FROM audit ORDER BY ts DESC LIMIT ?1')
          .bind(limit);
    const { results } = await stmt.all<{
      record_json: string;
      key_id: string;
      signature: string;
    }>();
    return results.map((row) =>
      AttestationSchema.parse({
        record: JSON.parse(row.record_json) as unknown,
        keyId: row.key_id,
        signature: row.signature,
      }),
    );
  }

  /**
   * What the hourly rate limit counts for an agent on a repository. One definition of the window:
   * `act()` and the bundle pre-check must agree, or a bundle passes the check and stops half-way.
   */
  usedThisHour(agentId: string, repo: string, now: Date): Promise<number> {
    return this.countAllowedSince(agentId, repo, new Date(now.getTime() - 3_600_000).toISOString());
  }

  /**
   * Side effects attempted on one repository: allowed ones plus those whose execution started and
   * then failed. Per repository, so test runs on a sandbox never use up a real repository's budget.
   */
  async countAllowedSince(agentId: string, repo: string, sinceIso: string): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM audit WHERE agent_id = ?1 AND repo = ?2 AND ts >= ?3
          AND (decision = 'allowed' OR (decision = 'denied'
            AND substr(json_extract(record_json, '$.reason'), 1, ?4) = ?5))`,
      )
      .bind(agentId, repo, sinceIso, EXECUTION_FAILED.length, EXECUTION_FAILED)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /**
   * Actions of these types by an agent on a repository since a time, counted like the hourly limit
   * (allowed, or started and failed); on one issue or pull request number when `issue` is given.
   * For the HOTL class limits (`hotl.ts`). `directOnly` leaves out records that ran behind an
   * approval (their record carries `approvalId`), for the HOTL daily caps (ADR 0033). `label`
   * counts only records whose action's labels include it (case-insensitive), for the label
   * cooldowns.
   */
  async countActionsSince(
    agentId: string,
    repo: string,
    types: readonly string[],
    sinceIso: string,
    issue?: number,
    opts: { directOnly?: boolean; label?: string } = {},
  ): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM audit WHERE agent_id = ?1 AND repo = ?2 AND ts >= ?3
          AND action_type IN (SELECT value FROM json_each(?4))
          AND (?5 IS NULL OR json_extract(record_json, '$.action.issue') = ?5)
          AND (?8 = 0 OR json_extract(record_json, '$.approvalId') IS NULL)
          AND (?9 IS NULL OR EXISTS (SELECT 1 FROM json_each(record_json, '$.action.labels')
            WHERE lower(value) = lower(?9)))
          AND (decision = 'allowed' OR (decision = 'denied'
            AND substr(json_extract(record_json, '$.reason'), 1, ?6) = ?7))`,
      )
      .bind(
        agentId,
        repo,
        sinceIso,
        JSON.stringify(types),
        issue ?? null,
        EXECUTION_FAILED.length,
        EXECUTION_FAILED,
        opts.directOnly === true ? 1 : 0,
        opts.label ?? null,
      )
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /**
   * Adds of one label by an agent on a repository since a time, counted like the hourly limit
   * (allowed, or started and failed). For the trigger-label daily cap (ADR 0024).
   */
  async countLabelAddsSince(
    agentId: string,
    repo: string,
    label: string,
    sinceIso: string,
  ): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM audit, json_each(json_extract(audit.record_json, '$.action.labels')) AS l
          WHERE audit.agent_id = ?1 AND audit.repo = ?2 AND audit.ts >= ?3
          AND audit.action_type = 'issue.label.add' AND lower(l.value) = lower(?4)
          AND (audit.decision = 'allowed' OR (audit.decision = 'denied'
            AND substr(json_extract(audit.record_json, '$.reason'), 1, ?5) = ?6))`,
      )
      .bind(agentId, repo, sinceIso, label, EXECUTION_FAILED.length, EXECUTION_FAILED)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }
}

/** Reason prefix for an action whose GitHub execution started and failed (possibly half done). */
export const EXECUTION_FAILED = 'execution failed: ';

interface ApprovalRow {
  id: string;
  agent_id: string;
  run_id: string;
  action_hash: string;
  request_json: string;
  status: ApprovalRequest['status'];
  created_at: string;
  expires_at: string;
  decided_by: string | null;
  decided_at: string | null;
  consumed_at: string | null;
}

export class ApprovalStore {
  constructor(private readonly db: D1Database) {}

  async create(
    req: BrokerRequest,
    rationale: string,
    actionHash: string,
    ttlSeconds: number,
    now = new Date(),
    /** A bundle (ADR 0019): `req.action` is then its first action, `actionHash` the bundle's. */
    bundle?: ApprovalBundle,
  ): Promise<ApprovalRequest> {
    const approval: ApprovalRequest = {
      ...(bundle !== undefined ? { bundle } : {}),
      id: crypto.randomUUID(),
      agentId: req.agentId,
      runId: req.runId,
      action: req.action,
      rationale,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
      status: 'pending',
    };
    await this.db
      .prepare(
        `INSERT INTO approvals (id, agent_id, run_id, action_hash, request_json, status, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7)`,
      )
      .bind(
        approval.id,
        approval.agentId,
        approval.runId,
        actionHash,
        // The full request rides along so the broker can run exactly it once approved.
        JSON.stringify({ ...approval, request: req }),
        approval.createdAt,
        approval.expiresAt,
      )
      .run();
    return approval;
  }

  async get(
    id: string,
  ): Promise<(ApprovalRequest & { actionHash: string; consumedAt: string | null }) | null> {
    const row = await this.db
      .prepare('SELECT * FROM approvals WHERE id = ?1')
      .bind(id)
      .first<ApprovalRow>();
    return row ? toApproval(row) : null;
  }

  /** The request an approval was created for, to run once it is approved. */
  async requestOf(id: string): Promise<BrokerRequest | null> {
    const row = await this.db
      .prepare('SELECT request_json FROM approvals WHERE id = ?1')
      .bind(id)
      .first<{ request_json: string }>();
    if (!row) return null;
    const parsed = BrokerRequestSchema.safeParse(
      (JSON.parse(row.request_json) as { request?: unknown }).request,
    );
    return parsed.success ? parsed.data : null;
  }

  /** Requests that can still be decided: pending and not expired, like `countPending`. */
  async listPending(limit: number, now = new Date()): Promise<ApprovalRequest[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM approvals WHERE status = 'pending' AND expires_at > ?2
         ORDER BY created_at DESC LIMIT ?1`,
      )
      .bind(limit, now.toISOString())
      .all<ApprovalRow>();
    return results.map(toApproval);
  }

  /**
   * Records a human decision. Only pending, unexpired requests can be decided. A rejection may
   * carry a "Wrong verdict" (ADR 0033): stored in the record's JSON in the same update, so it
   * needs no migration and `/v1/history` reads it with the record.
   */
  async decide(
    id: string,
    decision: 'approved' | 'rejected',
    by: string,
    now = new Date(),
    feedback?: WrongVerdict,
  ): Promise<'ok' | 'not_found' | 'not_pending' | 'expired'> {
    const cur = await this.get(id);
    if (!cur) return 'not_found';
    if (cur.status !== 'pending') return 'not_pending';
    if (new Date(cur.expiresAt) < now) {
      await this.db
        .prepare(`UPDATE approvals SET status = 'expired' WHERE id = ?1 AND status = 'pending'`)
        .bind(id)
        .run();
      return 'expired';
    }
    const record: WrongVerdictRecord | null =
      decision === 'rejected' && feedback !== undefined
        ? { ...feedback, at: now.toISOString() }
        : null;
    const res = await this.db
      .prepare(
        `UPDATE approvals SET status = ?2, decided_by = ?3, decided_at = ?4,
           request_json = CASE WHEN ?5 IS NULL THEN request_json
             ELSE json_set(request_json, '$.feedback', json(?5)) END
         WHERE id = ?1 AND status = 'pending'`,
      )
      .bind(id, decision, by, now.toISOString(), record === null ? null : JSON.stringify(record))
      .run();
    // Lost a race with another click (approve against reject): the other decision stands.
    return res.meta.changes === 1 ? 'ok' : 'not_pending';
  }

  /**
   * Rejects this agent's pending requests for the same pull request or issue (`superseded`).
   * Returns how many were replaced.
   */
  async supersedePending(
    agentId: string,
    target: { repo: string; number: number },
    keepId: string,
    now = new Date(),
  ): Promise<number> {
    const { results } = await this.db
      .prepare(
        `SELECT id, request_json FROM approvals WHERE agent_id = ?1 AND status = 'pending' AND expires_at > ?2 AND id != ?3`,
      )
      .bind(agentId, now.toISOString(), keepId)
      .all<{ id: string; request_json: string }>();
    let n = 0;
    for (const row of results) {
      const a = (JSON.parse(row.request_json) as ApprovalRequest).action;
      const num = numberOf(a);
      if (a.repo !== target.repo || num !== target.number) continue;
      const res = await this.db
        .prepare(
          `UPDATE approvals SET status = 'rejected', decided_by = 'superseded', decided_at = ?2 WHERE id = ?1 AND status = 'pending'`,
        )
        .bind(row.id, now.toISOString())
        .run();
      n += res.meta.changes;
    }
    return n;
  }

  /**
   * Records one bundle ask (ADR 0019) and returns how many this agent made in the hour up to `now`,
   * this one included. Called before any read, so refused asks count too.
   */
  async recordBundleAsk(agentId: string, now: Date): Promise<number> {
    const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
    const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
    await this.db.prepare('DELETE FROM bundle_asks WHERE at < ?1').bind(dayAgo).run();
    await this.db
      .prepare('INSERT INTO bundle_asks (agent_id, at) VALUES (?1, ?2)')
      .bind(agentId, now.toISOString())
      .run();
    const row = await this.db
      .prepare(
        'SELECT COUNT(*) AS n FROM bundle_asks WHERE agent_id = ?1 AND at >= ?2 AND at <= ?3',
      )
      .bind(agentId, hourAgo, now.toISOString())
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** Pending, unexpired approval requests of one agent. */
  async countPending(agentId: string, now = new Date()): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM approvals WHERE agent_id = ?1 AND status = 'pending' AND expires_at > ?2`,
      )
      .bind(agentId, now.toISOString())
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** Marks an approved request as used so it cannot authorise a second action. */
  async consume(id: string, now = new Date()): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE approvals SET consumed_at = ?2 WHERE id = ?1 AND status = 'approved' AND consumed_at IS NULL`,
      )
      .bind(id, now.toISOString())
      .run();
    return res.meta.changes === 1;
  }
}

function toApproval(
  row: ApprovalRow,
): ApprovalRequest & { actionHash: string; consumedAt: string | null } {
  const { request: _request, ...base } = JSON.parse(row.request_json) as ApprovalRequest & {
    request?: unknown;
  };
  return {
    ...base,
    status: row.status,
    ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
    ...(row.decided_at ? { decidedAt: row.decided_at } : {}),
    actionHash: row.action_hash,
    consumedAt: row.consumed_at,
  };
}

/** Nonces of agent-signed requests (ADR 0018): each is accepted once. */
export class NonceStore {
  constructor(private readonly db: D1Database) {}

  /**
   * Records `nonce` for `caller`; false when it was already used. Rows older than `retentionMs`
   * are removed first: by then the request would be refused as stale anyway.
   */
  async claim(nonce: string, caller: string, now: number, retentionMs = 600_000): Promise<boolean> {
    await this.db
      .prepare('DELETE FROM request_nonces WHERE seen_at < ?1')
      .bind(now - retentionMs)
      .run();
    const res = await this.db
      .prepare(
        'INSERT INTO request_nonces (nonce, caller, seen_at) VALUES (?1, ?2, ?3) ON CONFLICT (nonce) DO NOTHING',
      )
      .bind(nonce, caller, now)
      .run();
    return res.meta.changes === 1;
  }
}
