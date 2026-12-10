import type { Window } from './proposals.js';

/** How one weekly run ended; the e-mail and the run log say it with ids and counts only. */
export type RunOutcome = (
  | { kind: 'pr'; url: string | null; lessons: number; proposals: number }
  | { kind: 'no_lessons'; proposals: number }
  | { kind: 'failed'; code: string }
  /** An earlier agent pull request is still open: nothing read beyond that, no model call. */
  | { kind: 'open_pr' }
) & {
  /** Either model step said its input held instructions: a warning line, never a refusal. */
  injectionDetected?: true;
};

/** The code-written warning the PR body and the e-mail carry when `injectionDetected` is set. */
export const INJECTION_WARNING =
  'Warning: the model reported instructions inside its input (injectionDetected). Read the diff and every cited lesson with extra care.';

/**
 * The weekly e-mail to the operator (ADR 0029), sent after every run: the pull request link and the
 * lesson count, or "no lessons" with the proposals checked and the window, or the failure code. Ids,
 * counts and code-written words only: no model, GitHub or file text (style rule).
 */
export function weeklyMail(
  outcome: RunOutcome,
  w: Window,
  runId: string,
): { subject: string; text: string } {
  const window = `${w.since.slice(0, 10)} to ${w.until.slice(0, 10)}`;
  const warning = outcome.injectionDetected ? `\n\n${INJECTION_WARNING}` : '';
  const footer = `${warning}\n\nRun ${runId}. Proposals made ${window}. Halt: custodes agents halt self-improvement --reason "..."`;
  switch (outcome.kind) {
    case 'pr':
      return {
        subject: `Custodes self-improvement: draft PR with ${String(outcome.lessons)} lesson(s)`,
        text:
          `A draft pull request with ${String(outcome.lessons)} lesson(s) from ${String(outcome.proposals)} proposal(s) checked:\n` +
          `${outcome.url ?? '(the broker returned no link; see the audit log)'}\n\n` +
          'Read the diff on GitHub before marking it ready, and do not check the branch out locally before merge.' +
          footer,
      };
    case 'no_lessons':
      return {
        subject: 'Custodes self-improvement: no lessons this week',
        text: `No lessons: ${String(outcome.proposals)} proposal(s) checked.${footer}`,
      };
    case 'open_pr':
      return {
        subject: 'Custodes self-improvement: skipped, a draft PR is still open (open_pr)',
        text:
          'An earlier self-improvement pull request is still open on mackowski/custodes (code open_pr). ' +
          'Merge or close it; the next run starts again. No model call was made and no pull request was opened.' +
          footer,
      };
    case 'failed':
      return {
        subject: `Custodes self-improvement: run failed (${outcome.code})`,
        text: `The run failed with code ${outcome.code}. No pull request was opened.${footer}`,
      };
  }
}
