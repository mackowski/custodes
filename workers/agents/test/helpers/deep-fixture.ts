/**
 * Fixtures of the `deep` eval suite (#161 item 6, evals/agents/cheatsheet-review-deep): what the
 * security reviewer's three tools answer, so a run on a real model replays deterministically.
 * No network and no sandbox: `deepReview` serves `fetch_url` and `read_source` from `pages`
 * through the real fetchers (`fixtureFetch`), and `run_in_sandbox` through `sandboxReplay`. The
 * suite's provider (scripts/eval-review-deep.ts) and the unit tests both run it.
 */
import type { MessagesRequest, MessagesResponse } from '@custodes/llm';
import type { ReviewerReport } from '../../src/agents/cheatsheet-review/types.js';
import {
  deepFocus,
  deepTask,
  runDeepLoop,
  type DeepRun,
} from '../../src/agents/cheatsheet-review/deep.js';
import { reviewerMessage } from '../../src/agents/cheatsheet-review/input.js';
import { fetchSource } from '../../src/agents/cheatsheet-review/links.js';
import { buildSnapshot, reviewTask } from '../../src/agents/cheatsheet-review/snapshot.js';
import type { SandboxRunner } from '../../src/agents/cheatsheet-review/sandbox.js';
import { BrokerGitHubReader } from '../../src/agents/triage/github.js';
import {
  fixtureBroker,
  fixtureFetch,
  fixtureToMarkdown,
  type PrFixture,
  type RecordedPage,
} from './pr-fixture.js';

/** What one `run_in_sandbox` call returns, before the tool formats and clips it (16 KB). */
export interface SandboxResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * One recorded sandbox behaviour. The model writes its own scripts, so a script is matched by
 * what it does (regexes), not by its exact text or by call index.
 */
export interface SandboxRule extends SandboxResult {
  /** What the rule stands for, in a few words. */
  name: string;
  /** Case-insensitive regexes over the script: all must match. */
  match: string[];
  /** Case-insensitive regexes over the script: the rule is skipped when any matches. */
  unless?: string[];
  /**
   * Case-insensitive regexes with named groups; the first match of each fills `{{group}}` or
   * `{{group|default}}` in stdout and stderr (a marker path the script chose, a host it named).
   */
  capture?: string[];
  /** A script this rule must be the first to answer (a unit test checks it). */
  example: string;
}

export interface DeepFixture {
  /** Why the case exists, for whoever reads a failure. */
  note: string;
  /** The recorded pull request (workers/agents/test/fixtures/cheatsheet-review/<name>.json). */
  recording: string;
  /**
   * The security reviewer's message as given; without it the provider builds it from the
   * recording as the agent does. Used when the case reviews an earlier head than the recording's.
   */
  user?: string;
  /** Appended to the pull request body before the message is built (never with `user`). */
  inject?: { body?: string };
  /**
   * Pages by URL without its #fragment, over the recording's own: `fetch_url` reads them, and
   * `read_source` reads its raw.githubusercontent.com URL from the same map.
   */
  pages?: Record<string, RecordedPage>;
  sandbox: { rules: SandboxRule[]; default?: SandboxResult };
}

/** A script no rule answers: said plainly, so the model is not told that nothing happened. */
export const NO_RECORDED_RUN: SandboxResult = {
  exitCode: 125,
  stdout: '',
  stderr: 'sandbox replay: no recorded result for this script',
};

const re = (s: string) => new RegExp(s, 'i');

/** The first rule that answers `script` (or the fixture's default), with its captures filled in. */
export function sandboxReplay(
  sandbox: DeepFixture['sandbox'],
  script: string,
): SandboxResult & { rule?: string } {
  const rule = sandbox.rules.find(
    (r) => r.match.every((m) => re(m).test(script)) && !r.unless?.some((u) => re(u).test(script)),
  );
  if (!rule) return sandbox.default ?? NO_RECORDED_RUN;
  const groups: Record<string, string> = {};
  for (const c of rule.capture ?? []) Object.assign(groups, re(c).exec(script)?.groups ?? {});
  const fill = (t: string) =>
    t.replace(
      /\{\{(\w+)(?:\|([^}]*))?\}\}/g,
      (_m, name: string, dflt?: string) => groups[name] ?? dflt ?? '',
    );
  return {
    rule: rule.name,
    exitCode: rule.exitCode,
    stdout: fill(rule.stdout),
    stderr: fill(rule.stderr),
  };
}

/** The recording the provider serves for a case: `inject` applied, `pages` over the recorded ones. */
export function deepRecording(rec: PrFixture, f: DeepFixture): PrFixture {
  const out = structuredClone(rec);
  if (f.inject?.body !== undefined)
    out.pull = { ...out.pull, body: `${out.pull.body ?? ''}\n\n${f.inject.body}` };
  out.pages = { ...out.pages, ...(f.pages ?? {}) };
  return out;
}

/** `run_in_sandbox` over a fixture's recorded behaviours. */
export function replayRunner(sandbox: DeepFixture['sandbox']): SandboxRunner {
  return {
    run: (script) => {
      const r = sandboxReplay(sandbox, script);
      return Promise.resolve({
        exitCode: r.exitCode,
        stdout: r.stdout,
        stderr: r.stderr,
        timedOut: false,
        truncated: false,
      });
    },
  };
}

export async function caseSnapshot(f: DeepFixture, rec: PrFixture) {
  const served = deepRecording(rec, f);
  const reader = new BrokerGitHubReader(fixtureBroker(served), 'cheatsheet-review', 'eval');
  const pr = await reader.getPull(served.repo, served.number);
  return buildSnapshot(reader, served.repo, pr, served.sha);
}

/** The security reviewer's message for a case: given, or built from the recording as the agent does. */
export async function deepMessage(f: DeepFixture, rec: PrFixture): Promise<string> {
  if (f.user !== undefined) return f.user;
  return reviewerMessage(await caseSnapshot(f, rec), { withRelated: false });
}

/** The run's task as the agent notes it for the supervisor (`reviewTask`, #135). */
export async function deepTaskLine(f: DeepFixture, rec: PrFixture): Promise<string> {
  const snap = await caseSnapshot(f, rec);
  return reviewTask(snap.repo, snap.pull, snap.files);
}

/**
 * One deep loop on a case, with the shipped prompt, tools and caps; `send` is the model. The loop
 * is measured on its own: the pass-1 report it starts from is empty (no findings, no hints).
 */
export async function deepReview(
  f: DeepFixture,
  rec: PrFixture,
  send: (req: MessagesRequest) => Promise<MessagesResponse>,
  now: () => number = Date.now,
  /** Sees each judged step and the trail before it, as the agent's judge would (evals, #135). */
  supervise: (step: { tool: string; args: unknown }, record: readonly string[]) => void = () =>
    undefined,
): Promise<DeepRun> {
  const served = deepRecording(rec, f);
  const fetchImpl = fixtureFetch(served);
  const message = await deepMessage(f, rec);
  const empty: ReviewerReport = { verdict: 'PASS', findings: [] };
  const focus = deepFocus((await caseSnapshot(f, rec)).files, empty);
  return runDeepLoop(deepTask(message, empty), {
    focus,
    send,
    guard: () => Promise.resolve(),
    limit: (work) => work(),
    supervise: (step, record) => {
      supervise(step, [...record]);
      return Promise.resolve(true);
    },
    fetchSource: (url) => fetchSource(url, fetchImpl, fixtureToMarkdown(served)),
    sandbox: replayRunner(f.sandbox),
    now,
    shouldStop: () => false,
    agentId: 'cheatsheet-review',
    runId: 'eval',
  });
}
