// Writes the system prompts that live in text files into their eval suites, before promptfoo runs
// (#133, ADR 0029). self-improvement may rewrite those text files, so this script only reads them
// as text: it never imports or runs a file the agent can write. It puts in the untrusted-data rules
// with the agent's own function, refuses template syntax promptfoo would render (`env` holds the
// eval secrets) and writes `evals/agents/<suite>/system.txt`, which is never committed.
//
// CI bundles and runs it in evals.yml; locally, from the repository root:
//   pnpm --filter ./workers/agents exec esbuild ../../evals/lib/write-prompts.ts --bundle \
//     --platform=node --format=esm --outfile=/tmp/write-prompts.mjs && node /tmp/write-prompts.mjs
import process from 'node:process';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { PROMPT_FILES, promptFromTemplate } from './prompt-template.js';

/** A plain file's text; a symlink or anything else is refused. */
function readPlain(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`not a plain file: ${path}`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function writePrompts(root: string): number {
  for (const [suite, file] of Object.entries(PROMPT_FILES)) {
    const prompt = promptFromTemplate(readPlain(`${root}${file}`));
    const target = `${root}evals/agents/${suite}/system.txt`;
    // Never write through a link left at the target (the read side refuses links too).
    rmSync(target, { force: true });
    writeFileSync(target, `${prompt}\n`, { flag: 'wx' });
  }
  return Object.keys(PROMPT_FILES).length;
}

if (process.argv[1]?.endsWith('write-prompts.mjs') === true) {
  console.log(`wrote ${String(writePrompts(`${process.cwd()}/`))} prompt(s)`);
}
