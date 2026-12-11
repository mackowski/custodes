/**
 * One chat interface over every model family an agent may ask for free text (ADR 0017): Anthropic
 * through `AnthropicGateway`, OpenAI and Meta models through AI Gateway's OpenRouter provider, and
 * Workers AI models through the `AI` binding. All of them go through the one AI Gateway (ADR 0015).
 *
 * - BYOK only: the OpenRouter key lives in the gateway; we send the gateway token and
 *   `cf-aig-no-wholesale`, so a missing key fails instead of falling back to Unified Billing.
 * - A schema, when given, is passed to providers that can enforce it. The caller still parses with
 *   `parseStructured()`: enforcement differs per provider and is never trusted on its own.
 * - Inside a turn, each call is a `chat` span (ADR 0016) with the same attributes as
 *   `AnthropicGateway`, so all providers read the same in the dashboard.
 */
import { chat, type OperationSpan, type Turn } from '@custodes/core';
import type { AiRunner } from './clef.js';
import { gatewayMetadata } from './metadata.js';
import { withTimeout } from './timeout.js';
import {
  AnthropicGateway,
  clipPayload,
  errorTypeOf,
  openRouterCode,
  GatewayError,
  isGuardrailBlock,
  logGuardrailBlock,
  watchGuardrails,
  type GuardrailBlock,
  ModelOutputError,
} from './gateway.js';

export interface ChatRequest {
  model: string;
  system: string;
  user: string;
  max_tokens: number;
  /**
   * Reasoning effort for models that take one (DeepSeek on Workers AI, OpenRouter reasoning
   * models). Ignored by Anthropic. Omitted: the model's default.
   */
  reasoning_effort?: 'none' | 'low' | 'medium' | 'high' | 'max';
  /** OpenRouter only: the upstream hosts allowed to serve the call, no fallback to others. */
  hosts?: readonly string[];
  /** JSON Schema of the expected answer, for providers that can enforce one. */
  schema?: { name: string; schema: Record<string, unknown> };
  /** Sent as `cf-aig-metadata`: ids only (agentId, runId, subAgent). At most 5 entries. */
  metadata: { agentId: string; runId: string; [k: string]: string };
}

export interface ChatResult {
  text: string;
  /** The model the provider says answered (may differ from the requested alias). */
  model: string;
  usage?: { input_tokens: number; output_tokens: number };
}

export interface ChatModel {
  /** OpenTelemetry `gen_ai.provider.name`. */
  readonly provider: string;
  complete(req: ChatRequest, turn?: Turn): Promise<ChatResult>;
}

const DEFAULT_TIMEOUT_MS = 180_000;
/**
 * Workers AI answers a synchronous call or fails it with HTTP 408 after about 235 s; DeepSeek at
 * high effort needs most of that on a long diff. Just under it, so our timeout names the cause.
 */
const WORKERS_AI_TIMEOUT_MS = 230_000;

function requestPayloads(span: OperationSpan, req: ChatRequest) {
  span.set('gen_ai.request.max_tokens', req.max_tokens);
  if (req.reasoning_effort) span.set('custodes.request.reasoning_effort', req.reasoning_effort);
  span.payload('gen_ai.system_instructions', [{ type: 'text', content: clipPayload(req.system) }]);
  span.payload('gen_ai.input.messages', [
    { role: 'user', parts: [{ type: 'text', content: clipPayload(req.user) }] },
  ]);
}

function resultAttributes(span: OperationSpan, out: ChatResult, finish: string) {
  span.set('gen_ai.response.model', out.model);
  span.set('gen_ai.usage.input_tokens', out.usage?.input_tokens);
  span.set('gen_ai.usage.output_tokens', out.usage?.output_tokens);
  span.payload('gen_ai.output.messages', [
    {
      role: 'assistant',
      parts: [{ type: 'text', content: clipPayload(out.text) }],
      finish_reason: finish,
    },
  ]);
}

/**
 * Reads an OpenAI-style chat completion (`choices[0].message`) or a Workers AI `{response}` answer.
 * Unvalidated JSON from a provider: every field is checked before use.
 */
export function readCompletion(
  raw: unknown,
  requested: string,
): { out: ChatResult; finish: string } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const usage = readUsage(r['usage']);
  const model = typeof r['model'] === 'string' ? r['model'] : requested;
  const choice = Array.isArray(r['choices'])
    ? ((r['choices'][0] ?? {}) as Record<string, unknown>)
    : undefined;
  if (choice) {
    const message = (choice['message'] ?? {}) as Record<string, unknown>;
    const finish =
      typeof choice['finish_reason'] === 'string' ? choice['finish_reason'] : 'unknown';
    if (typeof message['refusal'] === 'string' && message['refusal'])
      throw new ModelOutputError('refusal');
    if (finish === 'content_filter') throw new ModelOutputError('refusal');
    if (finish === 'length') throw new ModelOutputError('max_tokens');
    const text = typeof message['content'] === 'string' ? message['content'] : '';
    return { out: { text, model, ...(usage ? { usage } : {}) }, finish };
  }
  const response = r['response'];
  const text =
    typeof response === 'string'
      ? response
      : response !== undefined && response !== null
        ? JSON.stringify(response)
        : '';
  return { out: { text, model, ...(usage ? { usage } : {}) }, finish: 'stop' };
}

function readUsage(u: unknown): ChatResult['usage'] {
  if (typeof u !== 'object' || u === null) return undefined;
  const o = u as Record<string, unknown>;
  const input = o['prompt_tokens'] ?? o['input_tokens'];
  const output = o['completion_tokens'] ?? o['output_tokens'];
  return typeof input === 'number' && typeof output === 'number'
    ? { input_tokens: input, output_tokens: output }
    : undefined;
}

export interface OpenRouterGatewayConfig {
  accountId: string;
  gatewayId: string;
  gatewayToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** OpenAI-compatible chat completions on OpenRouter, through AI Gateway with the stored key. */
export class OpenRouterGateway implements ChatModel {
  readonly provider = 'openrouter';
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly cfg: OpenRouterGatewayConfig) {
    this.url = `https://gateway.ai.cloudflare.com/v1/${cfg.accountId}/${cfg.gatewayId}/openrouter/v1/chat/completions`;
    // Unbound wrapper: a stored global fetch throws "Illegal invocation" in Workers.
    this.fetchImpl = cfg.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  complete(req: ChatRequest, turn?: Turn): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
      max_tokens: req.max_tokens,
      // Only upstream hosts that neither keep nor train on prompts.
      provider: {
        data_collection: 'deny',
        // Route only to providers that honour response_format, instead of silently ignoring it.
        ...(req.schema ? { require_parameters: true } : {}),
        ...(req.hosts ? { only: req.hosts, allow_fallbacks: false } : {}),
      },
    };
    if (req.reasoning_effort) body['reasoning'] = { effort: req.reasoning_effort };
    if (req.schema) {
      body['response_format'] = {
        type: 'json_schema',
        json_schema: { name: req.schema.name, strict: true, schema: req.schema.schema },
      };
    }
    return chat(turn, { provider: this.provider, model: req.model }, async (span) => {
      requestPayloads(span, req);
      const metadata = gatewayMetadata(req.metadata);
      // The body is read inside the bound: headers that arrive before a stalled body would
      // otherwise end the timeout.
      const res = await withTimeout(this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS, async (signal) => {
        const r = await this.fetchImpl(this.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'cf-aig-authorization': `Bearer ${this.cfg.gatewayToken}`,
            'cf-aig-metadata': JSON.stringify(metadata),
            'cf-aig-no-wholesale': 'true',
          },
          body: JSON.stringify(body),
          signal,
        });
        return { ok: r.ok, status: r.status, text: await r.text() };
      });
      if (!res.ok) {
        const err = new GatewayError(
          res.status,
          res.text.slice(0, 500),
          errorTypeOf(res.text) ?? openRouterCode(res.text),
        );
        if (isGuardrailBlock(err))
          logGuardrailBlock(err.errorType as GuardrailBlock, {
            provider: this.provider,
            model: req.model,
            metadata: req.metadata,
          });
        throw err;
      }
      const { out, finish } = readCompletion(JSON.parse(res.text) as unknown, req.model);
      resultAttributes(span, out, finish);
      return out;
    });
  }
}

export interface WorkersAiChatConfig {
  ai: AiRunner;
  /** AI Gateway id. Required: a blank id throws, so a call can never skip the gateway. */
  gatewayId: string;
  timeoutMs?: number;
}

/** Text generation on Workers AI through the `AI` binding, always naming the gateway. */
export class WorkersAiChat implements ChatModel {
  readonly provider = 'cloudflare.workers_ai';

  constructor(private readonly cfg: WorkersAiChatConfig) {
    if (!cfg.gatewayId.trim()) throw new Error('WorkersAiChat needs an AI Gateway id');
  }

  complete(req: ChatRequest, turn?: Turn): Promise<ChatResult> {
    const inputs: Record<string, unknown> = {
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
      max_tokens: req.max_tokens,
    };
    if (req.reasoning_effort) inputs['reasoning_effort'] = req.reasoning_effort;
    if (req.schema)
      inputs['response_format'] = { type: 'json_schema', json_schema: req.schema.schema };
    return chat(turn, { provider: this.provider, model: req.model }, async (span) => {
      requestPayloads(span, req);
      const metadata = gatewayMetadata(req.metadata);
      const raw = await watchGuardrails(
        { provider: this.provider, model: req.model, metadata: req.metadata },
        () =>
          withTimeout(this.cfg.timeoutMs ?? WORKERS_AI_TIMEOUT_MS, (signal) =>
            this.cfg.ai.run(req.model, inputs, {
              gateway: { id: this.cfg.gatewayId, metadata },
              signal,
            }),
          ),
      );
      const { out, finish } = readCompletion(raw, req.model);
      resultAttributes(span, out, finish);
      return out;
    });
  }
}

/** `AnthropicGateway` behind the same interface; the `chat` span is the gateway's own. */
export class AnthropicChat implements ChatModel {
  readonly provider = 'anthropic';

  // No `thinking` is sent: Opus 5.5 rejects `disabled`, and the model's default applies.
  constructor(private readonly gateway: AnthropicGateway) {}

  async complete(req: ChatRequest, turn?: Turn): Promise<ChatResult> {
    const res = await this.gateway.messages(
      {
        model: req.model,
        system: req.system,
        messages: [{ role: 'user', content: req.user }],
        max_tokens: req.max_tokens,
        metadata: req.metadata,
      },
      turn,
    );
    return { text: AnthropicGateway.text(res), model: res.model, usage: res.usage };
  }
}
