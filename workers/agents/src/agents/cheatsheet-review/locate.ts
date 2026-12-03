/**
 * Finding a section or a quoted phrase in a long source text, shared by the claim verifier (#90)
 * and the link audit's excerpt focus (#161 items 8, 23). No dependencies, pure.
 */
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The locator as a pattern: whitespace runs match any whitespace; a number never matches a longer one. */
export function pattern(locator: string): RegExp {
  const body = locator.split(/\s+/).map(escape).join('\\s+');
  // A number at either end never runs into a longer one ("5.1.1" vs "5.1.10" or "15.1.1", "page 12"
  // vs "page 120"); a word at the end never runs into a numbered revision ("800-63B" vs "800-63B-4").
  const before = /^\d/.test(locator) ? '(?<![\\w.])' : '';
  const after = /\d$/.test(locator) ? '(?!\\w|\\.\\d|-\\d)' : /\w$/.test(locator) ? '(?!-\\d)' : '';
  return new RegExp(`${before}${body}${after}`, 'giu');
}

/** A match at the start of a line (heading or list), on a line that is not a table-of-contents entry. */
export function headingLike(text: string, at: number): boolean {
  const start = text.lastIndexOf('\n', at - 1) + 1;
  const endAt = text.indexOf('\n', at);
  const line = text.slice(start, endAt === -1 ? undefined : endAt);
  return /^[\s#*>|-]*$/.test(text.slice(start, at)) && !/(\.\s?){4,}|…{2,}/.test(line);
}

/**
 * Where the locator is in the text, matched with whitespace normalised and case ignored: the literal
 * locator, else its leading section number ("§3.1.3", "Section 3.1.3 Embedded malware" → "3.1.3",
 * only numbers with a dot). Of several matches, the last one that starts a line and is not a
 * table-of-contents entry (the section itself, after the contents), else the first.
 */
export function locate(text: string, locator: string): { at: number; length: number } | undefined {
  const l = locator
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .trim();
  if (l.length < 2) return undefined;
  const candidates = [l];
  const section = /^(?:§+\s*|section\s+|sec\.\s*)?(\d+(?:\.\d+)+)(?![\w.]|\.\d)/i.exec(l)?.[1];
  if (section !== undefined && section !== l) candidates.push(section);
  for (const c of candidates) {
    // At most 500 matches are looked at: a short locator in a converted PDF can match very often.
    const hits: RegExpExecArray[] = [];
    for (const h of text.matchAll(pattern(c))) if (hits.push(h) >= 500) break;
    const first = hits[0];
    if (!first) continue;
    const pick = hits.filter((h) => headingLike(text, h.index)).at(-1) ?? first;
    return { at: pick.index, length: pick[0].length };
  }
  return undefined;
}
