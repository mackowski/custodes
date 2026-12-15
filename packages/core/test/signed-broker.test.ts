import { describe, expect, it } from 'vitest';
import { BROKER_READ_TIMEOUT_MS, signingBroker } from '../src/signed-broker.js';

const signer = { signRequest: () => Promise.resolve({ 'x-custodes-signature': 'sig' }) };
const json = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

/** A broker that never answers on its own: it settles only when the request's signal aborts. */
function hangingBroker(seen: (RequestInit | undefined)[]) {
  return {
    fetch: (_url: string, init?: RequestInit) => {
      seen.push(init);
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason as Error);
        signal?.addEventListener('abort', () => {
          reject(signal.reason as Error);
        });
      });
    },
  };
}

describe('signing broker read timeout (AISVS 9.1.1)', () => {
  it('defaults to a finite read timeout', () => {
    expect(BROKER_READ_TIMEOUT_MS).toBe(30_000);
  });

  it('rejects a /v1/read that never answers once the timeout passes', async () => {
    const seen: (RequestInit | undefined)[] = [];
    const broker = signingBroker(hangingBroker(seen), signer, 5);
    await expect(
      broker.fetch('https://broker.internal/v1/read', json({ agentId: 'a' })),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps a caller signal: aborting it aborts the read too', async () => {
    const seen: (RequestInit | undefined)[] = [];
    const broker = signingBroker(hangingBroker(seen), signer, 60_000);
    const ac = new AbortController();
    const read = broker.fetch('https://broker.internal/v1/read', {
      ...json({ agentId: 'a' }),
      signal: ac.signal,
    });
    ac.abort(new Error('caller'));
    await expect(read).rejects.toThrow('caller');
  });

  it('sends /v1/act and /v1/state without a timeout signal', async () => {
    const seen: (RequestInit | undefined)[] = [];
    const broker = signingBroker(
      {
        fetch: (_url, init) => {
          seen.push(init);
          return Promise.resolve(Response.json({ ok: true }));
        },
      },
      signer,
      5,
    );
    await broker.fetch('https://broker.internal/v1/act', json({ agentId: 'a' }));
    await broker.fetch('https://broker.internal/v1/state', json({ agentId: 'a' }));
    expect(seen.map((i) => i?.signal)).toEqual([undefined, undefined]);
  });
});
