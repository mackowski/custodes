import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * AI Gateway Guardrails run in FLAG mode only (ADR 0028): they mark requests in the gateway logs
 * and never block. A BLOCK would stall agents on false positives in security content, so moving a
 * category to BLOCK must come with an ADR and an edit to this test, not a one-line Terraform change.
 */
const TERRAFORM = new URL('../../../infra/terraform/', import.meta.url);

const HAZARDS = Array.from({ length: 14 }, (_, i) => `s${i + 1}`);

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
 * The `name = { k = "FLAG", ... }` map in envs/prod/main.tf. Anything in it other than literal
 * `key = "FLAG"` entries (a function call, BLOCK, a reference) fails.
 */
function flagMap(name: string): string[] {
  const text = hcl('envs/prod/main.tf');
  const blocks = [...text.matchAll(new RegExp(`^\\s*${name}\\s*=\\s*\\{([^}]*)\\}\\s*$`, 'gm'))];
  expect(blocks, `${name} assigned once`).toHaveLength(1);
  const body = blocks[0]?.[1] ?? '';
  const keys = [...body.matchAll(/(\w+)\s*=\s*"FLAG"/g)].map((m) => m[1]);
  expect(body.replace(/(\w+)\s*=\s*"FLAG"/g, '').trim(), `${name}: only "FLAG" literals`).toMatch(
    /^[\s,]*$/,
  );
  return keys.filter((k): k is string => k !== undefined);
}

describe('AI Gateway guardrails (ADR 0028)', () => {
  it('flags every prompt category and blocks none', () => {
    expect(flagMap('guardrails_prompt').sort()).toEqual(['p1', ...HAZARDS].sort());
  });

  it('flags every response category and blocks none', () => {
    expect(flagMap('guardrails_response').sort()).toEqual(['p1', ...HAZARDS].sort());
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
