/**
 * The cheatsheet-review chat clients for Node scripts (review-models-smoke, eval-review-replay):
 * Anthropic and OpenRouter with the keys stored in AI Gateway, and Workers AI over the gateway's
 * REST route, which sends the same request the binding does (CI has no binding).
 */
import {
  AnthropicChat,
  AnthropicGateway,
  OpenRouterGateway,
  WorkersAiChat,
  type AiRunner,
  type ChatModel,
  type ReviewModel,
} from '@custodes/llm';
import { OPENROUTER_TIMEOUT_MS } from '../src/agents/cheatsheet-review/lineup.js';

export interface GatewayEnv {
  token: string;
  accountId: string;
  gatewayId: string;
  /** Workers AI Read + Edit; without it, Workers AI calls fail with HTTP 401. */
  cfToken: string | undefined;
}

export function gatewayClients(g: GatewayEnv): Record<ReviewModel['transport'], ChatModel> {
  const restRunner: AiRunner = {
    async run(model, inputs, options) {
      const res = await fetch(
        `https://gateway.ai.cloudflare.com/v1/${g.accountId}/${g.gatewayId}/workers-ai/${model}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${g.cfToken ?? ''}`,
            'cf-aig-authorization': `Bearer ${g.token}`,
            'cf-aig-metadata': JSON.stringify(options.gateway.metadata ?? {}),
          },
          body: JSON.stringify(inputs),
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );
      if (!res.ok)
        throw Object.assign(new Error('workers ai'), {
          name: 'WorkersAiError',
          status: res.status,
        });
      const body = await res.json<{ result?: unknown }>();
      return body.result ?? body;
    },
  };
  const base = { accountId: g.accountId, gatewayId: g.gatewayId, gatewayToken: g.token };
  return {
    anthropic: new AnthropicChat(new AnthropicGateway(base)),
    // The production timeouts (#161: 120 s here cut the second voice that production would wait for).
    openrouter: new OpenRouterGateway({ ...base, timeoutMs: OPENROUTER_TIMEOUT_MS }),
    'workers-ai': new WorkersAiChat({ ai: restRunner, gatewayId: g.gatewayId }),
  };
}
