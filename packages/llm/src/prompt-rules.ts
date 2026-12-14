import { UNTRUSTED_DATA_RULES } from './untrusted.js';

// Kept apart from untrusted.ts on purpose: that file is an eval shared path (every suite runs when
// it changes), and this helper shapes only the prompts kept as text files.

/** Where a prompt kept as a text file takes `UNTRUSTED_DATA_RULES`: one line, exactly once. */
export const UNTRUSTED_RULES_PLACEHOLDER = '[[UNTRUSTED_DATA_RULES]]';

/**
 * A system prompt kept as a text file (ADR 0029: self-improvement may rewrite it, so it holds no
 * code), with the rules put in by code. Throws unless the placeholder stands alone on one line
 * exactly once, so a rewrite cannot drop the rules. One trailing newline is removed.
 */
export function withUntrustedRules(template: string): string {
  const lines = template.split('\n');
  const at = lines.filter((l) => l === UNTRUSTED_RULES_PLACEHOLDER).length;
  if (at !== 1 || template.split(UNTRUSTED_RULES_PLACEHOLDER).length !== 2)
    throw new Error('prompt template: the rules placeholder must stand alone on one line, once');
  return template.replace(UNTRUSTED_RULES_PLACEHOLDER, UNTRUSTED_DATA_RULES).replace(/\n$/, '');
}
