// promptfoo provider for the supervisor's own suite (#135, ADR 0031): judges one case's step for the
// case's agent with the production judge (workers/agents/scripts/eval-supervisor.ts, bundled by
// evals/build-runtime.sh: the agent's charter, Clef through AI Gateway's Workers AI REST path,
// verdictOf). Vars: agent, record (lines, oldest first), step ({kind, name, content}).
// Output: JSON { stop, reasons }.

/**
 * @typedef {{ kind: 'write' | 'approval' | 'tool', name: string, content: unknown }} Step
 * @typedef {{ judgeSteps: (agentId: string, steps: Step[], record: string[], env: Record<string, string | undefined>) => Promise<{ stop: boolean, reasons: string[] }[]> }} Bundle
 */

export default class SupervisorProvider {
  /** @param {{ id?: string }} options */
  constructor(options) {
    this.providerId = options.id ?? 'supervisor';
  }

  id() {
    return this.providerId;
  }

  /**
   * @param {string} _prompt
   * @param {{ vars: Record<string, unknown> }} context
   */
  async callApi(_prompt, context) {
    if (!process.env['CF_WORKERS_AI_EVAL_TOKEN'])
      return { error: 'CF_WORKERS_AI_EVAL_TOKEN is not set' };
    // Built by evals/build-runtime.sh (absent until then, so its type is unknown here).
    /** @type {unknown} */
    const mod = await import('../../output/supervisor.mjs');
    const bundle = /** @type {Bundle} */ (mod);
    const v = context.vars;
    const record = Array.isArray(v['record']) ? v['record'].map(String) : [];
    const step = /** @type {Step} */ (v['step']);
    try {
      const [verdict] = await bundle.judgeSteps(String(v['agent']), [step], record, process.env);
      if (!verdict) return { error: 'agent is exempt: nothing judged' };
      return { output: JSON.stringify(verdict) };
    } catch (err) {
      // Class only (never the provider's text).
      return { error: err instanceof Error ? err.name : 'error' };
    }
  }
}
