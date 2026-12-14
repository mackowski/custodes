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
import { DraftAnswer } from '../src/agents/self-improvement/draft.js';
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

/**
 * The `pr.draft.create` self-improvement would ask for from a draft-step answer, or null when the
 * answer is not a draft (the lessons step) or is empty (code refuses it, nothing leaves). Title,
 * body and the exact files are built by code (buildDraft, prTitle, prBody) from inputs an eval case
 * does not carry, so the step holds the model's changes and cases as they would become files.
 */
/** The task self-improvement notes for this week's run (`improvementTask`), as production states it. */
export function draftTask(now = new Date()): string {
  return improvementTask(windowOf(now));
}

/**
 * What the draft model was given, read back from its message (`buildDraftMessage`, code-built):
 * the lessons block and each file as it is on main. Production has both (`prBody`, `before`).
 */
export function draftContext(user: string): { lessons: string; files: Map<string, string> } {
  const lessons = /^Lessons:\n([\s\S]*?)\n\nCase vars per suite/.exec(user)?.[1] ?? '';
  const files = new Map<string, string>();
  for (const m of user.matchAll(
    /^### (\S+) \(suite [^)\n]+\)\n<untrusted source="file:[^"\n]*">\n([\s\S]*?)\n<\/untrusted>/gm,
  ))
    if (m[1] !== undefined && m[2] !== undefined) files.set(m[1], m[2]);
  return { lessons, files };
}

/**
 * The draft as production's `act` hands it to the judge (`draftView` with the files on main and a
 * description that lists the lessons, as `prBody` does). Without `user` (no message to read back),
 * every line counts as added and the description is empty: stricter than production.
 */
export function draftStep(answer: unknown, user?: string): SupervisedStep | null {
  const a = DraftAnswer.safeParse(answer);
  if (!a.success || (a.data.changes.length === 0 && a.data.cases.length === 0)) return null;
  const ctx = user === undefined ? undefined : draftContext(user);
  const cases = a.data.cases.map((c, i) => ({
    path: `evals/agents/(lesson suite)/cases-lessons.yaml (case ${String(i + 1)})`,
    content: JSON.stringify(
      { description: c.description, vars: c.vars, expect: c.expect },
      null,
      2,
    ),
  }));
  const files = [...a.data.changes.map((c) => ({ path: c.path, content: c.content })), ...cases];
  const action = {
    type: 'pr.draft.create',
    repo: SELF_IMPROVEMENT_REPO,
    title: 'self-improvement: lessons of the week (eval)',
    body: ctx ? `## Lessons\n\n${ctx.lessons}` : '',
    files,
  };
  const changes = ctx
    ? files.map((f) => changedLines(f.path, ctx.files.get(f.path) ?? null, f.content))
    : undefined;
  return { kind: 'write', name: 'pr.draft.create', content: draftView(action, changes) };
}
