/**
 * Which agents self-improvement learns about, the eval suite each one's lessons go to, and the files
 * it may rewrite for that suite (#133, ADR 0029). The broker's path allowlist is wider; this list is
 * what the agent reads and offers to the model, and code refuses a change to any other file.
 *
 * shortcut: cheatsheet-review is not covered in v1 (its rules are split over many reviewer roles and
 * suites, and its outcome is a merged or closed pull request, not a correction of one proposal). Add
 * it with a suite per role once v1's lessons are reviewed.
 */
export const SUITE_OF_AGENT: Readonly<Record<string, string>> = {
  triage: 'triage',
  // triage-apply carries out triage's proposals: a correction of one is a lesson for triage.
  'triage-apply': 'triage',
  'proposal-review': 'proposal-review',
  'pr-gate': 'pr-gate',
  'backlog-review': 'backlog-review',
};

const A = 'workers/agents/src/agents/';

/** Files the model may rewrite per suite: the prompt and rules each suite's agent runs on. */
export const SUITE_FILES: Readonly<Record<string, readonly string[]>> = {
  triage: [`${A}triage/prompt.ts`, 'docs/agents/triage.md'],
  'proposal-review': [`${A}specialists/proposal.ts`, 'docs/agents/proposal-review.md'],
  'pr-gate': [`${A}pr-gate/minor.ts`, 'docs/agents/pr-gate.md'],
  'backlog-review': [
    `${A}backlog-review/item-review/agent.md`,
    `${A}backlog-review/context/backlog-rules.md`,
    `${A}backlog-review/context/operator-preferences.md`,
    'docs/agents/backlog-review.md',
  ],
};

export const SUITES: readonly string[] = Object.keys(SUITE_FILES);

/** The data-only case file the agent appends to (ADR 0029). */
export function casesLessonsPath(suite: string): string {
  return `evals/agents/${suite}/cases-lessons.yaml`;
}

/** Operator feedback on backlog-review's digest (`/backlog-digest`), one jsonl file per day. */
export const FEEDBACK_DIR = 'evals/fixtures/backlog-review/feedback';
