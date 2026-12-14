// The prompts that live in text files (#133, ADR 0029), as the agent builds them. Pure (no file
// system), so the Worker tests and evals/lib/write-prompts.ts share it.
import { withUntrustedRules } from '../../packages/llm/src/prompt-rules.js';
import { templateProblem } from './cases-lessons.js';

/** Suite → the prompt text file the agent ships. */
export const PROMPT_FILES: Readonly<Record<string, string>> = {
  'proposal-review': 'workers/agents/src/agents/specialists/proposal-system.md',
};

/** The prompt as the agent builds it, or an error naming the problem. Pure. */
export function promptFromTemplate(template: string): string {
  const prompt = withUntrustedRules(template);
  const problem = templateProblem(prompt);
  if (problem !== null) throw new Error(`prompt refused: ${problem}`);
  return prompt;
}
