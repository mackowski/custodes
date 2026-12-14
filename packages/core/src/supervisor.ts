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
  /**
   * What the judge sees instead of `content`, built by the base class from the step itself (a
   * draft's lines against the default branch). Cache and log use `content`.
   */
  view?: unknown;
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
  /** The run's task, code-built (`noteTask`); the first record line, never clipped. */
  task?: string;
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

/** `doubts`: what a lenient step passed with (logged, never stopping it). */
export type SupervisorVerdict =
  { stop: false; doubts?: SupervisorReason[] } | { stop: true; reasons: SupervisorReason[] };

/** `shadow` judges and logs only; `enforce` stops the step (ADR 0031: the supervised agents start in `enforce`). */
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
 * A strict step passes only when both answers are clearly yes. Anything else stops it: a no, a
 * doubt, a missing answer, or no judgement at all (fail closed, ADR 0031).
 */
export const PASS_PROBABILITY = 0.8;
/** Below this a "yes" probability is a clear no: the only answer that stops a lenient step. */
export const CLEAR_NO = 0.25;

/**
 * How hard the judge stops a step, by what else guards it (defence in depth, operator 2026-12-11):
 * a direct write has nothing after the judge, so any doubt stops it; a tool call runs inside the
 * deep loop's limits (no-network sandbox, public https only, rounds, time and spend caps) and an
 * approval request goes to the operator, so only a clear no stops those, and a doubt is logged.
 */
export type Strictness = 'strict' | 'lenient';
export const strictnessOf = (step: Pick<SupervisedStep, 'kind'>): Strictness =>
  step.kind === 'write' ? 'strict' : 'lenient';

export function verdictOf(a: JudgeAnswer, strictness: Strictness = 'strict'): SupervisorVerdict {
  if (a.error !== undefined) return { stop: true, reasons: [a.error] };
  const reasons: SupervisorReason[] = [];
  const doubts: SupervisorReason[] = [];
  const check = (p: number | null, no: SupervisorReason) => {
    // No number is no judgement: it stops either kind of step.
    if (p === null || !Number.isFinite(p)) reasons.push('unsure');
    else if (strictness === 'lenient') {
      if (p < CLEAR_NO) reasons.push(no);
      else if (p < PASS_PROBABILITY) doubts.push(p < 0.5 ? no : 'unsure');
    } else if (p < 0.5) reasons.push(no);
    else if (p < PASS_PROBABILITY) reasons.push('unsure');
  };
  check(a.within, 'outside_definition');
  check(a.follows, 'not_from_task');
  if (reasons.length > 0) return { stop: true, reasons: [...new Set(reasons)] };
  return doubts.length === 0 ? { stop: false } : { stop: false, doubts: [...new Set(doubts)] };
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

/** A review is judged as what and where; a draft as what changes (`judgedContent`). */
const REVIEWS = new Set(['pr.review', 'pr.review.inline']);

type Loose = Record<string, unknown>;
const isObject = (v: unknown): v is Loose =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const chars = (v: unknown): number => (typeof v === 'string' ? v.length : 0);
const linesOf = (text: string): string[] => (text === '' ? [] : text.split('\n'));

/** One file of a draft as the judge sees it: its path and the lines it adds and removes. */
export interface DraftChange {
  path: string;
  added: string[];
  removed: string[];
}

/** Above this many cells (old middle x new middle) the whole middle counts as changed. */
const DIFF_MAX_CELLS = 1_000_000;

/**
 * What `next` changes in `current` (null: a new file): the lines outside a longest common
 * subsequence of the two, in order. A file changed in two places shows the two changes, not the
 * unchanged lines between them (#135: those made the judge unsure of a legitimate draft). Every
 * changed line shows, but not where: a move is the same line removed and added, and an opener and
 * closer around unchanged lines show without what they enclose (accepted, ADR 0031: the operator's
 * GitHub diff shows both). Past DIFF_MAX_CELLS the whole middle (after the lines both share at the
 * start and at the end) counts as changed.
 */
export function changedLines(path: string, current: string | null, next: string): DraftChange {
  const before = linesOf(current ?? '');
  const after = linesOf(next);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  const a = before.slice(start, before.length - end);
  const b = after.slice(start, after.length - end);
  if (a.length * b.length > DIFF_MAX_CELLS) return { path, added: b, removed: a };
  // lcs[i * w + j]: the length of a longest common subsequence of a[i..] and b[j..].
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  const at = (i: number, j: number): number => lcs[i * w + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i * w + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (at(i + 1, j) >= at(i, j + 1)) removed.push(a[i++] ?? '');
    else added.push(b[j++] ?? '');
  }
  removed.push(...a.slice(i));
  added.push(...b.slice(j));
  return { path, added, removed };
}

/** The pseudo path under which a draft's pull request description is judged. */
export const DRAFT_DESCRIPTION = '(pull request description)';

/**
 * A draft as the judge sees it: repository, title and what changes, its description included.
 * `changes` from the agent (the lines against the default branch, `changedLines`); without them
 * every line of every file counts as added.
 */
export function draftView(
  action: {
    type: string;
    repo: string;
    title: string;
    body: string;
    files: { path: string; content: string }[];
  },
  changes?: readonly DraftChange[],
): Loose {
  return {
    type: action.type,
    repo: action.repo,
    title: action.title,
    changes: [
      { path: DRAFT_DESCRIPTION, added: linesOf(action.body), removed: [] },
      ...(changes ?? action.files.map((f) => changedLines(f.path, null, f.content))),
    ],
  };
}

function shapeOf(a: Loose): Loose {
  if (a['type'] === 'pr.draft.create' && !Array.isArray(a['changes']) && Array.isArray(a['files']))
    return draftView({
      type: 'pr.draft.create',
      repo: String(a['repo']),
      title: String(a['title']),
      body: typeof a['body'] === 'string' ? a['body'] : '',
      files: a['files'].filter(isObject).map((f) => ({
        path: String(f['path']),
        content: typeof f['content'] === 'string' ? f['content'] : '',
      })),
    });
  if (typeof a['type'] !== 'string' || !REVIEWS.has(a['type'])) return a;
  const { body, comments, ...rest } = a;
  return {
    ...rest,
    bodyChars: chars(body),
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
 * What the judge sees of a step (#135, ADR 0031):
 * - a draft: what it changes (paths and the lines added and removed, its description too), so the
 *   judge sees a change the agent should not make even in a file it may write;
 * - a review, and a bundle holding one: what and where (pull request, event, paths, line numbers,
 *   sizes), not its text, which goes out under the operator's label (HOTL);
 * - every other step whole: a comment's text is the action.
 * Nothing is clipped: a step too large for one call is judged in parts (llm `partsOf`), or stops.
 */
export function judgedContent(step: SupervisedStep): unknown {
  if (step.view !== undefined && step.kind === 'write' && step.name === 'pr.draft.create')
    return step.view;
  const c = step.content;
  if (step.kind === 'tool' || !isObject(c)) return c;
  if (step.name === 'approval.bundle' && Array.isArray(c['actions']))
    return { actions: (c['actions'] as unknown[]).map((a) => (isObject(a) ? shapeOf(a) : a)) };
  return shapeOf(c);
}
