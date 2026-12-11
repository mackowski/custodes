import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * AI Gateway Guardrails (ADR 0028): every prompt category FLAG; on responses BLOCK only on the
 * categories measured free of false positives on security content (update of 2026-12-11, #136).
 * Any other BLOCK would stall agents on correct security answers, so changing the set must come
 * with an ADR update and an edit to this test, not a one-line Terraform change.
 */
const TERRAFORM = new URL('../../../infra/terraform/', import.meta.url);

const HAZARDS = Array.from({ length: 13 }, (_, i) => `s${i + 1}`);

/**
 * Terraform source with `#` and `//` comments removed. A cut inside a string (a URL) only removes
 * text, so it can make a check fail but never hide a BLOCK.
 */
function hcl(path: string): string {
  return readFileSync(new URL(path, TERRAFORM), 'utf8')
    .split('\n')
    .map((l) => l.replace(/\s*(#|\/\/).*$/, ''))
    .join('\n');
}

/** Every .tf file under infra/terraform, comments removed. */
function allTerraform(): { path: string; text: string }[] {
  return readdirSync(TERRAFORM, { recursive: true, encoding: 'utf8' })
    .filter((p) => p.endsWith('.tf') && !p.split(/[\\/]/).includes('.terraform'))
    .map((path) => ({ path, text: hcl(path) }));
}

/**
 * The `name = { k = "FLAG" | "BLOCK", ... }` map in envs/prod/main.tf, as key => action. Anything in
 * it other than literal `key = "FLAG"` or `key = "BLOCK"` entries (a function call, a reference)
 * fails, and so does a key given twice.
 */
function actionMap(name: string): Record<string, string> {
  const text = hcl('envs/prod/main.tf');
  const blocks = [...text.matchAll(new RegExp(`^\\s*${name}\\s*=\\s*\\{([^}]*)\\}\\s*$`, 'gm'))];
  expect(blocks, `${name} assigned once`).toHaveLength(1);
  const body = blocks[0]?.[1] ?? '';
  const entry = /(\w+)\s*=\s*"(FLAG|BLOCK)"/g;
  expect(body.replace(entry, '').trim(), `${name}: only "FLAG" or "BLOCK" literals`).toMatch(
    /^[\s,]*$/,
  );
  const pairs = [...body.matchAll(entry)].map((m) => [m[1] ?? '', m[2] ?? ''] as const);
  expect(new Set(pairs.map(([k]) => k)).size, `${name}: no key twice`).toBe(pairs.length);
  return Object.fromEntries(pairs);
}

const keysWith = (map: Record<string, string>, action: string) =>
  Object.keys(map)
    .filter((k) => map[k] === action)
    .sort();

/** ADR 0028, update of 2026-12-11 (#136): the only categories that block, on responses only. */
const RESPONSE_BLOCK = ['s1', 's2', 's3', 's4', 's5', 's8', 's9', 's10', 's11', 's12', 's13'];

describe('AI Gateway guardrails (ADR 0028)', () => {
  it('flags every prompt category and blocks none', () => {
    const map = actionMap('guardrails_prompt');
    expect(Object.keys(map).sort()).toEqual(['p1', ...HAZARDS].sort());
    expect(keysWith(map, 'BLOCK')).toEqual([]);
  });

  it('blocks exactly S1-S5 and S8-S13 on responses and flags P1, S6 and S7', () => {
    const map = actionMap('guardrails_response');
    expect(Object.keys(map).sort()).toEqual(['p1', ...HAZARDS].sort());
    expect(keysWith(map, 'BLOCK')).toEqual([...RESPONSE_BLOCK].sort());
    expect(keysWith(map, 'FLAG')).toEqual(['p1', 's6', 's7']);
  });

  it('the module passes both maps, and only to the gateway resource', () => {
    expect(hcl('modules/ai-gateway/main.tf')).toMatch(
      /guardrails\s*=\s*\{\s*prompt\s*=\s*var\.guardrails_prompt\s*response\s*=\s*var\.guardrails_response\s*\}/,
    );
  });

  it('there is one gateway and one use of the module', () => {
    const files = allTerraform();
    const count = (re: RegExp) => files.reduce((n, f) => n + (f.text.match(re)?.length ?? 0), 0);
    expect(count(/resource\s+"cloudflare_ai_gateway"/g)).toBe(1);
    expect(count(/source\s*=\s*"[^"]*ai-gateway[^"]*"/g)).toBe(1);
    // A second assignment anywhere (another module call, an override block) would win or add one.
    expect(count(/^\s*guardrails_prompt\s*=/gm)).toBe(1);
    expect(count(/^\s*guardrails_response\s*=/gm)).toBe(1);
  });

  it('no Terraform file this test cannot read (overrides, JSON syntax)', () => {
    const unread = readdirSync(TERRAFORM, { recursive: true, encoding: 'utf8' }).filter(
      (p) =>
        !p.split(/[\\/]/).includes('.terraform') &&
        /(^|[\\/])([^\\/]*_)?override\.tf(\.json)?$|\.tf\.json$/.test(p),
    );
    expect(unread).toEqual([]);
  });

  it('no /* */ block comments, which hcl() does not strip', () => {
    expect(allTerraform().filter((f) => f.text.includes('/*'))).toEqual([]);
  });
});
