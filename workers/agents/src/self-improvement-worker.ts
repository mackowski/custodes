import { getAgentByName, routeAgentRequest } from 'agents';
import { CRON_SELF_IMPROVEMENT } from './crons.js';
import type { AgentsEnv } from './env.js';
import { SELF_IMPROVEMENT_INSTANCE } from './agents/self-improvement.js';

/**
 * Entry point of the `custodes-self-improvement` Worker (ADR 0018, ADR 0029,
 * workers/self-improvement/wrangler.jsonc): self-improvement alone, with its own Keyholder, broker
 * entrypoint (`SelfImprovementBroker`) and a read of backlog-review's D1 digest. Its weekly cron runs
 * the one instance; the operator can run it on demand through the Access-protected gateway.
 */
export { SelfImprovementAgent } from './agents/self-improvement.js';
export { KeyAdmin, Keyholder } from '@custodes/core/keyholder';

/** The only agent class this Worker routes to (kebab-case, as the Agents SDK names it). */
const CLASS = 'self-improvement-agent';

/**
 * `/agents/self-improvement-agent/custodes[/...]` only. Split as the Agents SDK router splits
 * (empty segments dropped), so no other binding (the Keyholder) and no other instance is reachable.
 */
export function allowedPath(pathname: string): boolean {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 'agents' || parts[1] !== CLASS || parts[2] === undefined) return false;
  try {
    return decodeURIComponent(parts[2]) === SELF_IMPROVEMENT_INSTANCE;
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: AgentsEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') return Response.json({ ok: true, env: env.ENVIRONMENT });
    if (!allowedPath(url.pathname))
      return Response.json({ error: 'unknown instance' }, { status: 404 });
    return (await routeAgentRequest(request, env)) ?? new Response('Not found', { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: AgentsEnv): Promise<void> {
    if (controller.cron !== CRON_SELF_IMPROVEMENT) {
      console.warn(JSON.stringify({ event: 'cron.unknown', cron: controller.cron }));
      return;
    }
    const ns = env.SelfImprovementAgent;
    if (ns === undefined) throw new Error('SelfImprovementAgent is not bound');
    const r = await (
      await getAgentByName(ns, SELF_IMPROVEMENT_INSTANCE)
    ).improve({ kind: 'schedule', ref: CRON_SELF_IMPROVEMENT });
    console.log(
      JSON.stringify({
        event: 'cron',
        cron: controller.cron,
        agent: 'self-improvement',
        outcome: r.kind,
        ...(r.kind === 'failed' ? { code: r.code } : {}),
      }),
    );
  },
} satisfies ExportedHandler<AgentsEnv>;
