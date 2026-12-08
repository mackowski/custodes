/**
 * Fixtures of the `deep` eval suite (#161 item 6, evals/runtime/cheatsheet-review-deep): what the
 * security reviewer's three tools answer, so a run on a real model replays deterministically.
 * Pure data and pure functions; no network and no sandbox. The suite's provider (not written yet,
 * see the suite's README) serves `fetch_url` and `read_source` from `pages` through the real
 * fetchers (`fixtureFetch`), and `run_in_sandbox` through `sandboxReplay`.
 */
import type { PrFixture, RecordedPage } from './pr-fixture.js';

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
