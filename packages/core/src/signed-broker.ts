import { canonicalJson } from './canonical.js';
import type { SignedPart } from './request-signature.js';

/** What agents use to reach the broker: only `fetch`, like a service binding. */
export interface BrokerFetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/** The part of a `Keyholder` stub the client needs (no method returns key material). */
export interface RequestSigner {
  signRequest(part: SignedPart): Promise<Record<string, string>>;
}

/**
 * How long a `/v1/read` may take before the agent gives up (AISVS 9.1.1): a hung read would
 * otherwise hold the run until the platform kills it. Reads only: an aborted `/v1/act` or approval
 * request would leave its outcome unknown, so writes keep no client-side timeout.
 */
export const BROKER_READ_TIMEOUT_MS = 30_000;

/**
 * A broker binding that signs every request with the Worker's own key (ADR 0018). The body is sent
 * as canonical JSON: the broker requires it for `/v1/act`, so the audit record lets `/verify`
 * recompute exactly what was signed. Bodies that are not JSON are refused rather than sent unsigned.
 * `/v1/read` requests abort after `readTimeoutMs`; the caller sees a rejected fetch, the same path
 * as an unreachable broker.
 */
export function signingBroker(
  broker: BrokerFetcher,
  signer: RequestSigner,
  readTimeoutMs: number = BROKER_READ_TIMEOUT_MS,
): BrokerFetcher {
  return {
    async fetch(input: string, init: RequestInit = {}): Promise<Response> {
      if (typeof init.body !== 'string') throw new Error('signed broker calls need a JSON body');
      const body = canonicalJson(JSON.parse(init.body) as unknown);
      const method = (init.method ?? 'GET').toUpperCase();
      const path = new URL(input).pathname;
      const signature = await signer.signRequest({ method, path, body });
      const headers = new Headers(init.headers);
      for (const [k, v] of Object.entries(signature)) headers.set(k, v);
      if (path !== '/v1/read') return broker.fetch(input, { ...init, method, headers, body });
      const timeout = AbortSignal.timeout(readTimeoutMs);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return broker.fetch(input, { ...init, method, headers, body, signal });
    },
  };
}
