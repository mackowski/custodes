import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * AI Gateway Guardrails run in FLAG mode only (ADR 0028): they mark requests in the gateway logs
 * and never block. A BLOCK would stall agents on false positives in security content, so moving a
 * category to BLOCK must come with an ADR and an edit to this test, not a one-line Terraform change.
 */
const TERRAFORM = new URL('../../../infra/terraform/', import.meta.url);

const HAZARDS = Array.from({ length: 13 }, (_, i) => `s${i + 1}`);

/** The `name = { k = "V", ... }` map literal assigned in the ai_gateway module block. */
function guardrailsMap(name: string): Record<string, string> {
  const text = readFileSync(new URL('envs/prod/main.tf', TERRAFORM), 'utf8');
  const block = new RegExp(`^\\s*${name}\\s*=\\s*\\{([^}]*)\\}`, 'm').exec(text);
  if (!block?.[1]) throw new Error(`${name} not found in envs/prod/main.tf`);
  const entries = [...block[1].matchAll(/(\w+)\s*=\s*"([^"]*)"/g)].map((m) => [m[1], m[2]]);
  return Object.fromEntries(entries) as Record<string, string>;
}

describe('AI Gateway guardrails (ADR 0028)', () => {
  it('flags every prompt category and blocks none', () => {
    const prompt = guardrailsMap('guardrails_prompt');
    expect(Object.keys(prompt).sort()).toEqual(['p1', ...HAZARDS].sort());
    expect(new Set(Object.values(prompt))).toEqual(new Set(['FLAG']));
  });

  it('flags every response category and blocks none', () => {
    const response = guardrailsMap('guardrails_response');
    expect(Object.keys(response).sort()).toEqual([...HAZARDS].sort());
    expect(new Set(Object.values(response))).toEqual(new Set(['FLAG']));
  });

  it('the module passes both maps to the gateway resource', () => {
    const module = readFileSync(new URL('modules/ai-gateway/main.tf', TERRAFORM), 'utf8');
    expect(module).toMatch(/prompt\s*=\s*var\.guardrails_prompt/);
    expect(module).toMatch(/response\s*=\s*var\.guardrails_response/);
  });
});
