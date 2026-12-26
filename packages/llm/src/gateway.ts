/**
 * Anthropic Messages API through Cloudflare AI Gateway.
 *
 * - BYOK: the Anthropic key lives in AI Gateway, not in the Worker. We only send the gateway
 *   token (`cf-aig-authorization`).
 * - Every request carries `cf-aig-metadata` (agentId, runId) for attribution in the gateway logs.
 * - The gateway evaluates prompts and responses with Guardrails (ADR 0028,
 *   infra/terraform/envs/prod/main.tf): prompts FLAG only; answers BLOCK on S1–S5 and S8–S13,
 *   error 2017, which `gatewayFailure` names and logs. No DLP and no spend limits are configured;
 *   the gateway's rate limit is the only cap there.
 * - The stored key is found, not configured: the first call names alias `default` explicitly, and
 *   when the gateway answers that there is none but exactly one other alias exists, that alias is
 *   used (and remembered per isolate). With several aliases the call fails rather than guess
 *   between keys. The alias is always named: since 2026-11 a call without one gets 2044 ("provider
 *   credentials are required"), which does not list the configured aliases.
 * - Inside a turn, each call is a `chat` span (ADR 0016).
 */
import { chat, type OperationSpan, type Turn } from '@custodes/core';
import { gatewayMetadata } from './metadata.js';
import { withTimeout } from './timeout.js';

export interface GatewayConfig {
  accountId: string;
  gatewayId: string;
  /** Token for an authenticated gateway. */
  gatewayToken: string;
  fetchImpl?: typeof fetch;
  /** Bound on one call, alias retry and body read included. Default `ANTHROPIC_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/**
 * Without a bound a stalled call never throws, so a caller's fallback never runs and a poll is
 * held open. The slowest of 3,127 calls in the gateway logs (2026-09-28 to 2026-11-17) took 78 s
 * (Opus, 8,960 output tokens); this leaves more than twice that.
 */
export const ANTHROPIC_TIMEOUT_MS = 180_000;

/** A block of a multi-part message (Messages API): text, a tool call, or a tool's result. */
export type ContentBlockParam =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

export interface MessageParam {
  role: 'user' | 'assistant';
  content: string | ContentBlockParam[];
}

/** A tool the model may call; `input_schema` is JSON Schema (from zod's `toJSONSchema`). */
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** A tool call the model asked for. `input` is model output: validate it before use. */
export interface ToolUse {
  id: string;
  name: string;
  input: unknown;
}

/**
 * Deliberately no `temperature`, `top_p` or `top_k`: current Claude models (Sonnet 5, Opus 5.x,
 * Fable) reject them with HTTP 400 ("`temperature` is deprecated for this model"). Determinism
 * comes from a strict output schema and validation, not sampling parameters.
 */
export interface MessagesRequest {
  model: string;
  system: string;
  messages: MessageParam[];
  max_tokens: number;
  /**
   * Adaptive thinking spends output tokens before the answer and counts against `max_tokens`.
   * Short classification calls disable it so a small budget cannot be consumed by thinking.
   */
  thinking?: { type: 'disabled' } | { type: 'adaptive' };
  /** Read tools offered to the model (agent runtime, ADR 0023). */
  tools?: ToolDefinition[];
  metadata: { agentId: string; runId: string; [k: string]: string };
}

export type ContentBlock = { type: 'text'; text: string } | { type: string; [k: string]: unknown };

export interface MessagesResponse {
  id: string;
  model: string;
  stop_reason: string | null;
  content: ContentBlock[];
  usage: { input_tokens: number; output_tokens: number };
}

/** Transport or API failure. `errorType` is the provider's error class (e.g. invalid_request_error). */
export class GatewayError extends Error {
  constructor(
    readonly status: number,
    detail: string,
    readonly errorType?: string,
  ) {
    super(`AI Gateway ${status}${errorType ? ` ${errorType}` : ''}: ${detail}`);
    this.name = 'GatewayError';
  }
}

/** Anthropic's account-wide credit error, identified only on its own gateway endpoint. */
export class AnthropicCreditError extends GatewayError {
  constructor(detail: string) {
    super(400, detail, 'anthropic_credit_balance');
    this.name = 'AnthropicCreditError';
  }
}

function isAnthropicCreditError(status: number, body: string): boolean {
  if (status !== 400 || guardrailBlockOf(body)) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null) return false;
    const response = parsed as { type?: unknown; error?: { type?: unknown; message?: unknown } };
    return (
      response.type === 'error' &&
      response.error?.type === 'invalid_request_error' &&
      response.error.message ===
        'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'
    );
  } catch {
    return false;
  }
}

/** The model answered but the answer is unusable for this input (refused or cut off). */
export class ModelOutputError extends Error {
  constructor(
    readonly reason: 'refusal' | 'max_tokens',
    /** The paid usage of the unusable answer, so a budget still counts it (ADR 0023). */
    readonly usage?: MessagesResponse['usage'],
    /** The model that gave it, when not the one asked for (a fallback): priced as itself. */
    readonly model?: string,
  ) {
    super(`model output unusable: ${reason}`);
    this.name = 'ModelOutputError';
  }
}

/** OpenRouter's `error.code` (a number or a short code), without keeping any message text. */
export function openRouterCode(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    const c = (parsed as { error?: { code?: unknown } }).error?.code;
    if (typeof c === 'number') return String(c);
    // Only `guardrailBlockOf` names a block: an upstream string cannot pass for one.
    return typeof c === 'string' && /^[a-z0-9_]{1,60}$/i.test(c) && !/guardrail_/i.test(c)
      ? c
      : undefined;
  } catch {
    return undefined;
  }
}

/** An AI Gateway guardrail block (ADR 0028): 2016 on the prompt, 2017 on the response. */
export type GuardrailBlock = 'guardrail_prompt_blocked' | 'guardrail_response_blocked';

const GUARDRAIL_CODES: Record<number, GuardrailBlock> = {
  2016: 'guardrail_prompt_blocked',
  2017: 'guardrail_response_blocked',
};

/**
 * The guardrail block an AI Gateway error body reports, from its numeric code only, never its text.
 * Cloudflare documents the codes but not the body, so every place the gateway puts a code is read:
 * `internalCode`, `code`, and `code` in `error` or `errors` (an object or a list).
 */
export function guardrailBlockOf(body: string): GuardrailBlock | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const o = parsed as Record<string, unknown>;
  const codes: unknown[] = [o['internalCode'], o['code']];
  for (const e of [o['error'], o['errors']]) {
    for (const item of Array.isArray(e) ? e : [e]) {
      if (typeof item === 'object' && item !== null) codes.push((item as { code?: unknown }).code);
    }
  }
  for (const c of codes) {
    const block = typeof c === 'number' ? GUARDRAIL_CODES[c] : undefined;
    if (block) return block;
  }
  return undefined;
}

/**
 * The guardrail block behind an error thrown by the Workers AI binding (`env.AI.run` with a
 * gateway), which carries no body: its message names the code or the documented reason.
 */
export function guardrailBlockOfError(err: unknown): GuardrailBlock | undefined {
  if (!(err instanceof Error)) return undefined;
  const m = err.message;
  // The code only where the binding puts one ("2016: ..." or "AiError: 2016: ..."), never a number
  // elsewhere in the message, such as a token count in an input-length error.
  if (/(?:^|:\s*)2016:/.test(m) || /prompt blocked due to security configurations/i.test(m))
    return 'guardrail_prompt_blocked';
  if (/(?:^|:\s*)2017:/.test(m) || /response blocked due to security configurations/i.test(m))
    return 'guardrail_response_blocked';
  return undefined;
}

/** Whether `err` is a guardrail block: never a provider outage, never retried on another model. */
export function isGuardrailBlock(err: unknown): boolean {
  return (
    err instanceof GatewayError &&
    (err.errorType === 'guardrail_prompt_blocked' || err.errorType === 'guardrail_response_blocked')
  );
}

/**
 * One structured log line per guardrail block, the same for every agent (#136): ids and enums only,
 * never the prompt, the answer or the gateway's message. Search Workers Observability for
 * `llm.guardrail_blocked`.
 */
export function logGuardrailBlock(block: GuardrailBlock, where: ModelCallSite): void {
  console.warn(
    JSON.stringify({
      event: 'llm.guardrail_blocked',
      direction: block === 'guardrail_prompt_blocked' ? 'prompt' : 'response',
      provider: where.provider,
      model: where.model,
      agentId: where.metadata.agentId,
      runId: where.metadata.runId,
    }),
  );
}

/** Where a model request went, for the block log line: ids and names only. */
export interface ModelCallSite {
  provider: string;
  model: string;
  metadata: { agentId: string; runId: string };
}

/**
 * The `GatewayError` for a failed HTTP response of the gateway, the one place every HTTP client
 * builds it: `errorType` names a guardrail block (`errorTypeOf`), and a block is logged once.
 */
export function gatewayFailure(
  status: number,
  text: string,
  where: ModelCallSite,
  errorType: string | undefined = errorTypeOf(text) ?? openRouterCode(text),
  detailChars = 500,
): GatewayError {
  const err = new GatewayError(status, text.slice(0, detailChars), errorType);
  if (isGuardrailBlock(err)) logGuardrailBlock(err.errorType as GuardrailBlock, where);
  return err;
}

/**
 * A Workers AI binding call (`env.AI.run` with a gateway), which throws without a body: a block is
 * read from the error's message, logged once and rethrown as a `GatewayError` naming it (status
 * 400: the request's own refusal, never an outage). Any other error passes through unchanged.
 */
export async function watchGuardrails<T>(where: ModelCallSite, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    // A GatewayError is already classified from its body; its message may hold provider text.
    if (err instanceof GatewayError) throw err;
    const block = guardrailBlockOfError(err);
    if (!block) throw err;
    logGuardrailBlock(block, where);
    throw new GatewayError(400, 'blocked by AI Gateway guardrails', block);
  }
}

/**
 * Extracts the error class from an error body without keeping any message text: a guardrail block
 * (`guardrailBlockOf`), the provider's `error.type`, or `aig_<code>` for AI Gateway's own errors
 * (e.g. `aig_2044`, no BYOK key named).
 */
export function errorTypeOf(body: string): string | undefined {
  const block = guardrailBlockOf(body);
  if (block) return block;
  try {
    const parsed = JSON.parse(body) as { error?: { type?: unknown }; internalCode?: unknown };
    const t = parsed.error?.type;
    if (typeof t === 'string' && /^[a-z_]{1,60}$/.test(t) && !t.includes('guardrail_')) return t;
    const code = parsed.internalCode;
    return Number.isInteger(code) && (code as number) > 0 && (code as number) < 1e6
      ? `aig_${String(code)}`
      : undefined;
  } catch {
    return undefined;
  }
}

/** AI Gateway's error for a BYOK alias the provider does not have. */
const BYOK_ALIAS_MISSING = 2040;
/** The alias named until another one is discovered. */
const DEFAULT_BYOK_ALIAS = 'default';
const BYOK_ALIAS = /^[A-Za-z0-9_-]{1,64}$/;
const ALIASES_PREFIX = 'Configured aliases: ';

/**
 * When `body` is AI Gateway's "no BYOK credential named …" error, the aliases it says are
 * configured; otherwise undefined. A malformed name makes the list empty, so it is never used.
 */
export function byokAliasesOf(body: string): string[] | undefined {
  try {
    const parsed = JSON.parse(body) as { internalCode?: unknown; message?: unknown };
    if (parsed.internalCode !== BYOK_ALIAS_MISSING || typeof parsed.message !== 'string')
      return undefined;
    // indexOf, not a regex: the message is not ours, and `/…: (.*)$/` backtracks polynomially.
    const at = parsed.message.indexOf(ALIASES_PREFIX);
    const list = at < 0 ? '' : parsed.message.slice(at + ALIASES_PREFIX.length, at + 2000);
    const aliases = [...list.matchAll(/'([^']*)'/g)].map((m) => m[1] ?? '');
    return aliases.every((a) => BYOK_ALIAS.test(a)) ? aliases : [];
  } catch {
    return undefined;
  }
}

/** BYOK alias found per gateway URL, for this isolate. A renamed key is found again on its 2040. */
const discoveredAliases = new Map<string, string>();

/**
 * Longest text recorded in one payload attribute. Workers traces dropped whole `chat` spans when
 * their payloads were large (25-60k characters seen, sandbox#64). A `chat` span has three payload
 * attributes (system, input, output), so 8k each keeps a span under the lowest size seen dropped.
 */
export const PAYLOAD_MAX_CHARS = 8_000;

/** Cuts a payload text to PAYLOAD_MAX_CHARS and says how much was left out. */
export function clipPayload(text: string, max = PAYLOAD_MAX_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... ${String(text.length - max)} characters not recorded]`;
}

export class AnthropicGateway {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly cfg: GatewayConfig) {
    this.url = `https://gateway.ai.cloudflare.com/v1/${cfg.accountId}/${cfg.gatewayId}/anthropic/v1/messages`;
    // Never store the global fetch as a method: calling it with `this` bound throws
    // "Illegal invocation" in Workers. Wrap it in a function instead.
    this.fetchImpl = cfg.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** One request, with the single BYOK alias retry, read to the end: everything the timeout bounds. */
  private async exchange(
    headers: Record<string, string>,
    body: Omit<MessagesRequest, 'metadata'>,
    signal: AbortSignal,
    span: OperationSpan,
    where: ModelCallSite,
  ): Promise<MessagesResponse> {
    const send = (alias: string) =>
      this.fetchImpl(this.url, {
        method: 'POST',
        headers: { ...headers, 'cf-aig-byok-alias': alias },
        body: JSON.stringify(body),
        signal,
      });
    const known = discoveredAliases.get(this.url) ?? DEFAULT_BYOK_ALIAS;
    let res = await send(known);
    if (!res.ok) {
      let text = await res.text();
      const aliases = byokAliasesOf(text);
      if (aliases) {
        discoveredAliases.delete(this.url);
        const only = aliases.length === 1 ? aliases[0] : undefined;
        if (only !== undefined && only !== known) {
          discoveredAliases.set(this.url, only);
          span.set('custodes.byok_alias_discovered', true);
          res = await send(only);
          if (!res.ok) text = await res.text();
        }
      }
      if (!res.ok && isAnthropicCreditError(res.status, text))
        throw new AnthropicCreditError(text.slice(0, 500));
      if (!res.ok)
        throw gatewayFailure(
          res.status,
          text,
          where,
          byokAliasesOf(text) ? 'byok_alias_missing' : errorTypeOf(text),
        );
    }
    return res.json<MessagesResponse>();
  }

  async messages(req: MessagesRequest, turn?: Turn): Promise<MessagesResponse> {
    const { metadata, ...body } = req;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      'cf-aig-authorization': `Bearer ${this.cfg.gatewayToken}`,
      'cf-aig-metadata': JSON.stringify(gatewayMetadata(metadata)),
      // Use only our stored (BYOK) key; if it is missing, fail instead of silently falling back
      // to Cloudflare Unified Billing credentials.
      'cf-aig-no-wholesale': 'true',
    };
    return chat(turn, { provider: 'anthropic', model: req.model }, async (span) => {
      span.set('gen_ai.request.max_tokens', req.max_tokens);
      span.payload('gen_ai.system_instructions', [
        { type: 'text', content: clipPayload(req.system) },
      ]);
      // A runtime loop resends the whole history every round, and a span attribute past ADR
      // 0016's limit is dropped whole. Record only the newest two messages (the last tool-use turn
      // and its results, or the one request), each clipped: every round traces what is new, with
      // its own role (security review round 2 of #140). The two share one attribute's budget, so
      // two messages get half each (round 3).
      const asText = (m: MessageParam) =>
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const newest = req.messages.slice(-2);
      const partMax = PAYLOAD_MAX_CHARS / newest.length;
      span.payload(
        'gen_ai.input.messages',
        newest.map((m) => ({
          role: m.role,
          parts: [{ type: 'text', content: clipPayload(asText(m), partMax) }],
        })),
      );
      const out = await withTimeout(this.cfg.timeoutMs ?? ANTHROPIC_TIMEOUT_MS, (signal) =>
        this.exchange(headers, body, signal, span, {
          provider: 'anthropic',
          model: req.model,
          metadata,
        }),
      );
      span.set('gen_ai.response.id', out.id);
      span.set('gen_ai.response.model', out.model);
      // Unvalidated JSON: a 200 without usage must not fail the call because of a span.
      const usage = out.usage as MessagesResponse['usage'] | undefined;
      span.set('gen_ai.usage.input_tokens', usage?.input_tokens);
      span.set('gen_ai.usage.output_tokens', usage?.output_tokens);
      span.payload('gen_ai.output.messages', [
        {
          role: 'assistant',
          parts: [{ type: 'text', content: clipPayload(AnthropicGateway.text(out)) }],
          finish_reason: out.stop_reason ?? 'unknown',
        },
      ]);
      // A refusal or a cut-off answer has no usable text; say so instead of failing later in parsing.
      if (out.stop_reason === 'refusal') throw new ModelOutputError('refusal', usage);
      if (out.stop_reason === 'max_tokens') throw new ModelOutputError('max_tokens', usage);
      return out;
    });
  }

  /** The tool calls in a response, in order. Malformed blocks are dropped, never guessed at. */
  static toolUses(res: MessagesResponse): ToolUse[] {
    const out: ToolUse[] = [];
    for (const c of res.content) {
      if (c.type !== 'tool_use') continue;
      const { id, name, input } = c as { id?: unknown; name?: unknown; input?: unknown };
      if (typeof id === 'string' && typeof name === 'string') out.push({ id, name, input });
    }
    return out;
  }

  /** Convenience: the concatenated text blocks of a response (thinking blocks are skipped). */
  static text(res: MessagesResponse): string {
    return res.content
      .map((c) => (c.type === 'text' && typeof c.text === 'string' ? c.text : ''))
      .join('');
  }
}
