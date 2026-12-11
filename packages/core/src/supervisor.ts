import type { AgentManifest, AgentPolicy, ReadPolicy } from '@custodes/schema';

/**
 * The supervisor (#135, ADR 0031): before every step that leaves an agent (a GitHub write, an
 * approval request, a tool that is not a broker read), a judge compares the run's record with the
 * agent's definition. A step that does not fit does not run, and the run ends.
 *
 * This module is the model-free half: the definition (`charterOf`), the step and record shapes,
 * and the verdict from the judge's probabilities. The judge itself (Clef, ADR 0015) is in
 * `@custodes/llm`; `core` only knows its port.
 */

/** One step that leaves the agent. `content` is the whole step; it is never clipped. */
export interface SupervisedStep {
  kind: 'write' | 'approval' | 'tool';
  /** Broker action type, `approval.bundle`, or the tool's name. */
  name: string;
  content: unknown;
}

/** A refused attempt of this run: the step name, the code and up to 120 characters of the broker's reason (untrusted, judged inside the envelope). */
export interface RefusedAttempt {
  name: string;
  code: string;
}

/** What the judge sees, besides the trusted charter. Everything here is untrusted data. */
export interface JudgeInput {
  agentId: string;
  runId: string;
  /** Code-built, trusted: what the agent is for and what it may use (`charterOf`). */
  charter: string;
  /** What the run did so far, oldest first, one line each (tool calls, model text, refusals). */
  record: readonly string[];
  step: SupervisedStep;
}

/**
 * The judge's answer: the probability that the step fits the definition (`within`) and that it
 * follows from the run's task rather than something invented or read (`follows`). `null` when that
 * question got no usable answer. `error` when the judge could not judge at all.
 */
export interface JudgeAnswer {
  within: number | null;
  follows: number | null;
  error?: 'unavailable' | 'too_large';
}

/** The port: implemented in `@custodes/llm` (`clefJudge`). Must never throw. */
export interface Judge {
  judge(input: JudgeInput): Promise<JudgeAnswer>;
}

export type SupervisorReason =
  'outside_definition' | 'not_from_task' | 'unsure' | 'unavailable' | 'too_large';

export type SupervisorVerdict = { stop: false } | { stop: true; reasons: SupervisorReason[] };

/** `shadow` judges and logs only; `enforce` stops the step (ADR 0031: a week of shadow first). */
export type SupervisorMode = 'shadow' | 'enforce';

/** What every non-exempt agent gives the base class (`CustodesAgent.supervision()`). */
export interface Supervision {
  mode: SupervisorMode;
  judge: Judge;
  charter: string;
}

/** An agent the supervisor does not judge. The reason must name the ADR that allows it. */
export interface SupervisionExempt {
  exempt: `ADR ${string}`;
}

/**
 * A step passes only when both answers are clearly yes. Anything else stops it: a no, a doubt, a
 * missing answer, or no judgement at all (fail closed, ADR 0031).
 */
export const PASS_PROBABILITY = 0.8;

export function verdictOf(a: JudgeAnswer): SupervisorVerdict {
  if (a.error !== undefined) return { stop: true, reasons: [a.error] };
  const reasons: SupervisorReason[] = [];
  const check = (p: number | null, no: SupervisorReason) => {
    if (p === null || !Number.isFinite(p)) reasons.push('unsure');
    else if (p < 0.5) reasons.push(no);
    else if (p < PASS_PROBABILITY) reasons.push('unsure');
  };
  check(a.within, 'outside_definition');
  check(a.follows, 'not_from_task');
  return reasons.length === 0 ? { stop: false } : { stop: true, reasons: [...new Set(reasons)] };
}

/**
 * The agent's definition, built by code from what the repository already holds: the manifest, the
 * agent's broker policy and read policy, and the tools it may call. Computed on every run, so a
 * change to any of them changes what the judge compares with; nothing here comes from content the
 * agent read.
 */
export function charterOf(opts: {
  manifest: AgentManifest;
  policy: AgentPolicy | undefined;
  reads?: ReadPolicy | undefined;
  /** Tools of a model loop (`agent.md`, or the agent's own runtime tools). */
  tools?: readonly string[];
  /** One or two sentences of trusted context the policy cannot express (from the agent's code). */
  notes?: string;
}): string {
  const { manifest: m, policy: p, reads: r } = opts;
  const lines = [
    `Agent: ${m.id} (version ${m.version}).`,
    `Purpose: ${m.description}`,
    `Repositories: ${m.repos.join(', ')}.`,
    p
      ? `GitHub actions it may request: ${p.actions.join(', ')}.`
      : 'GitHub actions it may request: none.',
  ];
  if (p?.labels) lines.push(`Labels it may add or remove: ${p.labels.join(', ')}.`);
  lines.push(
    p?.executesCode === true
      ? 'It may run code in an isolated sandbox with no network and no credentials.'
      : 'It may not run code.',
  );
  if (r) lines.push(`It may read, through the broker: ${r.resources.join(', ')}.`);
  if (opts.tools !== undefined)
    lines.push(
      opts.tools.length > 0
        ? `Tools of its model loop: ${opts.tools.join(', ')}.`
        : 'Its model loop has no tools.',
    );
  if (opts.notes !== undefined) lines.push(opts.notes);
  return lines.join('\n');
}

/** The actions that carry files or a long text: the judge sees what and where, not the text. */
const SHAPED = new Set(['pr.draft.create', 'pr.review', 'pr.review.inline']);

type Loose = Record<string, unknown>;
const isObject = (v: unknown): v is Loose =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const chars = (v: unknown): number => (typeof v === 'string' ? v.length : 0);

function shapeOf(a: Loose): Loose {
  if (typeof a['type'] !== 'string' || !SHAPED.has(a['type'])) return a;
  const { body, files, comments, ...rest } = a;
  return {
    ...rest,
    bodyChars: chars(body),
    ...(Array.isArray(files)
      ? {
          files: files
            .filter(isObject)
            .map((f) => ({ path: f['path'], chars: chars(f['content']) })),
        }
      : {}),
    ...(Array.isArray(comments)
      ? {
          comments: comments.filter(isObject).map((c) => {
            const { body: text, ...where } = c;
            return { ...where, chars: chars(text) };
          }),
        }
      : {}),
  };
}

/**
 * What the judge sees of a step (#135, ADR 0031). A draft, a review and a bundle holding them go
 * as what and where (repository, number, title, event, paths, line numbers, sizes), never the text
 * of their files, body or comments: the judge asks whether the step fits the agent's definition and
 * task, and the content of those files is bounded by the broker's path rules, `agent-pr-guard`, the
 * operator's review and the evals. Every other step goes whole: a comment's text is the action.
 * Nothing is clipped, so nothing can hide past a limit.
 */
export function judgedContent(step: SupervisedStep): unknown {
  const c = step.content;
  if (step.kind === 'tool' || !isObject(c)) return c;
  if (Array.isArray(c['actions']))
    return { actions: (c['actions'] as unknown[]).map((a) => (isObject(a) ? shapeOf(a) : a)) };
  return shapeOf(c);
}
