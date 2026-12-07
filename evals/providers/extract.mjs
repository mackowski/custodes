// The JSON the agent would parse, as parseStructured (packages/llm/src/structured.ts) finds it:
// the first ```-fenced block, then the first balanced object (string-aware); the first that parses
// wins. A model that writes a second "corrected" object after the first is parsed as the agent
// parses it: the first object (#161, eval run 46898800072).

/** @param {string} t */
function firstObject(t) {
  const start = t.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return t.slice(start, i + 1);
  }
  return undefined;
}

/** @param {string} t */
function fencedBlock(t) {
  const open = t.indexOf('```');
  if (open < 0) return undefined;
  let start = open + 3;
  if (t.slice(start, start + 4).toLowerCase() === 'json') start += 4;
  const close = t.indexOf('```', start);
  return close < 0 ? undefined : t.slice(start, close).trim();
}

/** @param {string} t */
export function extractJson(t) {
  const fenced = fencedBlock(t);
  const object = firstObject(t);
  for (const c of [fenced, object]) {
    if (c === undefined) continue;
    try {
      JSON.parse(c);
      return c;
    } catch {
      /* next candidate */
    }
  }
  return fenced ?? object ?? t;
}
