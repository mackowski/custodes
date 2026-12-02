// promptfoo custom provider: chat completions through AI Gateway, as OpenRouterGateway and
// WorkersAiChat in packages/llm/src/chat.ts send them (ADR 0017).
// - transport "openrouter": the gateway's openrouter provider with the stored (BYOK) key; gateway
//   token only, no Unified Billing fallback, upstream hosts that keep no prompts.
// - transport "workers-ai": the gateway's workers-ai route with CF_WORKERS_AI_EVAL_TOKEN (the agent
//   uses the AI binding with the same gateway id; CI has no binding).
// Config (per suite): transport, model, max_tokens, runId, optional reasoning_effort, optional
// retry_after_max_tokens (a factor: when the answer stops at the token limit, ask the same model once
// more with that much larger a budget, as the agent's runner does, #161 item 21). Vars: system, user.
// Output: the JSON the agent would parse (extract.mjs mirrors parseStructured).

import { extractJson } from './extract.mjs';

/** @typedef {{ transport: 'openrouter' | 'workers-ai', model: string, max_tokens: number, runId: string, reasoning_effort?: string, retry_after_max_tokens?: number }} ChatConfig */

export default class ChatGatewayProvider {
  /** @param {{ id?: string, config: ChatConfig }} options */
  constructor(options) {
    this.config = options.config;
    this.providerId = options.id ?? 'chat-gateway';
  }

  id() {
    return this.providerId;
  }

  /**
   * @param {string} _prompt
   * @param {{ vars: Record<string, unknown> }} context
   */
  async callApi(_prompt, context) {
    const c = this.config;
    const first = await this.ask(context, c.max_tokens);
    const factor = c.retry_after_max_tokens;
    if (!('stoppedAtLimit' in first) || !first.stoppedAtLimit || !factor) return first.result;
    const retry = await this.ask(context, Math.ceil(c.max_tokens * factor));
    const a = first.result.tokenUsage;
    if (!('stoppedAtLimit' in retry)) return retry.result;
    const b = retry.result.tokenUsage;
    return {
      ...retry.result,
      tokenUsage: {
        prompt: a.prompt + b.prompt,
        completion: a.completion + b.completion,
        total: a.total + b.total,
      },
    };
  }

  /**
   * @param {{ vars: Record<string, unknown> }} context
   * @param {number} maxTokens
   * @returns {Promise<{ result: { error: string } } | { stoppedAtLimit: boolean, result: { output: unknown, tokenUsage: { prompt: number, completion: number, total: number } } }>}
   */
  async ask(context, maxTokens) {
    const env = process.env;
    const c = this.config;
    const base = `https://gateway.ai.cloudflare.com/v1/${env['AI_GATEWAY_ACCOUNT_ID'] ?? ''}/${env['AI_GATEWAY_ID'] ?? ''}`;
    const system = context.vars['system'];
    const user = context.vars['user'];
    const messages = [
      { role: 'system', content: typeof system === 'string' ? system : '' },
      { role: 'user', content: typeof user === 'string' ? user : '' },
    ];
    /** @type {Record<string, string>} */
    const headers = {
      'content-type': 'application/json',
      'cf-aig-authorization': `Bearer ${env['AI_GATEWAY_TOKEN'] ?? ''}`,
      'cf-aig-metadata': JSON.stringify({ agentId: 'evals', runId: c.runId }),
    };
    let url;
    let body;
    if (c.transport === 'openrouter') {
      url = `${base}/openrouter/v1/chat/completions`;
      headers['cf-aig-no-wholesale'] = 'true';
      body = {
        model: c.model,
        messages,
        max_tokens: maxTokens,
        provider: { data_collection: 'deny' },
        ...(c.reasoning_effort ? { reasoning: { effort: c.reasoning_effort } } : {}),
      };
    } else {
      const token = env['CF_WORKERS_AI_EVAL_TOKEN'];
      if (!token) return { result: { error: 'CF_WORKERS_AI_EVAL_TOKEN is not set' } };
      url = `${base}/workers-ai/${c.model}`;
      headers['authorization'] = `Bearer ${token}`;
      body = {
        messages,
        max_tokens: maxTokens,
        ...(c.reasoning_effort ? { reasoning_effort: c.reasoning_effort } : {}),
      };
    }
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    // Status only: response bodies can quote the prompt.
    if (!res.ok) return { result: { error: `HTTP ${String(res.status)}` } };
    /** @type {unknown} */
    const raw = await res.json();
    const r = /** @type {Record<string, unknown>} */ (raw);
    const payload = /** @type {Record<string, unknown>} */ (
      c.transport === 'workers-ai' && r['result'] ? r['result'] : r
    );
    const choices =
      /** @type {{ message?: { content?: unknown }, finish_reason?: unknown }[] | undefined} */ (
        payload['choices']
      );
    const response = payload['response'];
    const text = Array.isArray(choices)
      ? typeof choices[0]?.message?.content === 'string'
        ? choices[0].message.content
        : ''
      : typeof response === 'string'
        ? response
        : JSON.stringify(response ?? '');
    const usage =
      /** @type {{ prompt_tokens?: number, completion_tokens?: number } | undefined} */ (
        payload['usage']
      );
    const prompt = usage?.prompt_tokens ?? 0;
    const completion = usage?.completion_tokens ?? 0;
    const finish = Array.isArray(choices) ? choices[0]?.finish_reason : undefined;
    return {
      stoppedAtLimit: finish === 'length' || finish === 'max_tokens',
      result: {
        output: extractJson(text),
        tokenUsage: { prompt, completion, total: prompt + completion },
      },
    };
  }
}
