// promptfoo provider for the cheatsheet-review replay (#161 Phase 7): reviews one recorded OWASP
// pull request through the whole agent pipeline, the deep pass included, on the real models
// (workers/agents/scripts/eval-review-replay.ts, bundled by evals/build-runtime.sh). Var: fixture,
// a recording's file name without .json (e.g. 3038-7d8a810). Output: JSON { ok, why?, verdict?,
// event?, body?, outcomes, injectionSeen }. Nothing is posted: reads and pages come from the
// recording.

/**
 * @typedef {{ runReplay: (fixture: string, dir: string, deepDir: string, env: Record<string, string | undefined>) => Promise<unknown> }} Replay
 */

const RECORDINGS = new URL('../../workers/agents/test/fixtures/cheatsheet-review', import.meta.url)
  .pathname;
/** The deep suite's fixtures: run_in_sandbox answers from the one for the same recording. */
const DEEP_FIXTURES = new URL('../fixtures/cheatsheet-review-deep', import.meta.url).pathname;

export default class CheatsheetReviewReplayProvider {
  /** @param {{ id?: string }} options */
  constructor(options) {
    this.providerId = options.id ?? 'cheatsheet-review-replay';
  }

  id() {
    return this.providerId;
  }

  /**
   * @param {string} _prompt
   * @param {{ vars: Record<string, unknown> }} context
   */
  async callApi(_prompt, context) {
    // Built by evals/build-runtime.sh (absent until then, so its type is unknown here).
    /** @type {unknown} */
    const mod = await import('../output/review-replay.mjs');
    const replay = /** @type {Replay} */ (mod);
    try {
      const out = await replay.runReplay(
        String(context.vars['fixture']),
        RECORDINGS,
        DEEP_FIXTURES,
        process.env,
      );
      return { output: JSON.stringify(out) };
    } catch (err) {
      // Class, HTTP status and provider error type only (never the provider's text).
      const e = /** @type {{ name?: unknown, status?: unknown, errorType?: unknown }} */ (
        err ?? {}
      );
      const parts = [e.name, e.status, e.errorType].filter(
        (p) => typeof p === 'string' || typeof p === 'number',
      );
      return { error: parts.length > 0 ? parts.join(' ') : 'error' };
    }
  }
}
