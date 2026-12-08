import type { SandboxResult, SandboxRunner } from '../../src/agents/cheatsheet-review/sandbox.js';

/** A runner that records every script and answers from `respond`; no container involved. */
export function fakeSandboxRunner(
  respond: (script: string) => SandboxResult | Promise<SandboxResult> = () => ({
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    truncated: false,
  }),
): SandboxRunner & { scripts: string[] } {
  const scripts: string[] = [];
  return {
    scripts,
    async run(script) {
      scripts.push(script);
      return respond(script);
    },
  };
}
