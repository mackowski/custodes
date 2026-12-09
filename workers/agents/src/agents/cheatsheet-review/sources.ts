/**
 * What the security reviewer may fetch and how its later findings join pass 1 (ADR 0020, #155).
 * Since ADR 0027 the fetching is the deep pass's `fetch_url` tool (deep.ts); `requestable` and the
 * only-adds merge stay here. Pages are kept for the claim verifier, which checks later claims
 * against the same text without a second fetch.
 */
import { citedSource } from './claims.js';
import { fetchable } from './links.js';
import type { ReviewerReport } from './types.js';

/**
 * A URL the security reviewer may have fetched: what `fetchable` allows (https, public DNS name, no IP literal,
 * no userinfo, not custodes.work), and no non-default port (#155 threat model). `:443` is the
 * default and parses to no port. Redirects are checked by `fetchable` only, as for every fetch.
 */
export function requestable(url: string): boolean {
  if (!fetchable(url)) return false;
  try {
    return new URL(url).port === '';
  } catch {
    return false;
  }
}

const RANK = { 'N/A': -1, PASS: 0, CONCERNS: 1, BLOCK: 2 } as const;

/**
 * Pass 1 plus what the later pass (since ADR 0027 the deep pass) added. Every pass-1 finding stays
 * and the stronger verdict wins, so a fetched page or a sandbox run can add a finding but never
 * remove or weaken one (threat model, ADR 0020). `sourceRequests` is dropped here; besides this
 * module only `deepTask` (deep.ts) reads it, as enveloped hints for the deep loop.
 */
export function mergePasses(
  pass1: ReviewerReport,
  pass2: ReviewerReport | undefined,
  /** What pass 2 read (page URLs, `sandbox:<n>` runs): an added finding's claim must cite one. */
  read: ReadonlySet<string> = new Set(),
): ReviewerReport {
  const { sourceRequests: _asked, ...first } = pass1;
  if (!pass2) return first;
  // Only findings with a claim on a page pass 2 was given: the claim verifier must stand between a
  // fetched page and the review (fourth and eighth security reviews of #155).
  const added = pass2.findings
    .filter((f) => f.claim !== undefined && citedSource(f.claim.sourceUrl, read) !== undefined)
    .slice(0, Math.max(0, 25 - first.findings.length));
  // The verdict the added findings carry, computed by code: pass 2's own word never raises it.
  const raised = added.some((f) => f.severity === 'BLOCKER')
    ? 'BLOCK'
    : added.some((f) => f.severity !== 'NIT')
      ? 'CONCERNS'
      : 'PASS';
  const verdict = RANK[raised] > RANK[first.verdict] ? raised : first.verdict;
  return {
    ...first,
    verdict,
    findings: [...first.findings, ...added],
    ...(first.injectionSeen === true || pass2.injectionSeen === true
      ? { injectionSeen: true }
      : {}),
  };
}
