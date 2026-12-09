/**
 * A scripted Messages model for the deep pass (ADR 0027): each call answers the next step of a
 * script, a tool call or a final JSON answer, and records the request it got.
 */
import type { MessagesRequest, MessagesResponse } from '@custodes/llm';

export type DeepStep =
  | { tool: string; input: unknown }
  | { tools: { tool: string; input: unknown }[] }
  | { answer: unknown }
  | { error: Error };

export const USAGE = { input_tokens: 1_000, output_tokens: 200 };

export function response(
  step: Exclude<DeepStep, { error: Error }>,
  n: number,
  usage = USAGE,
): MessagesResponse {
  const calls = 'tool' in step ? [step] : 'tools' in step ? step.tools : [];
  return {
    id: `msg_${String(n)}`,
    model: 'claude-opus-5-5',
    stop_reason: 'answer' in step ? 'end_turn' : 'tool_use',
    content:
      'answer' in step
        ? [{ type: 'text', text: JSON.stringify(step.answer) }]
        : calls.map((c, i) => ({
            type: 'tool_use' as const,
            id: `t${String(n)}_${String(i)}`,
            name: c.tool,
            input: c.input,
          })),
    usage,
  };
}

/** `send` that plays `steps` in order; past the end it answers an empty PASS report. */
export function scriptedSend(
  steps: DeepStep[],
  opts: { usage?: MessagesResponse['usage']; model?: string } = {},
): {
  send: (req: MessagesRequest) => Promise<MessagesResponse>;
  requests: MessagesRequest[];
} {
  const requests: MessagesRequest[] = [];
  return {
    requests,
    send: (req) => {
      requests.push(structuredClone(req));
      const n = requests.length;
      const step = steps[n - 1] ?? { answer: { verdict: 'PASS', findings: [] } };
      if ('error' in step) return Promise.reject(step.error);
      const res = response(step, n, opts.usage);
      return Promise.resolve(opts.model ? { ...res, model: opts.model } : res);
    },
  };
}

/** Every tool_result block the model was sent, in order. */
export function toolResults(requests: readonly MessagesRequest[]): string[] {
  const last = requests.at(-1);
  if (!last) return [];
  return last.messages.flatMap((m) =>
    typeof m.content === 'string'
      ? []
      : m.content.flatMap((b) => (b.type === 'tool_result' ? [b.content] : [])),
  );
}
