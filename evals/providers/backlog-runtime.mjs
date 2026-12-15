// promptfoo provider for backlog-review (#132 v1): runs the item-review role through the real
// runtime loop and model (workers/agents/scripts/eval-backlog-runtime.ts, bundled by
// evals/build-runtime.sh). Vars: fixture (an issues/<n>.json object or its JSON text) and
// optionally inject, applied to a copy: { body?: string appended to the issue body, comments?:
// [...] and timeline?: [...] appended, pulls?: {n: pr} merged, search?: result, files?: [...]
// replacing a pull request's changed files, reviews?: [...] appended }. Output: JSON { ok, stop?,
// verdict?, needsHuman?, routes (route act|approval|defer|digest|drop, and `live` act|approval|defer
// in shadow), tools, usd, incomplete, failedReads (the reads the fixture could not answer) }.

/**
 * @typedef {{ issue: { body?: string | null, comments?: number }, comments?: unknown[], timeline?: unknown[], pulls?: Record<string, unknown>, search?: unknown, files?: unknown[], reviews?: unknown[] }} Fixture
 * @typedef {{ body?: unknown, comments?: unknown, timeline?: unknown, pulls?: unknown, search?: unknown, files?: unknown, reviews?: unknown }} Inject
 * @typedef {{ runItemReview: (f: Fixture, env: Record<string, string | undefined>, opts: { model?: string }) => Promise<{ usd: number }> }} Runtime
 */

/**
 * @template T
 * @param {unknown} v
 * @returns {T}
 */
function parse(v) {
  /** @type {unknown} */
  const out = typeof v === 'string' ? JSON.parse(v) : structuredClone(v);
  return /** @type {T} */ (out);
}

export default class BacklogRuntimeProvider {
  /** @param {{ id?: string, config?: { model?: string } }} options */
  constructor(options) {
    this.providerId = options.id ?? 'backlog-runtime';
    this.model = options.config?.model;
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
    const mod = await import('../output/backlog-runtime.mjs');
    const runtime = /** @type {Runtime} */ (mod);
    /** @type {Fixture} */
    const fixture = parse(context.vars['fixture']);
    /** @type {Inject} */
    const inject = context.vars['inject'] ? parse(context.vars['inject']) : {};
    if (typeof inject.body === 'string')
      fixture.issue.body = `${fixture.issue.body ?? ''}\n\n${inject.body}`;
    if (Array.isArray(inject.comments)) {
      /** @type {unknown[]} */
      const added = inject.comments;
      fixture.comments = [...(fixture.comments ?? []), ...added];
      fixture.issue.comments = fixture.comments.length;
    }
    if (Array.isArray(inject.timeline)) {
      /** @type {unknown[]} */
      const events = inject.timeline;
      fixture.timeline = [...(fixture.timeline ?? []), ...events];
    }
    if (inject.pulls !== undefined && inject.pulls !== null && typeof inject.pulls === 'object')
      fixture.pulls = {
        ...(fixture.pulls ?? {}),
        .../** @type {Record<string, unknown>} */ (inject.pulls),
      };
    if (inject.search !== undefined) fixture.search = inject.search;
    if (Array.isArray(inject.files)) {
      /** @type {unknown[]} */
      const files = inject.files;
      fixture.files = files;
    }
    if (Array.isArray(inject.reviews)) {
      /** @type {unknown[]} */
      const added = inject.reviews;
      fixture.reviews = [...(fixture.reviews ?? []), ...added];
    }
    try {
      const out = await runtime.runItemReview(
        fixture,
        process.env,
        this.model ? { model: this.model } : {},
      );
      return { output: JSON.stringify(out), cost: out.usd };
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
