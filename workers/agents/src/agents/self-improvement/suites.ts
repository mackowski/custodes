import { LESSON_SUITE_NAMES, SUITE_FILES } from '@custodes/schema';

/**
 * Which agents self-improvement learns about and the eval suite each one's lessons go to (#133,
 * ADR 0029). The files it may rewrite per suite are `SUITE_FILES` in the schema, the same list the
 * broker and CI allow, and code refuses a change to any other file.
 *
 * shortcut: cheatsheet-review is not covered in v1 (its rules are split over many reviewer roles and
 * suites, and its outcome is a merged or closed pull request, not a correction of one proposal). Add
 * it with a suite per role once v1's lessons are reviewed.
 */
export const SUITE_OF_AGENT: Readonly<Record<string, string>> = {
  // triage-apply carries out proposal-review's answer unchanged (labels, comment; the assignee is
  // chosen by code): a correction of one is a lesson for proposal-review (2026-12-14, #217 sent
  // the 3098 lesson to triage's digest prompt). triage and proposal-review are read-only: no
  // broker record of theirs to correct.
  'triage-apply': 'proposal-review',
  'backlog-review': 'backlog-review',
};
export { SUITE_FILES };
export const SUITES: readonly string[] = LESSON_SUITE_NAMES;

/** The data-only case file the agent appends to (ADR 0029). */
export function casesLessonsPath(suite: string): string {
  return `evals/agents/${suite}/cases-lessons.yaml`;
}

/**
 * Operator feedback on backlog-review, one jsonl file per day: historical, written by the retired
 * `/backlog-digest` (ADR 0032). New feedback comes from "Wrong verdict" through `/v1/history`.
 * shortcut: remove after 2027-02-12 (no new feedback JSONL since ADR 0032), with `feedbackOf`.
 */
export const FEEDBACK_DIR = 'evals/fixtures/backlog-review/feedback';
