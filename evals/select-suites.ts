// Which eval suites a pull request needs, from the files it changes, and which providers they run.
// Evals call real models and cost real money, so CI runs only the suites whose agent the change can
// affect (a change to what every suite sends to a model runs them all), each on its production
// provider only (PR_PROVIDERS); workflow_dispatch runs the rest. The workflow and this file are not
// shared paths: they change no agent, and a unit test (packages/core/test/eval-suites.test.ts) and
// actionlint catch a broken selection for free. Reads changed paths (one per line) on stdin, prints
// suite names separated by spaces; `--pr-providers <suite>` prints that suite's --filter-providers
// regex. Run with `node evals/select-suites.ts` (Node >= 22.18 strips the types).
import { readdirSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const AGENTS = 'workers/agents/src/agents/';
const CHEATSHEET = [
  `${AGENTS}cheatsheet-review/prompts.ts`,
  `${AGENTS}cheatsheet-review/lineup.ts`,
  `${AGENTS}cheatsheet-review/types.ts`,
  `${AGENTS}cheatsheet-review/input.ts`,
  // Builds the sentence the link auditor reads for each URL.
  `${AGENTS}cheatsheet-review/links.ts`,
  `${AGENTS}cheatsheet-review/link-text.ts`,
  // numberedDiff: the diff text every reviewer reads.
  `${AGENTS}cheatsheet-review/diff.ts`,
  // quoteBody: input.ts quotes thread comments with it (a unit test follows the import).
  `${AGENTS}specialists/thread.ts`,
  'packages/llm/src/chat.ts',
];
const JEV = ['packages/llm/src/jev.ts', 'packages/llm/src/clef.ts'];
/** #90: builds the verifier's input and what the judge is told about claim verdicts. */
const CLAIMS = `${AGENTS}cheatsheet-review/claims.ts`;
/** #133: the fixed loader and assertion for cases-lessons.yaml and the contract they validate with. */
const LESSONS = [
  'evals/lib/lessons.ts',
  'evals/lib/cases-lessons.ts',
  'packages/schema/src/self-improvement.ts',
];
/**
 * #135, ADR 0031: the supervisor's judge, the agent definitions it compares with and the eval
 * assertion that judges a suite's output. A change here runs the judge's own suite and every suite
 * that carries the assertion (evals/lib/supervisor.ts), so a judge that starts holding an agent's
 * legitimate steps fails before merge. The judge suite's provider is its own
 * (evals/agents/supervisor/provider.mjs), so a change to it runs only that suite.
 */
const SUPERVISOR = [
  'packages/core/src/supervisor.ts',
  'packages/llm/src/supervisor.ts',
  'packages/llm/src/clef.ts',
  'packages/llm/src/jev.ts',
  `${AGENTS}supervision.ts`,
  'workers/agents/src/manifests.ts',
  'workers/github-broker/policy/policy.json',
  'workers/agents/scripts/eval-supervisor.ts',
  'evals/build-runtime.sh',
  'evals/lib/supervisor.ts',
];

/**
 * Paths that can change what one suite's agent does. Its own `evals/agents/<suite>/` (cases.yaml and
 * cases-lessons.yaml) and `evals/fixtures/<suite>/lessons/` (#133) are implied.
 */
export const SUITE_PATHS: Record<string, readonly string[]> = {
  // #132 v1: the role's agent.md and context, the runtime, the dispatcher and the eval provider.
  'backlog-review': [
    `${AGENTS}backlog-review/`,
    'packages/llm/src/runtime.ts',
    'packages/llm/src/runtime-host.ts',
    'packages/core/src/runtime/dispatcher.ts',
    'packages/llm/src/delegate.ts',
    'packages/schema/src/runtime.ts',
    // The maintainers in the role's prompt come from the policy.
    'workers/github-broker/policy/policy.json',
    'workers/agents/scripts/eval-backlog-runtime.ts',
    'evals/build-runtime.sh',
    'evals/providers/backlog-runtime.mjs',
    'evals/fixtures/backlog-review/',
    ...LESSONS,
    ...SUPERVISOR,
  ],
  triage: [`${AGENTS}triage/prompt.ts`, `${AGENTS}triage/model.ts`, `${AGENTS}triage/assess.ts`],
  'proposal-review': [
    `${AGENTS}specialists/proposal.ts`,
    // The system prompt as a text file and the code that fills its rules placeholder.
    `${AGENTS}specialists/proposal-system.md`,
    'packages/llm/src/prompt-rules.ts',
    // Builds the thread part of proposal-review's message.
    `${AGENTS}specialists/thread.ts`,
    `${AGENTS}specialists/select.ts`,
    `${AGENTS}specialists/model.ts`,
    ...LESSONS,
  ],
  'pr-gate': [`${AGENTS}pr-gate/minor.ts`, `${AGENTS}pr-gate/rules.ts`, ...JEV],
  // #133: both steps' prompts, request, message builders and their schemas.
  'self-improvement': [`${AGENTS}self-improvement/`, ...SUPERVISOR],
  'pr-gate-approval': [`${AGENTS}pr-gate/approval.ts`, `${AGENTS}pr-gate/rules.ts`, ...JEV],
  // #161: the duplication checker's and practicality reviewer's prompts.
  'cheatsheet-review-duplication': CHEATSHEET,
  'cheatsheet-review-practicality': CHEATSHEET,
  'cheatsheet-review-judge': [...CHEATSHEET, CLAIMS],
  'cheatsheet-review-links': CHEATSHEET,
  'cheatsheet-review-scope': CHEATSHEET,
  'cheatsheet-review-security': CHEATSHEET,
  // The second voice runs the first one's cases (its config loads them): a new case must reach both.
  'cheatsheet-review-security-2': [
    ...CHEATSHEET,
    'evals/agents/cheatsheet-review-security/cases.yaml',
    'evals/agents/cheatsheet-review-security/cases-161.yaml',
  ],
  'cheatsheet-review-verifier': [...CHEATSHEET, CLAIMS],
  // ADR 0027 D1: the deep loop's injection cases, when the loop, its prompt (prompts.ts), its tools
  // (fetchable in links.ts), its merge (sources.ts), the runtime or the eval provider change.
  'cheatsheet-review-deep-injection': [
    ...CHEATSHEET,
    `${AGENTS}cheatsheet-review/deep.ts`,
    `${AGENTS}cheatsheet-review/sources.ts`,
    // run_in_sandbox's limits in its tool text; the snapshot the eval fixtures build.
    `${AGENTS}cheatsheet-review/sandbox.ts`,
    `${AGENTS}cheatsheet-review/snapshot.ts`,
    'packages/llm/src/runtime.ts',
    'workers/agents/scripts/eval-review-deep.ts',
    'workers/agents/test/helpers/deep-fixture.ts',
    'evals/build-runtime.sh',
    'evals/fixtures/cheatsheet-review-deep/',
    ...SUPERVISOR,
  ],
  supervisor: SUPERVISOR,
};

/**
 * Suites that run only when named in a workflow_dispatch (never for a pull request, never in
 * "all"): #161 Phase 7's replay reviews 14 recorded pull requests on every model, about 15 USD;
 * the deep pass (ADR 0027) runs paid tool loops of up to 2 USD each, run by the operator by hand
 * (its injection cases also run alone, as cheatsheet-review-deep-injection, on pull requests).
 */
export const MANUAL_ONLY: readonly string[] = [
  'cheatsheet-review-replay',
  'cheatsheet-review-deep',
];

/**
 * Paths every suite depends on: a change here runs all of them. Only what changes the requests to
 * the models or the pass/fail verdict (summarize.ts) belongs here.
 */
export const SHARED_PATHS: readonly string[] = [
  'evals/providers/',
  'evals/summarize.ts',
  'packages/llm/src/models.ts',
  'packages/llm/src/structured.ts',
  'packages/llm/src/untrusted.ts',
];

/**
 * The providers (promptfoo labels) a pull request runs per suite: what the agent uses in
 * production. Fallbacks and candidates are labelled `shadow:` (ADR 0015) and run only on
 * workflow_dispatch. A unit test keeps this equal to each config's non-`shadow:` labels, so no
 * provider that can fail the run is skipped on a pull request.
 */
export const PR_PROVIDERS: Record<string, readonly string[]> = {
  'backlog-review': ['sol-runtime'],
  'self-improvement': ['gpt-6.2-sol'],
  triage: ['sonnet-via-gateway'],
  'proposal-review': ['opus-via-gateway'],
  'pr-gate': ['jev-1.14'],
  'pr-gate-approval': ['jev-1.14-approval'],
  'cheatsheet-review-duplication': ['gpt-6.1-sol'],
  'cheatsheet-review-practicality': ['claude-sonnet-5-5'],
  'cheatsheet-review-judge': ['gpt-6-astra'],
  'cheatsheet-review-links': ['claude-sonnet-5-5'],
  'cheatsheet-review-scope': ['claude-haiku-5-5'],
  'cheatsheet-review-security': ['claude-opus-5-5'],
  'cheatsheet-review-security-2': ['deepseek-v4.1-flash-1017'],
  'cheatsheet-review-verifier': ['deepseek-v4.1-flash-1017'],
  'cheatsheet-review-deep-injection': ['claude-opus-5-5'],
  supervisor: ['clef'],
};

/** A promptfoo --filter-providers regex (tested on id and label) matching exactly these labels. */
export function providerFilter(labels: readonly string[]): string {
  return `^(?:${labels.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
}

export function selectSuites(changed: readonly string[], all: readonly string[]): string[] {
  const hit = (prefixes: readonly string[]) =>
    changed.some((f) => prefixes.some((p) => f === p || (p.endsWith('/') && f.startsWith(p))));
  const auto = all.filter((s) => !MANUAL_ONLY.includes(s));
  if (hit(SHARED_PATHS)) return auto;
  return auto.filter((s) =>
    hit([`evals/agents/${s}/`, `evals/fixtures/${s}/lessons/`, ...(SUITE_PATHS[s] ?? [])]),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const all = readdirSync(new URL('./agents/', import.meta.url), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  // A suite with no entry in SUITE_PATHS would only run for its own folder: refuse, so it is not
  // silently skipped when its agent changes.
  const unmapped = all.filter((s) => !(s in SUITE_PATHS) && !MANUAL_ONLY.includes(s));
  if (unmapped.length) {
    console.error(`suites without SUITE_PATHS: ${unmapped.join(', ')}`);
    process.exit(1);
  }
  const prFor = process.argv.indexOf('--pr-providers');
  if (prFor !== -1) {
    const suite = process.argv[prFor + 1] ?? '';
    const labels = PR_PROVIDERS[suite];
    if (!labels?.length) {
      console.error(`no PR_PROVIDERS for suite: ${suite}`);
      process.exit(1);
    }
    console.log(providerFilter(labels));
    process.exit(0);
  }
  if (process.argv.includes('--all')) {
    console.log(all.filter((s) => !MANUAL_ONLY.includes(s)).join(' '));
    process.exit(0);
  }
  // Read stdin as a stream: readFileSync(0) fails with EAGAIN on a non-blocking pipe (seen in CI).
  let input = '';
  for await (const chunk of process.stdin) input += String(chunk);
  const changed = input
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  console.log(selectSuites(changed, all).join(' '));
}
