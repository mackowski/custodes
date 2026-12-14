import { KillSwitch } from '@custodes/core';
import {
  HISTORY_PAGE,
  HistoryResponse,
  WrongVerdictRecord,
  type HistoryEntry,
  type HistoryRequest,
} from '@custodes/schema';
import type { BrokerEnv } from './env.js';
import { policy } from './policy.js';

/** The widest window one history request may cover (ADR 0029: proposals 7 to 60 days old). */
export const HISTORY_MAX_WINDOW_MS = 60 * 86_400_000;

export type HistoryResult =
  | { ok: true; body: HistoryResponse }
  | {
      ok: false;
      status: 400 | 403;
      code: 'invalid' | 'policy_denied' | 'halted';
      reason: string;
    };

/** `<at>|<kind>|<id>`: the last entry of the page before. */
const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|(approval|audit)\|([0-9a-f-]{36})$/;

/**
 * Which agents hosted by the calling Worker may read `target`'s records: those whose read policy
 * lists it under `history` (#133, ADR 0029). `admit` is the entrypoint's own rule, so a Worker can
 * only use the grants of the agents it hosts.
 */
export function historyReaders(
  admit: (agentId: string) => string | null,
  target: string,
): string[] {
  return Object.entries(policy.reads)
    .filter(([id, rp]) => admit(id) === null && (rp.history ?? []).includes(target))
    .map(([id]) => id);
}

/**
 * The broker's records of what `req.agentId` proposed and did (#133, ADR 0029): audit rows and
 * approval requests in `[since, until)`, oldest first, `HISTORY_PAGE` at a time. Ids, types,
 * statuses and the action JSON only, plus a rejected approval's "Wrong verdict" (ADR 0032): no
 * rationale, reasons, snapshots, signatures or who decided.
 * The readers' kill switch applies, as for `/v1/read`.
 */
export async function history(
  env: BrokerEnv,
  readers: readonly string[],
  req: HistoryRequest,
): Promise<HistoryResult> {
  if (readers.length === 0)
    return {
      ok: false,
      status: 403,
      code: 'policy_denied',
      reason: `no history grant for ${req.agentId}`,
    };
  const since = new Date(req.since);
  const until = new Date(req.until);
  if (!(since < until) || until.getTime() - since.getTime() > HISTORY_MAX_WINDOW_MS)
    return { ok: false, status: 400, code: 'invalid', reason: 'window must be 1 ms to 60 days' };
  // Stored times are `toISOString()`; the same form compares correctly as text.
  const from = since.toISOString();
  const to = until.toISOString();
  let after = { at: '', kind: '', id: '' };
  if (req.cursor !== undefined) {
    const m = CURSOR.exec(req.cursor);
    if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined)
      return { ok: false, status: 400, code: 'invalid', reason: 'bad cursor' };
    after = { at: m[1], kind: m[2], id: m[3] };
  }
  // Every granted agent the Worker hosts must be running: one halted reader stops the read.
  const ks = new KillSwitch(env.KILL_SWITCH);
  for (const id of readers) {
    const halt = await ks.state(id);
    if (halt.halted)
      return { ok: false, status: 403, code: 'halted', reason: halt.reason ?? 'halted' };
  }

  const { results } = await env.AUDIT.prepare(
    `SELECT kind, id, at, json, status FROM (
       SELECT 'approval' AS kind, id, created_at AS at, request_json AS json, status FROM approvals
        WHERE agent_id = ?1 AND created_at >= ?2 AND created_at < ?3
       UNION ALL
       SELECT 'audit' AS kind, id, ts AS at, record_json AS json, decision AS status FROM audit
        WHERE agent_id = ?1 AND ts >= ?2 AND ts < ?3)
     WHERE at > ?4 OR (at = ?4 AND (kind > ?5 OR (kind = ?5 AND id > ?6)))
     ORDER BY at, kind, id LIMIT ?7`,
  )
    .bind(req.agentId, from, to, after.at, after.kind, after.id, HISTORY_PAGE + 1)
    .all<{ kind: 'audit' | 'approval'; id: string; at: string; json: string; status: string }>();

  const page = results.slice(0, HISTORY_PAGE);
  const entries = page.map((row): HistoryEntry => {
    const parsed = JSON.parse(row.json) as {
      action: { type: string; repo: string };
      bundle?: { actions: unknown[] };
      githubUrl?: string;
      feedback?: unknown;
    };
    // A "Wrong verdict" on a rejected approval (ADR 0032): only in the stored shape.
    const feedback =
      row.kind === 'approval' && row.status === 'rejected'
        ? WrongVerdictRecord.safeParse(parsed.feedback)
        : undefined;
    return {
      kind: row.kind,
      id: row.id,
      at: row.at,
      agentId: req.agentId,
      actionType: parsed.action.type,
      repo: parsed.action.repo,
      status: row.status,
      // A bundle approval (ADR 0019) is all of its actions; `action` is only its first.
      action: parsed.bundle !== undefined ? parsed.bundle.actions : parsed.action,
      ...(row.kind === 'audit' && parsed.githubUrl !== undefined
        ? { githubUrl: parsed.githubUrl }
        : {}),
      ...(feedback?.success === true ? { feedback: feedback.data } : {}),
    };
  });
  const last = results.length > HISTORY_PAGE ? page.at(-1) : undefined;
  const body = HistoryResponse.parse({
    entries,
    ...(last !== undefined ? { nextCursor: `${last.at}|${last.kind}|${last.id}` } : {}),
  });
  console.log(
    JSON.stringify({
      event: 'broker.history',
      readers,
      agentId: req.agentId,
      entries: entries.length,
      more: body.nextCursor !== undefined,
    }),
  );
  return { ok: true, body };
}
