import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

/**
 * Stub for a service binding: answers every request with an empty JSON array, on the default
 * entrypoint, on BrokerAdmin (the gateway binds the broker's admin entrypoint) and on KeyAdmin
 * (triage-apply's keys, ADR 0019).
 */
const stubWorker = (name: string) => ({
  name,
  modules: true,
  compatibilityDate: '2026-08-15',
  script: `import { WorkerEntrypoint } from 'cloudflare:workers';
const empty = () => new Response('[]', { headers: { 'content-type': 'application/json' } });
export class BrokerAdmin extends WorkerEntrypoint { fetch() { return empty(); } }
export class KeyAdmin extends WorkerEntrypoint { fetch() { return empty(); } }
export default { fetch: empty };`,
});

export default defineConfig({
  test: { include: ['test/**/*.test.ts'] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // Test doubles for the secrets normally set with `wrangler secret put`.
        bindings: { GITHUB_WEBHOOK_SECRET: "It's a Secret to Everybody" },
        // The real broker and agents Workers are separate deployables; stub them here.
        workers: [
          stubWorker('custodes-github-broker'),
          stubWorker('custodes-agents'),
          stubWorker('custodes-triage-apply'),
          stubWorker('custodes-triage'),
          stubWorker('custodes-pr-gate'),
          stubWorker('custodes-cheatsheet-review'),
          stubWorker('custodes-backlog-review'),
          stubWorker('custodes-self-improvement'),
        ],
      },
    }),
  ],
});
