/**
 * What the link audit reads from a page, beyond fetching it (#161, A/B rounds 4, 6 and 13):
 *
 * - host adapters: a few hosts render records with JavaScript or bury them in HTML, so the audit
 *   reads their machine-readable twin instead (the NVD and CVE JSON APIs, the RFC plain text);
 * - JavaScript shells: a page whose text is only a title and navigation cannot support or refute
 *   anything, so code says "verify manually" instead of letting the auditor call it WRONG-PAGE;
 * - notices: a page that says it is deprecated or superseded, or a known superseded revision, gets a
 *   code-written note, and the link is STALE at least;
 * - focus: a long document is cut to the parts that match the sentence that cites it, not to its
 *   first characters, so a section deep in an RFC or a flag deep in a manual reaches the auditor.
 *
 * Every adapter URL is built from a pattern match of the cited URL, never from page text, and is
 * fetched with the same `fetchable` checks as any link. Pure functions; no I/O.
 */
import { headingLike, locate } from './locate.js';

export interface Adapter {
  /** The URL actually fetched. */
  url: string;
  /** Code-written title shown to the auditor. */
  title: string;
  /** Turns the fetched body into the text the auditor reads; undefined when it does not parse. */
  render: (body: string) => string | undefined;
  /** Section the cited URL points at (`#section-6.3`), as a focus key. */
  section?: string;
}

const CVE_ID = /^CVE-\d{4}-\d{4,7}$/;

/** The adapter for a cited URL, or undefined when its host has none. */
export function adapterFor(cited: string): Adapter | undefined {
  let u: URL;
  try {
    u = new URL(cited);
  } catch {
    return undefined;
  }
  // Only a plain https link: http, a port or credentials stay "not fetched (host or scheme)", as
  // without an adapter (thirteenth security review of #184).
  if (u.protocol !== 'https:' || u.port !== '' || u.username !== '' || u.password !== '')
    return undefined;
  const host = u.hostname.toLowerCase();
  if (host === 'nvd.nist.gov') {
    const id = /^\/vuln\/detail\/([^/]+)\/?$/i.exec(u.pathname)?.[1]?.toUpperCase();
    if (id && CVE_ID.test(id))
      return {
        url: `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${id}`,
        title: `${id} (NVD record, read through the NVD API)`,
        render: renderNvd,
      };
  }
  if (host === 'www.cve.org' || host === 'cve.org') {
    const id = (
      u.pathname === '/CVERecord'
        ? u.searchParams.get('id')
        : /^\/CVERecord\/([^/]+)/.exec(u.pathname)?.[1]
    )?.toUpperCase();
    if (id && CVE_ID.test(id))
      return {
        url: `https://cveawg.mitre.org/api/cve/${id}`,
        title: `${id} (CVE record, read through the CVE API)`,
        render: renderCve,
      };
  }
  const rfc =
    host === 'www.rfc-editor.org' || host === 'rfc-editor.org'
      ? /^\/rfc\/rfc(\d{1,5})(?:\.html)?$/.exec(u.pathname)?.[1]
      : host === 'datatracker.ietf.org'
        ? /^\/doc\/(?:html\/)?rfc(\d{1,5})\/?$/.exec(u.pathname)?.[1]
        : undefined;
  if (rfc) {
    const section = /^#section-(\d+(?:\.\d+)*)$/.exec(u.hash)?.[1];
    return {
      url: `https://www.rfc-editor.org/rfc/rfc${rfc}.txt`,
      title: `RFC ${rfc} (plain text from rfc-editor.org)`,
      render: (body) => body,
      ...(section !== undefined ? { section } : {}),
    };
  }
  return undefined;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};

function parse(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/** An NVD API 2.0 answer as plain text: id, dates, English description, weaknesses, CVSS, references. */
export function renderNvd(body: string): string | undefined {
  const cve = obj(obj(arr(obj(parse(body))['vulnerabilities'])[0])['cve']);
  const id = str(cve['id']);
  if (!id) return undefined;
  const en = (list: unknown) =>
    arr(list)
      .map(obj)
      .filter((d) => d['lang'] === 'en')
      .map((d) => str(d['value']));
  const weaknesses = arr(cve['weaknesses']).flatMap((w) => en(obj(w)['description']));
  const metrics = obj(cve['metrics']);
  const cvss = Object.values(metrics)
    .flatMap(arr)
    .map((m) => obj(obj(m)['cvssData']))
    .map(
      (d) =>
        `${str(d['version'])} ${typeof d['baseScore'] === 'number' ? String(d['baseScore']) : ''} ${str(d['vectorString'])}`,
    )
    .filter((s) => s.trim() !== '');
  const refs = arr(cve['references'])
    .map(obj)
    .map(
      (r) =>
        `- ${str(r['url'])}${arr(r['tags']).length ? ` (${arr(r['tags']).map(str).join(', ')})` : ''}`,
    );
  return [
    id,
    `Published: ${str(cve['published'])}; last modified: ${str(cve['lastModified'])}; status: ${str(cve['vulnStatus'])}`,
    `Description: ${en(cve['descriptions']).join(' ')}`,
    weaknesses.length ? `Weaknesses: ${weaknesses.join(', ')}` : '',
    cvss.length ? `CVSS: ${cvss.join('; ')}` : '',
    refs.length ? `References:\n${refs.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** A CVE JSON 5 record as plain text: id, state, CNA description, affected products, references. */
export function renderCve(body: string): string | undefined {
  const rec = obj(parse(body));
  const id = str(obj(rec['cveMetadata'])['cveId']);
  if (!id) return undefined;
  const cna = obj(obj(rec['containers'])['cna']);
  const desc = arr(cna['descriptions'])
    .map(obj)
    .filter((d) => str(d['lang']).startsWith('en'))
    .map((d) => str(d['value']));
  const affected = arr(cna['affected'])
    .map(obj)
    .map((a) => `${str(a['vendor'])} ${str(a['product'])}`.trim())
    .filter(Boolean);
  const refs = arr(cna['references']).map((r) => `- ${str(obj(r)['url'])}`);
  return [
    id,
    `State: ${str(obj(rec['cveMetadata'])['state'])}; published: ${str(obj(rec['cveMetadata'])['datePublished'])}`,
    `Description: ${desc.join(' ')}`,
    affected.length ? `Affected: ${affected.join(', ')}` : '',
    refs.length ? `References:\n${refs.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Less visible text than this, besides the title, on a page that loads scripts: a shell. */
const SHELL_TEXT_CHARS = 40;

/**
 * An HTML page whose text cannot support anything: a page that loads scripts and shows next to no
 * text of its own (NVD's CVE pages, crbug.com), or a short page that asks for JavaScript. Code calls
 * it "verify manually". A short page without scripts is just short, and the auditor judges it.
 */
export function looksLikeShell(html: string, title: string, text: string): boolean {
  const visible = text.replace(title, '').replace(/\s+/g, '');
  if (visible.length < SHELL_TEXT_CHARS && /<script\b/i.test(html)) return true;
  return (
    text.length < 3_000 &&
    /\b(enable|requires?|turn on|needs?)\s+(javascript|js)\b|javascript is (disabled|required)/i.test(
      text,
    )
  );
}

/** Known superseded revisions: the page itself may not say so (OWASP PR 2941, NIST 800-63 FAQ). */
const SUPERSEDED: readonly { url: RegExp; note: string }[] = [
  {
    url: /^https:\/\/pages\.nist\.gov\/800-63-(FAQ|3)\b|^https:\/\/nvlpubs\.nist\.gov\/nistpubs\/SpecialPublications\/NIST\.SP\.800-63(-3|b|B|c|C|a|A)\.pdf$/,
    note: 'reflects NIST SP 800-63-3, which SP 800-63-4 (2025) supersedes',
  },
];

/** Banners specific enough to trust anywhere on the page (OWASP MAS puts its own after the menus). */
const EXACT_BANNERS: readonly { re: RegExp; note: string }[] = [
  {
    re: /\bDeprecated Test\b|\bThis (test|page|document|guide) is deprecated\b/,
    note: 'the page marks itself deprecated',
  },
  { re: /\bObsoleted by:?\s*\d/, note: 'the RFC header says it is obsoleted by a later RFC' },
];
/** Wording prose can also use: only trusted at the top of the page or right after its heading. */
const NEAR_BANNERS: readonly { re: RegExp; note: string }[] = [
  {
    re: /\b(superseded by|has been withdrawn|was withdrawn|withdrawn on)\b/i,
    note: 'the page says it is superseded or withdrawn',
  },
];
const NEAR_CHARS = 1_500;

/**
 * A code-written note when the source is outdated, else undefined. The note never quotes the page:
 * it is chosen from fixed phrases, so it can sit outside the untrusted envelope.
 */
export function outdatedNote(url: string, text: string, title = ''): string | undefined {
  for (const s of SUPERSEDED) if (s.url.test(url)) return s.note;
  for (const b of EXACT_BANNERS) if (b.re.test(text)) return b.note;
  // The top of the page, and the text after each place the title's first part appears (the
  // heading, past any menus that repeat it).
  const stem = title.split(/\s+[-|–]\s+/)[0]?.trim() ?? '';
  const near = [text.slice(0, NEAR_CHARS)];
  if (stem.length >= 8)
    for (const at of findAll(text, stem, 20)) near.push(text.slice(at, at + NEAR_CHARS));
  for (const b of NEAR_BANNERS) if (near.some((t) => b.re.test(t))) return b.note;
  return undefined;
}

const STOP = new Set(
  'should which their there these those about after before between through without within other where while being would could using against because'.split(
    ' ',
  ),
);

/** What to look for in a page: section numbers, code literals, quoted phrases and rarer words of the citing sentence. */
export function focusKeys(
  context: string,
  section?: string,
): { strong: string[]; words: string[] } {
  const strong = new Set<string>();
  if (section) strong.add(section);
  for (const m of context.matchAll(/(?:§+\s*|\bsection\s+|\bsec\.\s*)(\d+(?:\.\d+)+)/gi))
    if (m[1]) strong.add(m[1]);
  for (const m of context.matchAll(/`([^`\n]{3,80})`/g)) if (m[1]) strong.add(m[1].trim());
  for (const m of context.matchAll(/["“]([^"”\n]{6,80})["”]/g)) if (m[1]) strong.add(m[1].trim());
  for (const m of context.matchAll(/(?<![\w-])(--?[a-z][\w-]{2,40})/gi)) if (m[1]) strong.add(m[1]);
  const words = [
    ...new Set(
      (context.replace(/https?:\/\/\S+/g, ' ').match(/[A-Za-z][A-Za-z-]{5,}/g) ?? [])
        .map((w) => w.toLowerCase())
        .filter((w) => !STOP.has(w)),
    ),
  ];
  return { strong: [...strong], words };
}

/** Characters of the document's start always kept: its title, status and banners. */
const FOCUS_HEAD = 1_500;
/** Characters on each side of a hit. */
const FOCUS_AROUND = 1_200;

const findAll = (hay: string, needle: string, max = 50): number[] => {
  const out: number[] = [];
  let from = 0;
  while (out.length < max) {
    const at = hay.indexOf(needle, from);
    if (at === -1) break;
    out.push(at);
    from = at + needle.length;
  }
  return out;
};

/**
 * The text cut to `budget` characters around what the citing sentence talks about. A text that
 * fits is returned whole. Otherwise: the document's start, then windows around matches, best first
 * (a section heading or a code literal outweighs a plain word), shown in document order and marked
 * with "[…]" where text was left out. Without any match it is the plain start of the text.
 */
const FOCUS_MAX_HITS = 300;

export function focusExcerpt(
  text: string,
  context: string,
  budget: number,
  section?: string,
): string {
  if (text.length <= budget) return text;
  const { strong, words } = focusKeys(context, section);
  const lower = text.toLowerCase();
  const hits: { at: number; weight: number }[] = [];
  for (const k of strong) {
    const sec = /^\d+(?:\.\d+)+$/.test(k) ? locate(text, k) : undefined;
    if (sec) hits.push({ at: sec.at, weight: headingLike(text, sec.at) ? 8 : 4 });
    else for (const at of findAll(lower, k.toLowerCase())) hits.push({ at, weight: 4 });
  }
  // A plain word counts only where it is rare in the document: common ones match everywhere.
  for (const w of words) {
    const at = findAll(lower, w, 21);
    if (at.length > 0 && at.length <= 20) for (const a of at) hits.push({ at: a, weight: 1 });
  }
  if (hits.length === 0) return text.slice(0, budget);
  // The heaviest FOCUS_MAX_HITS only: scoring is quadratic, and both the citing sentence and the
  // page are the author's (third security review of #184).
  hits.sort((a, b) => b.weight - a.weight || a.at - b.at);
  hits.length = Math.min(hits.length, FOCUS_MAX_HITS);
  // Score each hit's window by every hit inside it, then take the best windows that fit.
  // A hit whose window ends inside the head is already shown (lean review of #184: such windows
  // had end < start and a negative size).
  const windows = hits.flatMap((h) => {
    const start = Math.max(FOCUS_HEAD, h.at - FOCUS_AROUND);
    const end = Math.min(text.length, h.at + FOCUS_AROUND);
    if (end <= start) return [];
    const score = hits.filter((o) => o.at >= start && o.at < end).reduce((s, o) => s + o.weight, 0);
    return [{ start, end, score }];
  });
  windows.sort((a, b) => b.score - a.score || a.start - b.start);
  const chosen: { start: number; end: number }[] = [];
  // The head plus the closing "\n[…]" (4 characters).
  let used = Math.min(FOCUS_HEAD, text.length) + 4;
  for (const w of windows) {
    if (chosen.some((c) => w.start < c.end && w.end > c.start)) continue;
    const size = w.end - w.start + 5;
    if (used + size > budget) continue;
    chosen.push(w);
    used += size;
  }
  chosen.sort((a, b) => a.start - b.start);
  const parts = [text.slice(0, FOCUS_HEAD)];
  let at = FOCUS_HEAD;
  for (const c of chosen) {
    parts.push(c.start > at ? `\n[…]\n${text.slice(c.start, c.end)}` : text.slice(at, c.end));
    at = c.end;
  }
  if (at < text.length) parts.push('\n[…]');
  return parts.join('');
}
