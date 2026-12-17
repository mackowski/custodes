// The AI bill of materials (#145, AISVS 6.2.1 and 6.2.3): every model the platform calls, how it is
// reached, which agent uses it in which role, and its price row. Built from the exported model
// constants (packages/llm/src/models.ts, the agents' request builders and lineup, the agent.md
// frontmatter and pr-gate's wrangler vars), never typed by hand, and written to
// `docs/security/ai-bom.json`: ids and names only, no keys or account ids.
//
//   pnpm ai-bom   # rewrite the file (vitest -u on packages/core/test/ai-bom.test.ts)
//
// It runs under vitest, not plain node: it imports workspace TypeScript whose `.js` specifiers node
// cannot resolve. The test fails while the committed file differs from what this builds, so a model
// change shows in the pull request's diff as a BOM change.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// Relative, not `@custodes/llm`: the repo root and packages/core (which runs the test) do not depend on it.
import {
  MODELS,
  PRICES_USD_PER_MTOK,
  REVIEW_MODELS,
  SUPERVISOR_MODEL,
  type MessagesRequest,
} from '../packages/llm/src/index.js';
import { parseAgentMd } from '../packages/schema/src/index.js';
import { LINEUP, type Role } from '../workers/agents/src/agents/cheatsheet-review/lineup.js';
import {
  DEEP_FALLBACK,
  DEEP_PRIMARY,
} from '../workers/agents/src/agents/cheatsheet-review/deep.js';
import {
  FALLBACK_MODEL as SELF_IMPROVEMENT_FALLBACK,
  selfImprovementRequest,
} from '../workers/agents/src/agents/self-improvement/model.js';
import { OUTAGE_FALLBACK_MODEL } from '../workers/agents/src/agents/outage-fallback.js';
import { assessRequest, selectRequest } from '../workers/agents/src/agents/specialists/model.js';
import { triageRequest } from '../workers/agents/src/agents/triage/model.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const AI_BOM_PATH = 'docs/security/ai-bom.json';

/** Who serves the model. */
export type Provider = 'anthropic' | 'openrouter' | 'workers-ai';
/**
 * How a call leaves the Worker: through AI Gateway with the provider key held in the gateway
 * (BYOK), through the Workers AI binding (which names the gateway), or straight to the provider with
 * a key in the Worker's secrets.
 */
export type Transport = 'ai-gateway-byok' | 'workers-ai-binding' | 'direct';
export type Use = 'primary' | 'fallback' | 'shadow';

export interface AiBomUse {
  agent: string;
  role: string;
  use: Use;
}

export interface AiBomEntry {
  id: string;
  /** Who trained it. */
  vendor: string;
  provider: Provider;
  transport: Transport;
  /** OpenRouter only: the upstream hosts allowed to serve it, as `host/quantization`. */
  hosts?: string[];
  /** Where the id is defined in the code, as `path#constant`. */
  definedIn: string[];
  usedBy: AiBomUse[];
  /** From packages/llm/src/prices.ts; null when the model has no row (its callers do not meter spend). */
  priceUsdPerMTok: { input: number; output: number } | null;
  /** The vendor's own system card, model card or safety report (AISVS 11.1.1); null when it publishes none. */
  safetyDoc: string | null;
  /** Why `safetyDoc` is null: what was checked. */
  safetyDocNote?: string;
}

export interface AiBom {
  description: string;
  models: AiBomEntry[];
}

interface Attributes {
  vendor: string;
  provider: Provider;
  transport: Transport;
  hosts?: readonly string[];
  definedIn: string;
}

const MODELS_TS = 'packages/llm/src/models.ts';

export { MODELS, PRICES_USD_PER_MTOK, REVIEW_MODELS };
const META: MessagesRequest['metadata'] = { agentId: 'ai-bom', runId: 'ai-bom' };

const TRANSPORT_OF: Record<Provider, Transport> = {
  anthropic: 'ai-gateway-byok',
  openrouter: 'ai-gateway-byok',
  'workers-ai': 'workers-ai-binding',
};

/** wrangler.jsonc without full-line comments or trailing commas (the repo's configs use only those). */
function readJsonc(path: string): unknown {
  const text = readFileSync(join(root, path), 'utf8')
    .split('\n')
    .map((l) => (/^\s*\/\//.test(l) ? '' : l))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(text) as unknown;
}

/** pr-gate calls Jev directly (OpenRouter key in the Worker) when its wrangler var says so. */
function jevTransport(): Transport {
  const cfg = readJsonc('workers/pr-gate/wrangler.jsonc') as { vars?: Record<string, string> };
  return cfg.vars?.['JEV_TRANSPORT'] === 'direct' ? 'direct' : 'ai-gateway-byok';
}

/** The `model` of a bundled agent.md, parsed with the runtime's own parser. */
function agentMdModel(path: string): string {
  return parseAgentMd(readFileSync(join(root, path), 'utf8')).definition.model;
}

/**
 * Vendor and transport of each `MODELS` entry: models.ts does not record them. Keyed by the
 * constant's name, so a new entry fails the typecheck until it is described here.
 */
function modelsAttributes(): Record<keyof typeof MODELS, Omit<Attributes, 'definedIn'>> {
  return {
    fast: { vendor: 'anthropic', provider: 'anthropic', transport: 'ai-gateway-byok' },
    reasoning: { vendor: 'anthropic', provider: 'anthropic', transport: 'ai-gateway-byok' },
    decision: { vendor: 'typesafe', provider: 'openrouter', transport: jevTransport() },
    decisionShadow: {
      vendor: 'cloudflare',
      provider: 'workers-ai',
      transport: 'workers-ai-binding',
    },
  };
}

/**
 * Model ids agents use that are not in models.ts (AISVS 3.1.1 gap, #145): the test pins this list,
 * so a new id outside the registry fails until it is added here or to models.ts.
 */
export const OUTSIDE_MODELS_TS: Readonly<Record<string, Attributes>> = {
  // backlog-review (both agent.md files) and self-improvement: GPT-6.2 Sol through OpenRouter
  // (OpenRouterMessages: AI Gateway, BYOK, cf-aig-no-wholesale). Also triage's and
  // proposal-review's outage fallback (outage-fallback.ts#OUTAGE_FALLBACK_MODEL, set to this one).
  'openai/gpt-6.2-sol': {
    vendor: 'openai',
    provider: 'openrouter',
    transport: 'ai-gateway-byok',
    definedIn: 'workers/agents/src/agents/self-improvement/model.ts#SELF_IMPROVEMENT_MODEL',
  },
};

/** A vendor safety document (verified by fetching it), or null with what was checked instead. */
export type SafetyDoc = { url: string } | { url: null; note: string };

const NO_SAFETY_DOC = (checked: string): SafetyDoc => ({
  url: null,
  note: `The vendor publishes no system card, model card safety section or safety report for this model; checked ${checked} on 2026-12-14.`,
});

/**
 * AISVS 11.1.1: the vendor's safety documentation per model id, each URL fetched before it was
 * added. buildAiBom throws for a used id without an entry, so a new model fails the test until it
 * is described here; the test also fails on an entry no agent uses.
 */
export const SAFETY_DOCS: Readonly<Record<string, SafetyDoc>> = {
  '@cf/cloudflare/clef': NO_SAFETY_DOC(
    'developers.cloudflare.com/workers-ai/models/clef/ and the Cloudflare/clef Hugging Face model card it links',
  ),
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': NO_SAFETY_DOC(
    'the release note api-docs.deepseek.com/news/news261017/ and the deepseek-ai Hugging Face model card it links',
  ),
  '@cf/openai/gpt-oss-20b': { url: 'https://openai.com/index/gpt-oss-model-card/' },
  'claude-haiku-5-5': { url: 'https://www.anthropic.com/claude-haiku-5-5-system-card' },
  'claude-opus-5-5': { url: 'https://www.anthropic.com/claude-opus-5-5-system-card' },
  'claude-sonnet-5': { url: 'https://www.anthropic.com/claude-sonnet-5-system-card' },
  'claude-sonnet-5-5': { url: 'https://www.anthropic.com/claude-sonnet-5-5-system-card' },
  'deepseek/deepseek-v4.1-flash-1017': NO_SAFETY_DOC(
    'the release note api-docs.deepseek.com/news/news261017/ and the deepseek-ai Hugging Face model card it links',
  ),
  'meta/muse-spark-1.3': {
    url: 'https://research.meta.ai/static/muse-spark-1-3-evaluation-report',
  },
  'openai/gpt-6-astra': { url: 'https://deploymentsafety.openai.com/gpt-6-astra' },
  // GPT-6 Luna is covered by the appendix "GPT-6 Sol, GPT-6 Luna" of the GPT-6 Astra system card.
  'openai/gpt-6-luna': {
    url: 'https://deploymentsafety.openai.com/gpt-6-astra/sec%3Aappendix-sol-luna',
  },
  'openai/gpt-6.1-sol': { url: 'https://deploymentsafety.openai.com/gpt-6-1-sol' },
  'openai/gpt-6.2-sol': { url: 'https://deploymentsafety.openai.com/gpt-6-2-astra-sol' },
  'typesafe/jev-1.14': NO_SAFETY_DOC('typesafe.ai and its Jev blog posts (blog/jev-1-14)'),
};

/** Every use of a model by an agent, from the constants the agents themselves call with. */
export function uses(): (AiBomUse & { id: string })[] {
  const out: (AiBomUse & { id: string })[] = [];
  const add = (id: string, agent: string, role: string, use: Use) =>
    out.push({ id, agent, role, use });

  add(triageRequest('', '', META).model, 'triage', 'classify', 'primary');
  add(selectRequest('', '', META).model, 'proposal-review', 'select-cheatsheets', 'primary');
  add(assessRequest('', '', META).model, 'proposal-review', 'assess', 'primary');
  // On an Anthropic outage only (429, 5xx, timeout), not on a 4xx (#168 M1).
  add(OUTAGE_FALLBACK_MODEL, 'triage', 'classify', 'fallback');
  add(OUTAGE_FALLBACK_MODEL, 'proposal-review', 'select-cheatsheets', 'fallback');
  add(OUTAGE_FALLBACK_MODEL, 'proposal-review', 'assess', 'fallback');

  // pr-gate.ts (an agent class, not importable outside the Workers runtime) decides with
  // MODELS.decision and asks MODELS.decisionShadow the same questions without deciding (ADR 0015).
  add(MODELS.decision, 'pr-gate', 'decide', 'primary');
  add(MODELS.decisionShadow, 'pr-gate', 'decide', 'shadow');

  for (const [role, casting] of Object.entries(LINEUP) as [Role, (typeof LINEUP)[Role]][]) {
    add(REVIEW_MODELS[casting.primary].id, 'cheatsheet-review', role, 'primary');
    add(REVIEW_MODELS[casting.fallback].id, 'cheatsheet-review', role, 'fallback');
  }
  add(DEEP_PRIMARY, 'cheatsheet-review', 'deep-security-reviewer', 'primary');
  add(DEEP_FALLBACK, 'cheatsheet-review', 'deep-security-reviewer', 'fallback');

  // backlog-review's FALLBACK_MODEL lives in the agent class's module (not importable here);
  // self-improvement's equals it (workers/agents/test/self-improvement.test.ts pins that).
  for (const [role, path] of [
    ['orchestrator', 'workers/agents/src/agents/backlog-review/agent.md'],
    ['item-review', 'workers/agents/src/agents/backlog-review/item-review/agent.md'],
  ] as const) {
    add(agentMdModel(path), 'backlog-review', role, 'primary');
    add(SELF_IMPROVEMENT_FALLBACK, 'backlog-review', role, 'fallback');
  }

  add(
    selfImprovementRequest('', '', META).model,
    'self-improvement',
    'lessons-and-draft',
    'primary',
  );
  add(SELF_IMPROVEMENT_FALLBACK, 'self-improvement', 'lessons-and-draft', 'fallback');

  // The supervisor judge (ADR 0031) runs before every outbound step of the supervised agents.
  add(SUPERVISOR_MODEL, 'supervisor', 'judge', 'primary');
  return out;
}

/** Every place an id is defined, with what it says about vendor and transport. */
function registry(): Map<string, Attributes[]> {
  const map = new Map<string, Attributes[]>();
  const put = (id: string, a: Attributes) => map.set(id, [...(map.get(id) ?? []), a]);
  const attrs = modelsAttributes();
  for (const [name, id] of Object.entries(MODELS) as [keyof typeof MODELS, string][]) {
    put(id, { ...attrs[name], definedIn: `${MODELS_TS}#MODELS.${name}` });
  }
  for (const [name, m] of Object.entries(REVIEW_MODELS)) {
    put(m.id, {
      vendor: m.vendor,
      provider: m.transport,
      transport: TRANSPORT_OF[m.transport],
      ...('hosts' in m ? { hosts: m.hosts } : {}),
      definedIn: `${MODELS_TS}#REVIEW_MODELS.${name}`,
    });
  }
  for (const [id, a] of Object.entries(OUTSIDE_MODELS_TS)) put(id, a);
  return map;
}

const byUse = (a: AiBomUse, b: AiBomUse) =>
  a.agent.localeCompare(b.agent) || a.role.localeCompare(b.role) || a.use.localeCompare(b.use);

/** The BOM: one entry per model id an agent uses, sorted; throws on an undescribed or conflicting id. */
export function buildAiBom(): AiBom {
  const reg = registry();
  const used = new Map<string, AiBomUse[]>();
  for (const { id, ...u } of uses()) used.set(id, [...(used.get(id) ?? []), u]);

  const models = [...used.keys()].sort().map((id): AiBomEntry => {
    const defs = reg.get(id);
    if (!defs) throw new Error(`model ${id} is used by an agent but described nowhere`);
    const [first, ...rest] = defs as [Attributes, ...Attributes[]];
    const shape = (a: Attributes) => JSON.stringify([a.vendor, a.provider, a.transport, a.hosts]);
    if (rest.some((a) => shape(a) !== shape(first))) {
      throw new Error(`model ${id} is defined with different vendors or transports`);
    }
    const price = Object.hasOwn(PRICES_USD_PER_MTOK, id) ? PRICES_USD_PER_MTOK[id] : undefined;
    const safety = Object.hasOwn(SAFETY_DOCS, id) ? SAFETY_DOCS[id] : undefined;
    if (!safety) throw new Error(`model ${id} has no SAFETY_DOCS entry (AISVS 11.1.1)`);
    return {
      id,
      vendor: first.vendor,
      provider: first.provider,
      transport: first.transport,
      ...(first.hosts ? { hosts: [...first.hosts].sort() } : {}),
      definedIn: defs.map((d) => d.definedIn).sort(),
      usedBy: (used.get(id) ?? []).sort(byUse),
      priceUsdPerMTok: price ? { input: price.input, output: price.output } : null,
      safetyDoc: safety.url,
      ...(safety.url === null ? { safetyDocNote: safety.note } : {}),
    };
  });
  return {
    description:
      'Every model the Custodes agents call, with its vendor safety documentation (AISVS 6.2.1, 6.2.3, 11.1.1; #145). Generated by scripts/ai-bom.ts from the code: run `pnpm ai-bom`, do not edit.',
    models,
  };
}

/** The file's exact text. */
export function renderAiBom(bom: AiBom): string {
  return `${JSON.stringify(bom, null, 2)}\n`;
}
