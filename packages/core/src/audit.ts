import {
  CALLER_AGENTS,
  numberOf,
  PINNED_AGENT_KEYS,
  verificationKeys,
  type AgentKeys,
  type Attestation,
  type AuditDecision,
  type AuditRecord,
  type BrokerRequest,
  type CallerSignature,
  type PinnedAgentKey,
  type PublicKeyEntry,
} from '@custodes/schema';
import { importPublicKey, verifyAttestation } from './attestation.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import { SIGNATURE_WINDOW_MS, verifyRecordedCallerSignature } from './request-signature.js';

export interface AuditInput {
  request: BrokerRequest;
  decision: AuditDecision;
  reason?: string;
  githubUrl?: string;
  now?: Date;
  id?: string;
  /** The agent Worker's signature over `request`, when it came through a per-agent entrypoint. */
  callerSignature?: CallerSignature;
}

/** Builds the audit record for a broker request. Pure apart from time and id generation. */
export async function buildAuditRecord(input: AuditInput): Promise<AuditRecord> {
  const { request } = input;
  const record: AuditRecord = {
    id: input.id ?? crypto.randomUUID(),
    ts: (input.now ?? new Date()).toISOString(),
    agentId: request.agentId,
    agentVersion: request.agentVersion,
    runId: request.runId,
    triggeredBy: request.triggeredBy,
    action: request.action,
    actionHash: await sha256Hex(canonicalJson(request.action)),
    decision: input.decision,
  };
  if (request.approvalId !== undefined) record.approvalId = request.approvalId;
  if (request.snapshot !== undefined) record.snapshot = request.snapshot;
  if (request.model !== undefined) record.model = request.model;
  if (input.reason !== undefined) record.reason = input.reason;
  if (input.githubUrl !== undefined) record.githubUrl = input.githubUrl;
  if (input.callerSignature !== undefined) record.callerSignature = input.callerSignature;
  return record;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * True when `url` is the issue or pull request the action names, optionally with a comment or
 * review anchor. Anchored and exact, so dot segments or encoded ones (`/../`, `%2e%2e`) cannot
 * point somewhere else. Owner and repository compare case-insensitively, as GitHub's do.
 */
export function githubUrlMatches(url: string, action: AuditRecord['action']): boolean {
  // pr.draft.create opens the pull request, so its number is GitHub's: any, in the action's repo.
  const number = numberOf(action) ?? '\\d+';
  const re = new RegExp(
    `^https://github\\.com/(?:${escapeRe(action.repo)})/(?:issues|pull)/${number}` +
      `(?:#(?:issuecomment|pullrequestreview|discussion_r)-\\d+)?$`,
    'i',
  );
  // The `i` flag also covers the fixed parts; the number and anchors leave no room to move.
  return re.test(url);
}

/** The request an agent sent, rebuilt from its audit record: the body it signed was its canonical JSON. */
export function signedRequestOf(record: AuditRecord): BrokerRequest {
  return {
    agentId: record.agentId,
    agentVersion: record.agentVersion,
    runId: record.runId,
    triggeredBy: record.triggeredBy,
    ...(record.approvalId !== undefined ? { approvalId: record.approvalId } : {}),
    action: record.action,
    ...(record.snapshot !== undefined ? { snapshot: record.snapshot } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
  };
}

export type CallerIntent =
  | { status: 'none' }
  | { status: 'valid'; caller: CallerSignature['caller']; kid: string }
  | {
      status: 'invalid';
      reason: 'unknown_key' | 'bad_signature' | 'body_mismatch' | 'inconsistent';
    };

/**
 * Checks the agent's own signature in an audit record (ADR 0018): that the pinned key of that
 * Worker signed it, and that what it signed is exactly the request the record describes. `none`
 * for records from the shared Worker or from approvals, which carry no agent signature.
 */
export async function verifyCallerIntent(
  record: AuditRecord,
  pinnedFor: (caller: CallerSignature['caller']) => readonly PinnedAgentKey[],
): Promise<CallerIntent> {
  const sig = record.callerSignature;
  if (!sig) return { status: 'none' };
  const pinned = pinnedFor(sig.caller);
  if (!pinned.some((k) => k.kid === sig.kid)) return { status: 'invalid', reason: 'unknown_key' };
  if (!(await verifyRecordedCallerSignature(pinned, sig)))
    return { status: 'invalid', reason: 'bad_signature' };
  if ((await sha256Hex(canonicalJson(signedRequestOf(record)))) !== sig.bodySha256)
    return { status: 'invalid', reason: 'body_mismatch' };
  // Fields the agent did not sign, checked for consistency with what it did sign: the record is
  // written right after the request is admitted, for an agent that Worker hosts, and a GitHub URL
  // can only point into the repository the action named.
  if (Math.abs(Date.parse(record.ts) - Number(sig.timestamp)) > SIGNATURE_WINDOW_MS)
    return { status: 'invalid', reason: 'inconsistent' };
  if (!CALLER_AGENTS[sig.caller].includes(record.agentId))
    return { status: 'invalid', reason: 'inconsistent' };
  if (record.githubUrl !== undefined && !githubUrlMatches(record.githubUrl, record.action))
    return { status: 'invalid', reason: 'inconsistent' };
  return { status: 'valid', caller: sig.caller, kid: sig.kid };
}

/** What `verifyRecord` found; `attestation` is present once the record parsed and its signature held. */
export interface RecordVerdict {
  valid: boolean;
  reason?: string;
  agentSignature?: CallerIntent;
  attestation?: Attestation;
}

/**
 * The one check behind the public `/verify/:id` and `custodes audit verify`, so they cannot
 * disagree: the broker's signature with a key published for that record's agent, the record id,
 * and the agent's own signature (ADR 0018, R1) against the keys committed in the repository and
 * built into the caller, never keys the broker serves. An agent signature of `none` proves
 * nothing: records from approvals carry none.
 */
export async function verifyRecord(
  attestation: unknown,
  id: string,
  brokerKeys: readonly PublicKeyEntry[],
  pinned: AgentKeys = PINNED_AGENT_KEYS,
): Promise<RecordVerdict> {
  const keyId = (attestation as { keyId?: unknown } | null)?.keyId;
  const key = brokerKeys.find((k) => k.keyId === keyId);
  if (!key) return { valid: false, reason: 'unknown key' };
  const result = await verifyAttestation(attestation, await importPublicKey(key.jwk));
  if (!result.valid || !result.attestation)
    return {
      valid: false,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      ...(result.attestation !== undefined ? { attestation: result.attestation } : {}),
    };
  const att = result.attestation;
  // A row copied under another id (for example the one in a comment trailer) is not that record.
  if (att.record.id !== id)
    return { valid: false, reason: 'record id does not match', attestation: att };
  // The broker signs each record with that agent's own key; another agent's key proves nothing.
  if (key.agentId !== att.record.agentId)
    return { valid: false, reason: 'key belongs to another agent', attestation: att };
  const agentSignature = await verifyCallerIntent(att.record, (caller) =>
    verificationKeys(pinned, caller),
  );
  if (agentSignature.status === 'invalid')
    return {
      valid: false,
      reason: `agent signature: ${agentSignature.reason}`,
      agentSignature,
      attestation: att,
    };
  return { valid: true, agentSignature, attestation: att };
}
