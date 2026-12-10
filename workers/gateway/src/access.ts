import { type AccessJwtOptions, accessTokenOf, verifyAccessToken } from '@custodes/core';
import type { AdminActor } from '@custodes/schema';

/**
 * Validates the Cloudflare Access JWT that Access injects (`Cf-Access-Jwt-Assertion`) or that a
 * CLI sends (`cf-access-token`). Defence in depth: even though Access already sits in front of
 * the route, we verify the token ourselves so a misconfigured route cannot expose the admin API.
 * The broker checks the same token again on every admin write (#104).
 */
/** How the gateway fetches Access keys; tests inject `fetchImpl`. Production: the defaults. */
export const accessOptions: AccessJwtOptions = {};

export async function verifyAccessJwt(
  req: Request,
  team: string,
  aud: string,
): Promise<AdminActor | null> {
  const token = accessTokenOf(req);
  return token ? verifyAccessToken(token, team, aud, accessOptions) : null;
}

/**
 * CSRF guard for Access-protected routes. Browsers attach the Access cookie (and Access then adds
 * the JWT) to cross-site requests too, so a page the operator visits could POST here. Browsers send
 * Sec-Fetch-Site; the CLI, service tokens and scripts do not, so they are unaffected.
 */
export function crossSiteWrite(req: Request): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return false;
  const site = req.headers.get('sec-fetch-site');
  return site !== null && site !== 'same-origin' && site !== 'none';
}

/**
 * The Access service token (CI: sandbox scenarios) may read the admin API but never change it:
 * no approvals, no halting or resuming agents, no key rotation. Those stay with a person.
 */
export function adminWriteAllowed(actor: AdminActor, method: string): boolean {
  return actor.via !== 'access-service-token' || ['GET', 'HEAD'].includes(method);
}

/** Agent classes whose on-demand steps a service token may not trigger. */
const PERSON_ONLY_CLASSES: ReadonlySet<string> = new Set([
  // Its run opens a pull request on mackowski/custodes (ADR 0029); service tokens exist for the
  // sandbox scenarios (ADR 0012), not for this (review round 1 of #133).
  'self-improvement-agent',
]);

/**
 * On `/agents/*` a service token (CI sandbox scenarios) may read, and write only to the on-demand
 * steps (ADR 0012), and never to self-improvement's. Anything else, such as a Jev vs Clef verdict
 * (ADR 0015), needs a person. The class is read as `agentWorker` routes it.
 */
export function agentWriteAllowed(actor: AdminActor, method: string, path: string): boolean {
  if (adminWriteAllowed(actor, method)) return true;
  if (PERSON_ONLY_CLASSES.has(path.split('/').filter(Boolean)[1] ?? '')) return false;
  return /\/(run|digest|summary)$/.test(path);
}
