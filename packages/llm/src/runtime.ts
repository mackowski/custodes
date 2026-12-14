/**
 * The agent loop (ADR 0023): one model, read tools only, bounded. The runtime, not the agent
 * author, wraps every tool result in `untrusted()` and parses the final answer with
 * `parseStructured()`. It lives in `@custodes/llm` because both helpers do; the dispatcher that
 * routes the result to a side effect is in `@custodes/core`.
 */
import { canonicalJson, sha256Hex, type SpendLedger } from '@custodes/core';
import type { ProgressState, TargetRead, ToolCallRecord } from '@custodes/schema';
import { z } from 'zod';
import {
  AnthropicGateway,
  ModelOutputError,
  type ContentBlockParam,
  type MessageParam,
  type MessagesRequest,
  type MessagesResponse,
} from './gateway.js';
import { parseStructured, StructuredOutputError } from './structured.js';
import { clip, UNTRUSTED_DATA_RULES, untrusted } from './untrusted.js';

/**
 * What a tool returns: its content, the target it read (if any), and `failed` when the read did
 * not return the data (the content then says why).
 */
export interface ToolResult {
  content: string;
  read?: TargetRead;
  failed?: boolean;
}

/**
 * A tool. `run` gets validated arguments; `read` names the target it read, if any. Every call is
 * judged by the supervisor before it runs (#135, ADR 0031) unless the tool is `readOnly`: a read
 * through the broker or the runtime's own `delegate`. A new tool is judged unless someone says
 * otherwise, so forgetting the flag costs a judge call, never a missed check.
 */
export interface RuntimeTool {
  name: string;
  description: string;
  args: z.ZodType;
  readOnly?: true;
  run(args: unknown): Promise<ToolResult>;
}

/** Typed helper: `run` sees the parsed arguments of its own schema. */
export function defineTool<A extends z.ZodType>(t: {
  name: string;
  description: string;
  args: A;
  readOnly?: true;
  run(args: z.infer<A>): Promise<ToolResult>;
}): RuntimeTool {
  return t;
}

export type StopReason =
  | 'rounds'
  | 'budget'
  | 'repeat'
  | 'undeclared_tool'
  | 'invalid_args'
  | 'halted'
  | 'invalid_output'
  /** The wall-time cap (`caps.ms`) passed. */
  | 'time'
  /** The host's `shouldStop` said its stored state no longer wants this run (ADR 0026). */
  | 'superseded'
  /** The supervisor stopped a tool call that did not fit the agent's definition (#135). */
  | 'supervisor'
  /** Something threw (transport, a read, the store): set by the host, never with error text. */
  | 'error'
  /** The AI Gateway's guardrails blocked a model request or answer (ADR 0028, #136): set by the host. */
  | 'guardrail_blocked';

export interface LoopInput<S extends z.ZodType> {
  model: string;
  system: string;
  /** The trusted task (from code or the operator), never text read from GitHub. */
  task: string;
  tools: readonly RuntimeTool[];
  output: S;
  /** `ms`: wall time of the whole run, restarts included; unset means no time cap. */
  caps: { rounds: number; usd: number; ms?: number };
  maxTokens: number;
  metadata: { agentId: string; runId: string };
  /** Set on a restart: what earlier runs did, as code recorded it. */
  progress?: ProgressState;
}

export interface LoopDeps {
  send(req: MessagesRequest): Promise<MessagesResponse>;
  /** Throws when the agent, the fleet or this run is halted (`CustodesAgent.guard()`). */
  guard(): Promise<void>;
  /** Milliseconds since the epoch, for the wall-time cap (injected, so tests control time). */
  now(): number;
  /**
   * Asked before every round and every tool call: true stops the run cleanly as `superseded` (a
   * throw from `guard` would be a halt). For a host whose stored state can take the work away
   * (ADR 0026).
   */
  shouldStop?(): Promise<boolean>;
  /** USD for one response's usage. */
  /** `model`: the model that answered (a fallback may differ from the one asked for). */
  costOf(usage: MessagesResponse['usage'], model?: string): number;
  /**
   * The agent tree's daily spend (ADR 0023: $3/day per tree). Children share their parent's
   * ledger, so one budget covers the whole tree. Required, so a host cannot run without it.
   */
  daily: { ledger: SpendLedger; usd: number };
  /**
   * The supervisor (#135, ADR 0031), asked before every tool call that is not `readOnly`: false
   * stops the run as `supervisor` without running the tool. Required, so no host can leave it out
   * (`CustodesAgent.supervise` in agents; evals and smoke tests pass their own).
   */
  supervise(step: { tool: string; args: unknown }): Promise<boolean>;
  /** The run event channel (ADR 0023): one event per model turn and per tool call. Required. */
  record(e: {
    round: number;
    tool: string | null;
    args: unknown;
    resultSize: number;
    modelText: string;
  }): Promise<void> | void;
}

interface RunState {
  progress: ProgressState;
  reads: TargetRead[];
  usd: number;
  rounds: number;
  /**
   * A read of this run failed or its result was clipped, so the model may not have seen the whole
   * item (a linked PR hidden by a flood of events): its actions never run directly (#132 cutover;
   * security review of #178, round 4).
   */
  incomplete: boolean;
}
export type LoopResult<T> =
  ({ ok: true; output: T } & RunState) | ({ ok: false; stop: StopReason } & RunState);

/** The same tool with the same arguments this many times in one run stops it (loop detection). */
export const MAX_IDENTICAL_CALLS = 3;
/**
 * Tool calls in one model response. The round cap counts model calls only, so without this one
 * response could start every child or exhaust GitHub's search quota (security review of #140, M3).
 */
export const MAX_CALLS_PER_ROUND = 8;
/**
 * Characters of one tool result the model sees. Every later round resends it, so an unclipped
 * diff could spend a run's budget in one round (security review of #140, M1). The hash covers the
 * whole result.
 */
export const MAX_TOOL_RESULT_CHARS = 40_000;
/** Restarts after a round cap before the run is escalated to the operator (ADR 0023). */
export const MAX_RESTARTS = 2;

/**
 * How the final answer must look: one JSON object for the output schema, and nothing else. Built
 * by code from the schema (trusted); the same text on every round, so it caches.
 */
export function outputContract(output: z.ZodType): string {
  return `When you have finished calling tools, answer with exactly one JSON object as plain text and no other text. The answer is never a tool call: there is no answer tool (no "json" tool). It must match this JSON Schema (every required field present, no other fields):\n${JSON.stringify(z.toJSONSchema(output, { io: 'input', unrepresentable: 'any' }))}`;
}

/** One run: rounds of model call → tool calls → results, until an answer or a stop. */
export async function runLoop<S extends z.ZodType>(
  input: LoopInput<S>,
  deps: LoopDeps,
  spentUsd = 0,
  /** When the whole run began (`runWithRestarts` passes it on, so restarts share `caps.ms`). */
  startedAt = deps.now(),
): Promise<LoopResult<z.infer<S>>> {
  const progress: ProgressState = input.progress ?? { calls: [], restarts: 0 };
  /** This run's calls: the loop limit is per run, so a restart may read the same item again. */
  const runCalls: ToolCallRecord[] = [];
  const state: RunState = {
    progress: { ...progress, calls: [...progress.calls] },
    reads: [],
    usd: spentUsd,
    rounds: 0,
    incomplete: false,
  };
  const stop = (reason: StopReason): LoopResult<z.infer<S>> => ({
    ok: false,
    stop: reason,
    ...state,
  });
  const outOfTime = () => input.caps.ms !== undefined && deps.now() - startedAt >= input.caps.ms;
  const byName = new Map(input.tools.map((t) => [t.name, t]));
  const tools = input.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: z.toJSONSchema(t.args),
  }));
  const messages: MessageParam[] = [{ role: 'user', content: firstMessage(input) }];
  // The answer's contract, from the same zod schema that validates it: without it the model
  // guesses field names and optionality, and every answer can fail as invalid_output (#168 evals).
  const system = `${input.system}\n\n${UNTRUSTED_DATA_RULES}\n\n${outputContract(input.output)}`;

  for (;;) {
    if (state.rounds >= input.caps.rounds) return stop('rounds');
    if (state.usd >= input.caps.usd) return stop('budget');
    if (outOfTime()) return stop('time');
    if ((await deps.daily.ledger.spentToday()) >= deps.daily.usd) return stop('budget');
    try {
      await deps.guard();
    } catch {
      return stop('halted');
    }
    if (await deps.shouldStop?.()) return stop('superseded');
    state.rounds++;
    let res: MessagesResponse;
    try {
      res = await deps.send({
        model: input.model,
        system,
        messages,
        max_tokens: input.maxTokens,
        tools,
        metadata: input.metadata,
      });
    } catch (err) {
      if (err instanceof ModelOutputError) {
        // A refused or cut-off answer is still paid for: count it before stopping.
        if (err.usage) {
          const cost = deps.costOf(err.usage, err.model);
          state.usd += cost;
          await deps.daily.ledger.add(cost);
        }
        return stop('invalid_output');
      }
      throw err;
    }
    const cost = deps.costOf(res.usage, res.model);
    state.usd += cost;
    await deps.daily.ledger.add(cost);

    const calls = AnthropicGateway.toolUses(res);
    await deps.record({
      round: state.rounds,
      tool: null,
      args: null,
      resultSize: 0,
      modelText: AnthropicGateway.text(res),
    });
    if (calls.length === 0) {
      try {
        return {
          ok: true,
          output: parseStructured(input.output, AnthropicGateway.text(res)),
          ...state,
        };
      } catch (err) {
        if (err instanceof StructuredOutputError) return stop('invalid_output');
        throw err;
      }
    }
    if (state.usd >= input.caps.usd) return stop('budget');
    if (calls.length > MAX_CALLS_PER_ROUND) return stop('invalid_args');

    // Check every call before running any: a response is all-or-nothing.
    const checked: { id: string; tool: RuntimeTool; args: unknown; argsHash: string }[] = [];
    for (const call of calls) {
      const tool = byName.get(call.name);
      if (!tool) {
        // The name the model asked for, so the stop can be diagnosed from the event channel
        // (untrusted data, ADR 0023). Sonnet 5.5 answered through a made-up `json` tool (#178).
        const name = /^[A-Za-z0-9_-]{1,64}$/.test(call.name) ? call.name : 'invalid';
        await deps.record({
          round: state.rounds,
          tool: `undeclared:${name}`,
          args: null,
          resultSize: 0,
          modelText: '',
        });
        return stop('undeclared_tool');
      }
      const parsed = tool.args.safeParse(call.input);
      if (!parsed.success) return stop('invalid_args');
      const argsHash = await sha256Hex(canonicalJson({ tool: call.name, args: parsed.data }));
      const seen =
        runCalls.filter((c) => c.name === call.name && c.argsHash === argsHash).length +
        checked.filter((c) => c.tool.name === call.name && c.argsHash === argsHash).length;
      if (seen + 1 >= MAX_IDENTICAL_CALLS) return stop('repeat');
      checked.push({ id: call.id, tool, args: parsed.data, argsHash });
    }

    const results: ContentBlockParam[] = [];
    for (const c of checked) {
      if (outOfTime()) return stop('time');
      // Guard again before a tool runs: a delegate call starts a child run (ADR 0023).
      try {
        await deps.guard();
      } catch {
        return stop('halted');
      }
      if (await deps.shouldStop?.()) return stop('superseded');
      if (
        c.tool.readOnly !== true &&
        !(await deps.supervise({ tool: c.tool.name, args: c.args }))
      ) {
        await deps.record({
          round: state.rounds,
          tool: `supervisor:${c.tool.name}`,
          args: c.args,
          resultSize: 0,
          modelText: '',
        });
        return stop('supervisor');
      }
      const out = await c.tool.run(c.args);
      if (out.read) state.reads.push(out.read);
      if (out.failed === true || out.content.length > MAX_TOOL_RESULT_CHARS)
        state.incomplete = true;
      await deps.record({
        round: state.rounds,
        tool: c.tool.name,
        args: c.args,
        resultSize: out.content.length,
        modelText: '',
      });
      const record: ToolCallRecord = {
        name: c.tool.name,
        argsHash: c.argsHash,
        resultHash: await sha256Hex(out.content),
      };
      state.progress.calls.push(record);
      runCalls.push(record);
      results.push({
        type: 'tool_result',
        tool_use_id: c.id,
        content: untrusted(`tool:${c.tool.name}`, clip(out.content, MAX_TOOL_RESULT_CHARS)),
      });
    }
    messages.push({ role: 'assistant', content: res.content as ContentBlockParam[] });
    messages.push({ role: 'user', content: results });
  }
}

/**
 * Runs, and after a round cap starts a fresh run from the trusted task plus the code-computed
 * progress, at most MAX_RESTARTS times; then `escalate`. Spend carries over between runs.
 */
export async function runWithRestarts<S extends z.ZodType>(
  input: LoopInput<S>,
  deps: LoopDeps,
): Promise<LoopResult<z.infer<S>> | ({ ok: false; stop: 'escalate' } & RunState)> {
  const startedAt = deps.now();
  let result = await runLoop(input, deps, 0, startedAt);
  while (!result.ok && result.stop === 'rounds') {
    if (result.progress.restarts >= MAX_RESTARTS) return { ...result, stop: 'escalate' };
    const progress = { ...result.progress, restarts: result.progress.restarts + 1 };
    const next = await runLoop({ ...input, progress }, deps, result.usd, startedAt);
    // A read that failed or was clipped in an earlier attempt still counts: the restart note
    // carries counts only, so the last attempt may not have re-read it (security review r3 of #188).
    result = { ...next, incomplete: next.incomplete || result.incomplete };
  }
  return result;
}

/** The task, plus on a restart a note built only from ids and counts. */
function firstMessage(input: LoopInput<z.ZodType>): string {
  const p = input.progress;
  if (!p || p.restarts === 0) return input.task;
  return [
    input.task,
    '',
    `This is restart ${String(p.restarts)} of ${String(MAX_RESTARTS)} after the round cap.`,
    `Tool calls already made in earlier runs: ${String(p.calls.length)}. Delegating an item again returns its earlier result.`,
  ].join('\n');
}
