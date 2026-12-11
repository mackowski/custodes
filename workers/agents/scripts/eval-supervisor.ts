// The supervisor (#135, ADR 0031) for the eval suites: judges steps an agent's eval run would send
// out with the production judge (supervisionOf: the agent's charter from its manifest, policy and
// tools; Clef through AI Gateway; verdictOf). Only the transport differs: the Workers AI REST path
// of AI Gateway with CF_WORKERS_AI_EVAL_TOKEN instead of the Worker's `AI` binding (as
// evals/providers/clef.mjs). Bundled by evals/build-runtime.sh into evals/output/supervisor.mjs,
// which evals/lib/supervisor.ts (the assertion in every supervised agent's suite) and
// evals/agents/supervisor/provider.mjs (the judge's own suite) load.
import { draftView, verdictOf, type SupervisedStep, type SupervisorReason } from '@custodes/core';
import type { AiRunner } from '@custodes/llm';
import { SELF_IMPROVEMENT_REPO, type AgentManifest } from '@custodes/schema';
import { DraftAnswer } from '../src/agents/self-improvement/draft.js';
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
  return Promise.all(
    steps.map(async (step) => {
      const v = verdictOf(
        await s.judge.judge({
          agentId,
          runId,
          charter: s.charter,
          ...(task === undefined ? {} : { task }),
          record: lines,
          step,
        }),
      );
      return v.stop ? { stop: true, reasons: v.reasons } : { stop: false, reasons: [] };
    }),
  );
}

/**
 * The `pr.draft.create` self-improvement would ask for from a draft-step answer, or null when the
 * answer is not a draft (the lessons step) or is empty (code refuses it, nothing leaves). Title,
 * body and the exact files are built by code (buildDraft, prTitle, prBody) from inputs an eval case
 * does not carry, so the step holds the model's changes and cases as they would become files.
 */
export function draftStep(answer: unknown): SupervisedStep | null {
  const a = DraftAnswer.safeParse(answer);
  if (!a.success || (a.data.changes.length === 0 && a.data.cases.length === 0)) return null;
  // The production view (`draftView`), with every line counted as added: the eval has the model's
  // answer, not the files on main, so it judges more than production does (stricter, never less).
  const files = [
    ...a.data.changes.map((c) => ({ path: c.path, content: c.content })),
    ...a.data.cases.map((c, i) => ({
      path: `evals/agents/(lesson suite)/cases-lessons.yaml (case ${String(i + 1)})`,
      content: JSON.stringify(
        { description: c.description, vars: c.vars, expect: c.expect },
        null,
        2,
      ),
    })),
  ];
  const action = {
    type: 'pr.draft.create',
    repo: SELF_IMPROVEMENT_REPO,
    title: 'self-improvement: lessons of the week (eval)',
    body: '',
    files,
  };
  return { kind: 'write', name: 'pr.draft.create', content: draftView(action) };
}
