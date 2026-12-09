/**
 * The review as it is posted: suggestions checked against the diff, the event and the body. Shared
 * by the agent and the replay of recorded pull requests (#161 Phase 7), so both render the same.
 */
import { deepSummary } from './deep.js';
import { processFacts, type Snapshot } from './input.js';
import { requesterRoles, type PipelineResult } from './pipeline.js';
import { checkSuggestions, reviewBody, reviewEvent } from './render.js';
import type { ReviewDecision } from './types.js';

export function composeReview(
  snap: Snapshot,
  result: PipelineResult,
  d: ReviewDecision,
  ownPull: boolean,
): {
  checked: ReturnType<typeof checkSuggestions>;
  event: ReturnType<typeof reviewEvent>;
  body: string;
} {
  const hunks = new Map(snap.files.map((f) => [f.file.filename, f.hunks]));
  // Only links the auditor accepted may stay in paste-ready text: `allowed` also holds
  // LOW-AUTHORITY or STALE links, and every fetched link when the auditor was down (#154 review).
  const accepted = new Set(
    result.linkChecks
      .filter((c) => c.status === 'OK' || c.status === 'SAME-RESOURCE')
      .map((c) => c.url),
  );
  const stale = new Set(result.linkChecks.filter((c) => c.status === 'STALE').map((c) => c.url));
  const checked = checkSuggestions(d.suggestions, hunks, accepted, stale);
  const event = reviewEvent(d, ownPull, result.blockedBy);
  const body = reviewBody({
    decision: d,
    outcomes: result.outcomes,
    changeClass: result.changeClass,
    classWhy: result.classWhy,
    facts: processFacts(snap).split('\n').slice(1).join('\n'),
    rejected: checked.rejected,
    linkNotes: result.linkNotes,
    linkChecks: result.linkChecks,
    allowed: result.allowed,
    process: snap.process?.items ?? [],
    requesters: requesterRoles(snap.requests ?? []),
    ciLogs: snap.process?.logs ?? [],
    ...(result.deep ? { deep: deepSummary(result.deep) } : {}),
  });
  return { checked, event, body };
}
