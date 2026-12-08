import { Files } from '@cloudflare/sandbox';
import { DurableObject } from 'cloudflare:workers';
import { runInContainer, SandboxError, type SandboxResult } from './sandbox.js';

// The Durable Object half of the sandbox (ADR 0025), apart from sandbox.ts so that the tool loop
// and its Node eval bundle never load `cloudflare:workers` or the container SDK.

/**
 * One container per instance, one run per instance (bound as `RUN_SANDBOX` in
 * custodes-cheatsheet-review only). Holds no storage. Like every class in the Worker it gets the Worker's env, and its code reads none of
 * it: the container gets only `SANDBOX_ENV` (sandbox.ts).
 */
export class RunSandbox extends DurableObject {
  private used = false;

  async run(script: string): Promise<SandboxResult> {
    const started = Date.now();
    try {
      if (this.used) throw new SandboxError('sandbox_reused');
      this.used = true;
      const container = this.ctx.container;
      if (container === undefined) throw new SandboxError('sandbox_unconfigured');
      const r = await runInContainer(container, new Files(container), script, {
        now: Date.now,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      console.log(
        JSON.stringify({
          event: 'sandbox.run',
          exitCode: r.exitCode,
          timedOut: r.timedOut,
          truncated: r.truncated,
          ms: Date.now() - started,
        }),
      );
      return r;
    } catch (err) {
      const code = err instanceof SandboxError ? err.code : 'sandbox_failed';
      console.error(JSON.stringify({ event: 'sandbox.error', code, ms: Date.now() - started }));
      throw new SandboxError(code);
    }
  }
}
