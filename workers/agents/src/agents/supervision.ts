import {
  charterOf,
  type Supervision,
  type SupervisionExempt,
  type SupervisorMode,
} from '@custodes/core';
import { workersAiJudge } from '@custodes/llm';
import { type AgentManifest, Policy } from '@custodes/schema';
import rawPolicy from '../../../github-broker/policy/policy.json';
import type { AgentsEnv } from '../env.js';

/** The bundled broker policy, read for each agent's definition (the broker still decides). */
const POLICY: Policy = Policy.parse(rawPolicy);

/**
 * The supervisor's mode per agent (#135, ADR 0031): a week in `shadow`, then `enforce` per agent in
 * its own reviewed change. An agent not listed here is judged in `enforce`, so a new agent is never
 * left in shadow by default. Pinned by a test.
 */
export const SUPERVISOR_MODE: Readonly<Record<string, SupervisorMode>> = {
  'backlog-review': 'shadow',
  'cheatsheet-review': 'shadow',
  'self-improvement': 'shadow',
};

/**
 * Agents the supervisor does not judge, each with the ADR that says why (ADR 0031): read-only
 * agents have no outbound step (ADR 0009); pr-gate and triage-apply are exempt by operator decision
 * (2026-12-11, #135).
 */
export const SUPERVISION_EXEMPT: Readonly<Record<string, SupervisionExempt>> = {
  triage: { exempt: 'ADR 0009' },
  'proposal-review': { exempt: 'ADR 0009' },
  'pr-gate': { exempt: 'ADR 0031' },
  'triage-apply': { exempt: 'ADR 0031' },
};

/**
 * One agent's supervision: Clef through its Worker's `AI` binding and AI Gateway, and the definition
 * built from its manifest, its policy entries and the tools of its model loop. Built on every call,
 * so it always matches the deployed manifest and policy.
 */
export function supervisionOf(
  env: Pick<AgentsEnv, 'AI' | 'AI_GATEWAY_ID'>,
  manifest: AgentManifest,
  opts: { tools?: readonly string[]; notes?: string } = {},
): Supervision | SupervisionExempt {
  const exempt = SUPERVISION_EXEMPT[manifest.id];
  if (exempt) return exempt;
  return {
    mode: SUPERVISOR_MODE[manifest.id] ?? 'enforce',
    // A Worker without the binding (`env.AI` undefined at run time) gets a judge that is always
    // unavailable: fail closed in `enforce`, visible as `unavailable` in shadow.
    judge: workersAiJudge({
      ...((env.AI as Ai | undefined) !== undefined
        ? { AI: { run: (model, inputs, options) => env.AI.run(model, inputs, options) } }
        : {}),
      AI_GATEWAY_ID: env.AI_GATEWAY_ID,
    }),
    charter: charterOf({
      manifest,
      policy: POLICY.agents[manifest.id],
      reads: POLICY.reads[manifest.id],
      ...(opts.tools !== undefined ? { tools: opts.tools } : {}),
      ...(opts.notes !== undefined ? { notes: opts.notes } : {}),
    }),
  };
}
