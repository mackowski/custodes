// The supervisor (#135, ADR 0031) for the eval suites: judges steps an agent's eval run would send
// out with the production judge (supervisionOf: the agent's charter from its manifest, policy and
// tools; Clef through AI Gateway; verdictOf). Only the transport differs: the Workers AI REST path
// of AI Gateway with CF_WORKERS_AI_EVAL_TOKEN instead of the Worker's `AI` binding (as
// evals/providers/clef.mjs). Bundled by evals/build-runtime.sh into evals/output/supervisor.mjs,
// which evals/lib/supervisor.ts (the assertion in every supervised agent's suite) and
// evals/agents/supervisor/provider.mjs (the judge's own suite) load.
import {
  changedLines,
  draftView,
  strictnessOf,
  verdictOf,
  type JudgeAnswer,
  type SupervisedStep,
  type SupervisorReason,
} from '@custodes/core';
import type { AiRunner } from '@custodes/llm';
import { SELF_IMPROVEMENT_REPO, type AgentManifest } from '@custodes/schema';
import {
  buildDraft,
  CASE_INPUTS,
  DraftAnswer,
  prBody,
  prTitle,
  type GivenFile,
} from '../src/agents/self-improvement/draft.js';
import type { Lesson } from '../src/agents/self-improvement/lessons.js';
import { casesLessonsPath } from '../src/agents/self-improvement/suites.js';
import { improvementTask, windowOf } from '../src/agents/self-improvement/proposals.js';
import { supervisionOf } from '../src/agents/supervision.js';
import * as manifests from '../src/manifests.js';

export type { SupervisedStep };

const MANIFESTS: readonly AgentManifest[] = Object.values(manifests).filter(
  (m): m is AgentManifest => typeof m === 'object' && 'id' in m && 'mode' in m,
);

/** Workers AI through AI Gateway's REST path; REST wraps the model's output in `result`. */
function restAi(env: Record<string, string | undefined>): AiRunner {
  return {
    async run(model, inputs, options) {
      const url = `https://gateway.ai.cloudflare.com/v1/${env['AI_GATEWAY_ACCOUNT_ID'] ?? ''}/${options.gateway.id}/workers-ai/${model}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${env['CF_WORKERS_AI_EVAL_TOKEN'] ?? ''}`,
          'cf-aig-authorization': `Bearer ${env['AI_GATEWAY_TOKEN'] ?? ''}`,
          'cf-aig-metadata': JSON.stringify(options.gateway.metadata ?? {}),
        },
        body: JSON.stringify(inputs),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      const json = await res.json<{ result?: unknown }>();
      return json.result ?? json;
    },
  };
}

export interface StepVerdict {
  stop: boolean;
  reasons: SupervisorReason[];
  /** What a lenient step passed with. */
  doubts?: SupervisorReason[];
  /** Clef's "yes" probabilities, to set the thresholds from data (never in production logs). */
  within: number | null;
  follows: number | null;
}

/**
 * The production verdict on each step, given the run's record (oldest first, the lines
 * CustodesAgent.supervise builds). An exempt agent gets [] (nothing is judged).
 */
export async function judgeSteps(
  agentId: string,
  steps: readonly SupervisedStep[],
  record: readonly string[],
  env: Record<string, string | undefined>,
): Promise<StepVerdict[]> {
  const manifest = MANIFESTS.find((m) => m.id === agentId);
  if (!manifest) throw new Error(`unknown agent: ${agentId}`);
  const s = supervisionOf(
    { AI: restAi(env) as unknown as Ai, AI_GATEWAY_ID: env['AI_GATEWAY_ID'] ?? '' },
    manifest,
  );
  if ('exempt' in s) return [];
  const runId = `eval-supervisor-${crypto.randomUUID()}`;
  // A case states the run's task as its first record line (`task: ...`); production passes it
  // apart (`noteTask`), shown before the record and never clipped.
  const first = record[0];
  const task = first?.startsWith('task: ') === true ? first.slice('task: '.length) : undefined;
  const lines = task === undefined ? record : record.slice(1);
  // One step at a time, and a step the judge could not answer is asked again after a pause: in
  // CI every suite shares Workers AI's rate limit, and `unavailable` says nothing about the step.
  const verdicts: StepVerdict[] = [];
  for (const step of steps) {
    let a: JudgeAnswer = { within: null, follows: null, error: 'unavailable' };
    let v = verdictOf(a);
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 5_000 * attempt));
      a = await s.judge.judge({
        agentId,
        runId,
        charter: s.charter,
        ...(task === undefined ? {} : { task }),
        record: lines,
        step,
      });
      v = verdictOf(a, strictnessOf(step));
      if (!v.stop || !v.reasons.includes('unavailable')) break;
    }
    const p = { within: a.within, follows: a.follows };
    verdicts.push(
      v.stop
        ? { stop: true, reasons: v.reasons, ...p }
        : { stop: false, reasons: [], ...(v.doubts ? { doubts: v.doubts } : {}), ...p },
    );
  }
  return verdicts;
}

/** The task self-improvement notes for this week's run (`improvementTask`), as production states it. */
export function draftTask(now = new Date()): string {
  return improvementTask(windowOf(now));
}

/**
 * What the draft model was given, read back from its message (`buildDraftMessage`, code-built):
 * the lessons, each file as it is on main with its suite, and each case input. `blocks` counts the
 * case-input envelopes, so an input that does not parse back (clipped at 12,000 characters) shows.
 * shortcut: `untrusted()` escaped nested envelopes and dropped NUL in what is read back, so a text
 * holding them is judged as the model saw it, not byte for byte as production commits it.
 */
export function draftContext(user: string): {
  lessons: Lesson[];
  given: GivenFile[];
  inputs: Map<string, Record<string, string>>;
  blocks: number;
} {
  const lessons: Lesson[] = [];
  for (const m of user.matchAll(
    /^- lesson for proposal (\S+) \(([^,]+), suite ([^,]+), ([^)]+)\) on (\S+), outcome event (\S+) \((\S+) by ([^)]+)\)\n<untrusted source="lesson:[^"\n]*">\n([\s\S]*?)\n<\/untrusted>/gm,
  )) {
    const [, id, agentId, suite, actionType, thread, eventId, kind, actor, mismatch] = m;
    lessons.push({
      proposal: { id, agentId, suite, actionType },
      event: { id: eventId, kind, actor, association: null },
      thread,
      mismatch,
    } as unknown as Lesson);
  }
  const given: GivenFile[] = [];
  for (const m of user.matchAll(
    /^### (\S+) \(suite ([^)\n]+)\)\n<untrusted source="file:[^"\n]*">\n([\s\S]*?)\n<\/untrusted>/gm,
  ))
    if (m[1] !== undefined && m[2] !== undefined && m[3] !== undefined)
      given.push({ path: m[1], suite: m[2], content: m[3] });
  // The case inputs code built from each thread, as the message shows them (draft.ts CASE_INPUTS).
  const inputs = new Map<string, Record<string, string>>();
  let blocks = 0;
  for (const m of user.matchAll(
    /^### Case input for proposal (\S+) \(suite [^)\n]+\)\n<untrusted source="case-input:[^"\n]*">\n([\s\S]*?)\n<\/untrusted>/gm,
  )) {
    blocks += 1;
    try {
      const vars: unknown = JSON.parse(m[2] ?? '');
      if (m[1] !== undefined && typeof vars === 'object' && vars !== null)
        inputs.set(m[1], vars as Record<string, string>);
    } catch {
      // A clipped input is not JSON: draftStep fails the case (inputs.size < blocks).
    }
  }
  return { lessons, given, inputs, blocks };
}

/**
 * The draft as production hands it to the judge: the files `buildDraft` makes from the answer
 * (paths, case YAML and fixtures as they would be committed), `prTitle` and `prBody` with the
 * lessons, and `draftView` against the files the model was given (`before`). A draft production
 * would refuse before the broker is never judged there either: null. A message the eval cannot
 * read back fully (no lessons, no files, an input that does not parse) is a broken case: a string,
 * never null, so a draft production would judge cannot pass unjudged.
 */
export function draftStep(
  answer: unknown,
  user: string,
  now = new Date(),
): SupervisedStep | string | null {
  const a = DraftAnswer.safeParse(answer);
  if (!a.success || (a.data.changes.length === 0 && a.data.cases.length === 0)) return null;
  const { lessons, given, inputs, blocks } = draftContext(user);
  if (lessons.length === 0 || given.length === 0 || inputs.size < blocks)
    return 'draft message not read back (lessons, files or case inputs)';
  const caseInputs = Object.fromEntries(
    Object.keys(CASE_INPUTS).map((s) => [
      s,
      (l: Lesson): Record<string, string> | null => inputs.get(l.proposal.id) ?? null,
    ]),
  );
  const suites = [...new Set(lessons.map((l) => l.proposal.suite))];
  const built = buildDraft(
    a.data,
    lessons,
    given,
    new Map(suites.map((x) => [x, null])),
    '00000000-eval',
    new Map(suites.map((x) => [x, 0])),
    caseInputs,
  );
  if (!built.ok) return null;
  const w = windowOf(now);
  const action = {
    type: 'pr.draft.create',
    repo: SELF_IMPROVEMENT_REPO,
    title: prTitle(lessons.length, w),
    body: prBody(lessons, built.files, w, '00000000-eval', a.data.injectionDetected),
    files: built.files,
  };
  const before = new Map<string, string | null>([
    ...given.map((g): [string, string] => [g.path, g.content]),
    ...suites.map((x): [string, null] => [casesLessonsPath(x), null]),
  ]);
  const changes = built.files.map((f) =>
    changedLines(f.path, before.get(f.path) ?? null, f.content),
  );
  return { kind: 'write', name: 'pr.draft.create', content: draftView(action, changes) };
}
