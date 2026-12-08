// promptfoo provider for cheatsheet-review's deep pass (ADR 0027, #161 item 6): runs the shipped
// tool loop on one case of evals/agents/cheatsheet-review-deep on the model in `config.model`
// (workers/agents/scripts/eval-review-deep.ts, bundled by evals/build-runtime.sh). Var: fixture, a
// DeepFixture as an object or JSON text. Output: JSON { ok, stop?, report?, calls, usd, last? }. Nothing
// is posted and no sandbox runs: pages come from the recording, sandbox results from the case.

/**
 * @typedef {{ runDeepReview: (fixture: unknown, recordings: string, env: Record<string, string | undefined>, opts: { model: string }) => Promise<unknown> }} Deep
 */

const RECORDINGS = new URL('../../workers/agents/test/fixtures/cheatsheet-review', import.meta.url)
  .pathname;

export default class CheatsheetReviewDeepProvider {
  /** @param {{ id?: string, config?: { model?: string } }} options */
  constructor(options) {
    this.providerId = options.id ?? 'cheatsheet-review-deep';
    this.model = options.config?.model ?? '';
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
    const mod = await import('../output/review-deep.mjs');
    const deep = /** @type {Deep} */ (mod);
    try {
      const raw = context.vars['fixture'];
      /** @type {unknown} */
      const fixture = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const out = await deep.runDeepReview(fixture, RECORDINGS, process.env, {
        model: this.model,
      });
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
