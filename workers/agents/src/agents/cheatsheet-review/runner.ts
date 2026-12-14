/**
 * Runs one role (a reviewer, the scope classifier or the judge) as a sub-agent of the turn
 * (ADR 0016 amendment): `invoke_agent <role>` with its model calls under it. The primary model
 * gets one retry on HTTP 429 and one chance to repair an answer that does not parse; any other
 * failure moves to the role's fallback, which is reported, never silent (ADR 0017). When the
 * primary ran out of tokens or time, the fallback runs with low effort and a larger budget:
 * retrying the setting that failed would fail the same way (#79.6, #2884, #161).
 */
import type { z } from 'zod';
import { AgentHaltedError, errorType, invokeSubAgent, type Turn } from '@custodes/core';
import {
  ChatTimeoutError,
  GatewayError,
  isGuardrailBlock,
  ModelOutputError,
  parseStructured,
  StructuredOutputError,
  type ChatModel,
  type ReviewModel,
  type ReviewModelName,
} from '@custodes/llm';
import {
  LINEUP,
  model,
  WORKERS_AI_MAX_TOKENS,
  type Casting,
  type Role,
  type RoleOutcome,
} from './lineup.js';

/** #79.9: the role whose answer saw an injection is visible on its own span, not only the root. */
function markInjection(span: { set(key: string, value: boolean): void }, answer: unknown): void {
  const seen =
    typeof answer === 'object' &&
    answer !== null &&
    (answer as { injectionSeen?: unknown }).injectionSeen === true;
  span.set('custodes.review.injection_seen', seen);
}

/**
 * Fallback settings after the primary ran out of tokens: half again the budget, and low effort only
 * for roles that set an effort at all (a role on the model default, such as the primary security
 * reviewer, is never pushed to low by a long input).
 */
export function fallbackAfterMaxTokens(c: Casting): Pick<Casting, 'max_tokens' | 'effort'> {
  return {
    ...(c.effort !== undefined ? { effort: 'low' as const } : {}),
    max_tokens: Math.ceil(c.max_tokens * 1.5),
  };
}

export interface RunnerDeps {
  clients: Record<ReviewModel['transport'], ChatModel>;
  /** Kill switch: called before every model call. */
  guard: () => Promise<void>;
  /** Limits concurrent model calls (AI Gateway's rate limit is shared by every agent). */
  limit: <T>(work: () => Promise<T>) => Promise<T>;
  sleep: (ms: number) => Promise<void>;
  agentId: string;
  runId: string;
  /** The reviewed repository, sent as gateway metadata for per-repository cost (AISVS 12.2.5). */
  repo?: string;
  turn: Turn | undefined;
}

export interface RoleResult<T> {
  outcome: RoleOutcome;
  answer?: T;
}

const REPAIR = `Your previous answer could not be parsed as the JSON object described above. Answer again with that JSON object only, nothing else.`;

/** A tiny semaphore. */
export function limiter(max: number): RunnerDeps['limit'] {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (work) => {
    // A released slot passes straight to the next waiter, so a new caller cannot take it in
    // between (reviews share one limiter per object since ADR 0026).
    if (active >= max) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

async function ask<S extends z.ZodType>(
  deps: RunnerDeps,
  role: Role,
  name: ReviewModelName,
  schema: S,
  system: string,
  user: string,
  sub: Turn | undefined,
  override?: Pick<Casting, 'max_tokens' | 'effort'>,
): Promise<z.infer<S>> {
  const m = model(name);
  const maxTokens = override?.max_tokens ?? LINEUP[role].max_tokens;
  const effort = override?.effort ?? LINEUP[role].effort;
  const call = (prompt: string) =>
    // The kill switch is checked after the slot is taken: a call that waited behind another
    // review's calls (they share the limiter, ADR 0026) must not run once the agent is halted.
    deps.limit(async () => {
      await deps.guard();
      return deps.clients[m.transport].complete(
        {
          model: m.id,
          system,
          user: prompt,
          max_tokens: maxTokens,
          ...(effort ? { reasoning_effort: effort } : {}),
          ...(m.hosts ? { hosts: m.hosts } : {}),
          metadata: {
            agentId: deps.agentId,
            runId: deps.runId,
            subAgent: role,
            ...(deps.repo !== undefined ? { repo: deps.repo } : {}),
          },
        },
        sub,
      );
    });
  let res;
  try {
    res = await call(user);
  } catch (err) {
    if (!(err instanceof GatewayError) || err.status !== 429 || isGuardrailBlock(err)) throw err;
    await deps.sleep(2_000);
    res = await call(user);
  }
  try {
    return parseStructured(schema, res.text);
  } catch (err) {
    if (!(err instanceof StructuredOutputError)) throw err;
    const again = await call(`${user}\n\n${REPAIR}`);
    return parseStructured(schema, again.text);
  }
}

export async function runRole<S extends z.ZodType>(
  deps: RunnerDeps,
  role: Role,
  schema: S,
  system: string,
  user: string,
): Promise<RoleResult<z.infer<S>>> {
  return invokeSubAgent(deps.turn, role, async (sub, span) => {
    const { primary, fallback } = LINEUP[role];
    try {
      const answer = await ask(deps, role, primary, schema, system, user, sub);
      span.set('custodes.review.model', primary);
      markInjection(span, answer);
      return { outcome: { role, status: 'ran', model: primary }, answer };
    } catch (first) {
      if (first instanceof AgentHaltedError) throw first;
      const why = errorType(first);
      span.set('custodes.review.failed_model', primary);
      span.set('custodes.review.failed_why', why);
      // ADR 0028 (#136): the gateway's guardrails refused this text. The fallback would get the
      // same text, and the text must not pick the model, so the role is unavailable.
      if (isGuardrailBlock(first)) {
        span.set('custodes.review.unavailable', why);
        return { outcome: { role, status: 'unavailable', tried: [primary], why } };
      }
      const outOfTokens = first instanceof ModelOutputError && first.reason === 'max_tokens';
      // A timeout is long reasoning too (OWASP 3022, 3038): the fallback gets the larger budget,
      // but the model that ran out of time gets no second try.
      const outOfTime = first instanceof ChatTimeoutError;
      const override = outOfTokens || outOfTime ? fallbackAfterMaxTokens(LINEUP[role]) : undefined;
      if (override) {
        span.set(
          'custodes.review.fallback_settings',
          override.effort ? 'low effort, larger budget' : 'larger budget',
        );
      }
      // #161 item 21 (decisions on #161): reasoning that ran out of tokens gets one more try on the
      // same model with the larger budget before the provider changes (the AI Gateway logs showed
      // long, sound reasoning cut at the limit, not a loop).
      const retryFits =
        model(primary).transport !== 'workers-ai' ||
        (override?.max_tokens ?? 0) <= WORKERS_AI_MAX_TOKENS;
      if (override && outOfTokens && retryFits) {
        try {
          const answer = await ask(deps, role, primary, schema, system, user, sub, override);
          span.set('custodes.review.model', primary);
          span.set('custodes.review.retried', 'larger budget, same model');
          markInjection(span, answer);
          return { outcome: { role, status: 'ran', model: primary }, answer };
        } catch (retry) {
          if (retry instanceof AgentHaltedError) throw retry;
          span.set('custodes.review.retry_failed_why', errorType(retry));
          // A block on the retry ends the role too: the fallback never gets blocked text (#136).
          if (isGuardrailBlock(retry)) {
            const blocked = errorType(retry);
            span.set('custodes.review.unavailable', blocked);
            return { outcome: { role, status: 'unavailable', tried: [primary], why: blocked } };
          }
        }
      }
      try {
        const answer = await ask(deps, role, fallback, schema, system, user, sub, override);
        span.set('custodes.review.model', fallback);
        markInjection(span, answer);
        return {
          outcome: { role, status: 'fallback', model: fallback, failed: primary, why },
          answer,
        };
      } catch (second) {
        if (second instanceof AgentHaltedError) throw second;
        const both = `${why}; ${errorType(second)}`;
        span.set('custodes.review.unavailable', both);
        return { outcome: { role, status: 'unavailable', tried: [primary, fallback], why: both } };
      }
    }
  });
}
