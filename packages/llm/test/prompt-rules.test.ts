import { describe, expect, it } from 'vitest';
import { UNTRUSTED_RULES_PLACEHOLDER, withUntrustedRules } from '../src/prompt-rules.js';
import { UNTRUSTED_DATA_RULES } from '../src/untrusted.js';

describe('withUntrustedRules (prompt text files, ADR 0029)', () => {
  const P = UNTRUSTED_RULES_PLACEHOLDER;
  it('puts the rules in place of the placeholder line and drops one trailing newline', () => {
    expect(withUntrustedRules(`You are x.\n\n${P}\n\nRules:\n- one\n`)).toBe(
      `You are x.\n\n${UNTRUSTED_DATA_RULES}\n\nRules:\n- one`,
    );
  });
  it('refuses a template without the placeholder, with two, or with it inside a line', () => {
    for (const t of ['no rules here\n', `${P}\n${P}\n`, `a ${P} b\n`, `${P}x\n`])
      expect(() => withUntrustedRules(t), t).toThrow(/placeholder/);
  });
});
