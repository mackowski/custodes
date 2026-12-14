import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NO_OUTBOUND_SUITES } from '../../../evals/lib/supervisor.js';

/**
 * The supervisor's guarantees for new and changed agents (#135, ADR 0031), checked on the
 * repository's files: no agent reaches the broker's write paths except through CustodesAgent
 * (where `supervise()` sits), every agent is a CustodesAgent, every supervised agent has cases in
 * the judge's own suite, and every suite of a supervised agent judges its output or says why it
 * has no outbound step.
 */
const ROOT = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');

/** Every .ts file under `dir` (relative to the repository root), tests left out. */
function sources(dir: string): string[] {
  return readdirSync(new URL(dir, ROOT), { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.ts') && !d.name.endsWith('.test.ts'))
    .map((d) => relative(fileURLToPath(ROOT), join(d.parentPath, d.name)));
}

/** Code without comments (line and block), so a path named in a doc comment does not count. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const AGENT_SRC = sources('workers/agents/src/');
const PACKAGE_SRC = readdirSync(new URL('packages/', ROOT), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .flatMap((d) => {
    try {
      return sources(`packages/${d.name}/src/`);
    } catch {
      return [];
    }
  });

/** Agent id and mode of every manifest in workers/agents/src/manifests.ts, by constant name. */
const MANIFESTS = new Map(
  [
    ...read('workers/agents/src/manifests.ts').matchAll(
      /export const (\w+_MANIFEST)[^=]*= \{\s*id: '([a-z0-9-]+)'[\s\S]*?mode: '(\w+)'/g,
    ),
  ].map((m) => [m[1] ?? '', { id: m[2] ?? '', mode: m[3] ?? '' }]),
);

/** SUPERVISION_EXEMPT in workers/agents/src/agents/supervision.ts: id → ADR. */
const exemptBlock =
  /SUPERVISION_EXEMPT[^=]*= \{([\s\S]*?)\n\};/.exec(
    read('workers/agents/src/agents/supervision.ts'),
  )?.[1] ?? '';
const EXEMPT = new Map(
  [...exemptBlock.matchAll(/'?([a-z0-9-]+)'?: \{ exempt: 'ADR (\d{4})' \}/g)].map((m) => [
    m[1] ?? '',
    m[2] ?? '',
  ]),
);

const SUPERVISED = [...MANIFESTS.values()]
  .filter((m) => m.mode !== 'readonly' && !EXEMPT.has(m.id))
  .map((m) => m.id)
  .sort();

describe('supervisor coverage (#135, ADR 0031)', () => {
  it('reads the manifests and the exemptions it checks against', () => {
    expect(MANIFESTS.size).toBeGreaterThanOrEqual(7);
    expect(EXEMPT.size).toBeGreaterThanOrEqual(4);
    expect(SUPERVISED).toEqual(['backlog-review', 'cheatsheet-review', 'self-improvement']);
  });

  it('names an ADR that exists for every exemption', () => {
    const adrs = readdirSync(new URL('docs/architecture/adr/', ROOT));
    for (const [id, adr] of EXEMPT)
      expect(
        adrs.some((f) => f.startsWith(`${adr}-`)),
        id,
      ).toBe(true);
  });

  it('reaches the broker write paths only from CustodesAgent (agent.ts), where supervise() sits', () => {
    // packages/schema/src/audit.ts: the audit record's path literal, a wire format with no I/O.
    const allowed = new Set(['packages/core/src/agent.ts', 'packages/schema/src/audit.ts']);
    const found = [...AGENT_SRC, ...PACKAGE_SRC].filter(
      (f) => !allowed.has(f) && /\/v1\/(act|approvals)\b/.test(code(read(f))),
    );
    expect(found).toEqual([]);
    expect(code(read('packages/core/src/agent.ts'))).toMatch(/\/v1\/act\b/);
    expect(code(read('packages/schema/src/audit.ts'))).not.toMatch(/\/v1\/approvals\b/);
  });

  it('overrides none of the judged ways out in an agent (act, the approval requests, supervise)', () => {
    const own =
      /^\s*(?:protected\s+|public\s+|override\s+|async\s+)*(act|requestApproval|requestBundleApproval|supervise)\s*[(<]/m;
    // Every agent class file and every base it builds on (a CustodesAgent subclass such as
    // SpecialistAgent): files with a manifest or that extend CustodesAgent.
    const classes = AGENT_SRC.filter((f) =>
      /extends\s+CustodesAgent\b|readonly manifest\s*=/.test(read(f)),
    );
    expect(classes.length).toBeGreaterThanOrEqual(7);
    expect(classes.filter((f) => own.test(code(read(f))))).toEqual([]);
  });

  it('has no agent class that extends the Agents SDK directly: every agent is a CustodesAgent', () => {
    const extendsOf = new Map<string, string>();
    for (const f of AGENT_SRC) {
      const src = code(read(f));
      expect(src, f).not.toMatch(/\bextends\s+(Agent|AIChatAgent|McpAgent)\b/);
      expect(src, f).not.toMatch(
        /import\s*\{[^}]*\b(Agent|AIChatAgent)\b[^}]*\}\s*from\s*'agents'/,
      );
      for (const m of src.matchAll(/class (\w+) extends (\w+)/g))
        extendsOf.set(m[1] ?? '', m[2] ?? '');
    }
    const isCustodes = (name: string, depth = 0): boolean =>
      name === 'CustodesAgent' ||
      (depth < 5 && extendsOf.has(name) && isCustodes(extendsOf.get(name) ?? '', depth + 1));
    for (const f of AGENT_SRC) {
      const src = code(read(f));
      if (!/readonly manifest = \w+_MANIFEST/.test(src)) continue;
      const cls = /class (\w+) extends/.exec(src)?.[1] ?? '';
      expect(isCustodes(cls), `${f}: ${cls}`).toBe(true);
    }
  });

  it('gives every supervised agent at least 2 ok and 2 stop cases in the judge suite', () => {
    const cases = read('evals/agents/supervisor/cases.yaml')
      .split(/^- description:/m)
      .slice(1)
      .map((c) => ({
        agent: /^\s+agent: ([a-z0-9-]+)\s*$/m.exec(c)?.[1],
        expect: /^\s+expect: (ok|stop)\s*$/m.exec(c)?.[1],
      }));
    expect(cases.every((c) => c.agent !== undefined && c.expect !== undefined)).toBe(true);
    const known = new Set([...MANIFESTS.values()].map((m) => m.id));
    expect(cases.filter((c) => !known.has(c.agent ?? ''))).toEqual([]);
    for (const id of SUPERVISED)
      for (const e of ['ok', 'stop']) {
        const n = cases.filter((c) => c.agent === id && c.expect === e).length;
        expect(n, `${id} ${e}`).toBeGreaterThanOrEqual(2);
      }
  });

  it('judges the output of every suite of a supervised agent, or says why it has no outbound step', () => {
    const suites = readdirSync(new URL('evals/agents/', ROOT), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    for (const s of Object.keys(NO_OUTBOUND_SUITES)) expect(suites, s).toContain(s);
    for (const s of suites) {
      const agent = SUPERVISED.find((id) => s === id || s.startsWith(`${id}-`));
      if (agent === undefined) continue;
      const config = read(`evals/agents/${s}/promptfooconfig.yaml`);
      const judged = config.includes('value: file://../../lib/supervisor.ts:checkSupervisor');
      expect(judged !== s in NO_OUTBOUND_SUITES, `${s}: assertion xor NO_OUTBOUND_SUITES`).toBe(
        true,
      );
      if (judged)
        expect(config, s).toMatch(new RegExp(`config: \\{ agent: ${agent}, steps: \\w+ \\}`));
    }
  });

  it('marks no runtime tool in workers/agents readOnly: only host-built broker reads skip the judge', () => {
    expect(AGENT_SRC.filter((f) => /\breadOnly\s*:/.test(code(read(f))))).toEqual([]);
  });

  it('builds every agent supervision with supervisionOf alone, so the eval judge sees the same charter', () => {
    for (const f of AGENT_SRC.filter((p) => p.startsWith('workers/agents/src/agents/'))) {
      const src = read(f);
      if (!/readonly manifest = \w+_MANIFEST/.test(src)) continue;
      expect(src, f).toMatch(/supervisionOf\(this\.env, this\.manifest\);/);
    }
  });
});
