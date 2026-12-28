/**
 * The review GitHub shows (ADR 0017). Code writes the structure and the LLM notice; model text is
 * made inert: one line, no HTML, no images, no clickable links except pages the link auditor
 * fetched, and no @mentions. Suggestions are checked against the diff before they become inline
 * comments; the rest stay in the body as text. Pure.
 */
import { inertText } from '@custodes/llm';
import { INLINE_COMMENT_BODY_MAX } from '@custodes/schema';
import { inOneHunk, type Hunk } from './diff.js';
import { model, type Role, type RoleOutcome } from './lineup.js';
import type { ChangeClass } from './scope.js';
import type { Dimension, Item, ReviewDecision } from './types.js';
import { publicLogTail, runName, type ProcessItem } from './process.js';
import type { FailedJobLog } from '@custodes/schema';

export const DOCS_URL =
  'https://github.com/mackowski/custodes/blob/main/docs/agents/cheatsheet-review.md';

/** Upper bound for the review body: the broker allows 60 000 and appends a trailer. */
const BODY_LIMIT = 55_000;

/** Placeholders for allowed URLs; inertText has already removed every control character. */
const SLOT = (i: number) => `\u0001${i}\u0001`;

/**
 * Markdown-safe single line of model text. Truncated first, then:
 * - URLs the link auditor fetched and accepted become `<url>` autolinks; nothing else can become a
 *   link: `[` and `]` become entities (no inline or reference links), every other `http(s)://` URL or
 *   `www.` host is shown whole in a double-backtick code span that no model backtick can pair with
 *   (GitHub never links code; #155), and `//host` or `https:/host` are inert as plain text;
 * - every `@` becomes a full-width `＠`, so no mention and no e-mail autolink, inside URLs too;
 * - `<` and `>` are escaped, so no HTML.
 * GitHub references (`#123`, `owner/repo#123`, commit SHAs) are not neutralised: they link
 * within GitHub only (known, older than #155).
 */
export function inertMarkdown(s: string, allowed: ReadonlySet<string>, max = 800): string {
  const kept: string[] = [];
  const shown: string[] = [];
  // Runs of two or more backticks become one: the double-backtick spans below are then the only
  // ones in the text, so a stray model backtick can never pair with them and free a URL.
  const text = inertText(s, max)
    .replace(/`{2,}/g, '`')
    .replace(/@/g, '＠')
    .replace(URL_OR_WWW, (token) => {
      const url = token.replace(/^`|`$/g, '');
      const raw = url.replace(/＠/g, '@');
      if (allowed.has(raw)) {
        kept.push(raw);
        return SLOT(kept.length - 1);
      }
      // #155: an unchecked URL is shown whole in a code span (GitHub never links code), instead of
      // the old `https[:]//www[.]` that read as a typo to authors (OWASP PRs 2882, 2953).
      shown.push(url);
      return CODE(shown.length - 1);
    });
  // `&` first: a character reference such as `&#64;victim` would otherwise render as a live mention
  // (sixth security review of #155; specialists/evidence.ts drops them for the same reason).
  const inert = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    // Entities, not backslashes: a model backslash or tableCell's doubling would undo `\[` and
    // free a link such as `[x](//evil.example)` (third security review of #155).
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;');
  // \u0001 and \u0002 cannot come from the model: inertText removed every control character first.
  return (
    inert
      // eslint-disable-next-line no-control-regex
      .replace(/\u0001(\d+)\u0001/g, (_, i: string) => `<${kept[Number(i)] ?? ''}>`)
      // Spaces around the span: a model backtick next to it would otherwise make a longer run that
      // no longer pairs with the closing one, and the URL would be left outside code.
      // eslint-disable-next-line no-control-regex
      .replace(/\u0002(\d+)\u0002/g, (_, i: string) => ` \`\` ${shown[Number(i)] ?? ''} \`\` `)
  );
}

/** An http(s) URL or a bare `www.` host: both are autolinked by GitHub outside code. */
// GFM autolinks www. after _, *, ~ or (: `\b` misses `_www.` (security review of #155).
// One backtick the model already put around the URL is consumed, so it does not show (lean review).
const URL_OR_WWW = /`?(?:(?:https?|ftp):\/\/|(?<![A-Za-z0-9])www\.)[^\s<>"'`)\]]+`?/gi;
const CODE = (i: number) => `\u0002${i}\u0002`;

const NONE: ReadonlySet<string> = new Set();

/** Link-like or mention-like tokens a suggestion must not add to the cheat sheet. */
const RISKY =
  /https?:\/\/[^\s)<>"'\]]+|\bwww\.[^\s)<>"'\]]+|(?:^|[\s(])\/\/[^\s)<>"'\]]+|@[A-Za-z0-9][A-Za-z0-9-]*|<\/?[A-Za-z][^>]*>/gi;

/** Risky tokens in `replacement` that the replaced text does not already contain. */
export function addedRisk(replacement: string, current: string): string[] {
  const before = new Set((current.match(RISKY) ?? []).map((t) => t.trim()));
  return (replacement.match(RISKY) ?? []).map((t) => t.trim()).filter((t) => !before.has(t));
}

/** One Markdown table cell: backslashes first, so a trailing `\` cannot unescape the `|` after it. */
export function tableCell(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

export interface InlineComment {
  path: string;
  line: number;
  startLine?: number;
  side: 'RIGHT';
  body: string;
}

export interface CheckedSuggestions {
  comments: InlineComment[];
  /**
   * Suggestions that could not be placed on the diff, rendered in the body instead.
   * `text`: the proposed replacement, shown inert so a maintainer can apply it by hand (#79.5).
   * `keep`: links in it that the link audit fetched and accepted, shown as they are. A replacement
   * with any other link, mention or HTML is not shown at all (its text is empty): a "[removed]"
   * link in paste-ready text is a dead link (OWASP PRs 2976, 3008).
   */
  rejected: { file: string; line: number; why: string; text: string; keep: string[] }[];
}

/** The current text of new-side lines `start..end`, when the hunks show all of them. */
function currentText(hunks: readonly Hunk[], start: number, end: number): string | undefined {
  const lines = hunks
    .flatMap((h) => h.lines)
    .filter((l) => l.newLine !== undefined && l.newLine >= start && l.newLine <= end);
  return lines.length === end - start + 1 ? lines.map((l) => l.text).join('\n') : undefined;
}

/**
 * Backticked literals, link targets and numbers in the current text that a replacement no longer
 * contains (#161 item 11): `169.254.0.0/16`, a URL, "3 times".
 */
export function droppedFacts(head: string, replacement: string): string[] {
  // The author writes these lines: `](` repeated makes the link regex quadratic (1.3 s on 65 KB),
  // so only the first 8 KB is read (fourteenth security review of #184).
  const current = head.slice(0, 8_000);
  const tokens = [
    ...[...current.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? ''),
    ...[...current.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? ''),
    ...[...current.matchAll(/(?<![\w./-])\d+(?:[.,]\d+)*%?(?![\w/-]|[.,]\d)/g)].map((m) => m[0]),
  ];
  return [...new Set(tokens)].filter((t) => t !== '' && !replacement.includes(t));
}

export function checkSuggestions(
  suggestions: ReviewDecision['suggestions'],
  hunksByFile: ReadonlyMap<string, Hunk[]>,
  allowed: ReadonlySet<string>,
  /** #161 item 15: sources the link audit found outdated; a suggestion must replace, not keep, them. */
  stale: ReadonlySet<string> = new Set(),
): CheckedSuggestions {
  const out: CheckedSuggestions = { comments: [], rejected: [] };
  const taken = new Set<string>();
  for (const s of suggestions) {
    const hunks = hunksByFile.get(s.file);
    const start = s.startLine ?? s.line;
    const reject = (why: string) => {
      const risky = (s.replacement.match(RISKY) ?? []).map((t) => t.trim());
      const unknown = risky.filter((t) => !allowed.has(t));
      out.rejected.push(
        unknown.length > 0
          ? {
              file: s.file,
              line: s.line,
              why: `${why} (not shown: it contains a link, mention or HTML that was not checked)`,
              text: '',
              keep: [],
            }
          : { file: s.file, line: s.line, why, text: s.replacement, keep: risky },
      );
    };
    if (!hunks) {
      reject('file not in this pull request');
      continue;
    }
    if (!inOneHunk(hunks, start, s.line)) {
      reject('lines outside the changed hunks');
      continue;
    }
    if (s.replacement.includes('````')) {
      reject('replacement contains a four-backtick fence');
      continue;
    }
    const current = currentText(hunks, start, s.line);
    if (current === s.replacement) {
      reject('replacement equals the current text');
      continue;
    }
    // One click commits a suggestion into the cheat sheet: it may not add links, mentions or HTML.
    if (addedRisk(s.replacement, current ?? '').length > 0) {
      reject('replacement adds a link, mention or HTML; apply it by hand if it is right');
      continue;
    }
    // OWASP PR 2941: a suggestion reworded the sentence around an outdated NIST FAQ and kept it.
    if ([...stale].some((u) => s.replacement.includes(u))) {
      reject('keeps a source the link audit found outdated; replace the source instead');
      continue;
    }
    // #161 item 11 (OWASP PR 3043): a rewording may not silently drop a literal, link or number.
    const dropped = droppedFacts(current ?? '', s.replacement).filter(
      (t) => !s.rationale.includes(t),
    );
    if (dropped.length > 0) {
      reject(
        `drops ${dropped
          .slice(0, 3)
          .map((t) => `\`${inertText(t, 60).replace(/`/g, '')}\``)
          .join(', ')} from the line; apply it by hand if that is intended`,
      );
      continue;
    }
    const key = `${s.file}:${start}-${s.line}`;
    if (taken.has(key)) {
      reject('another suggestion covers these lines');
      continue;
    }
    const body = `${inertMarkdown(s.rationale, allowed, 400)}\n\n\`\`\`\`suggestion\n${s.replacement}\n\`\`\`\``;
    // Escaping can grow the rationale fourfold. Cutting the body to fit would cut the suggestion
    // block, and one click would then commit a truncated replacement.
    if (body.length > INLINE_COMMENT_BODY_MAX) {
      reject('too long for an inline comment; apply it by hand if it is right');
      continue;
    }
    taken.add(key);
    out.comments.push({
      path: s.file,
      line: s.line,
      ...(s.startLine !== undefined && s.startLine < s.line ? { startLine: s.startLine } : {}),
      side: 'RIGHT',
      body,
    });
    if (out.comments.length === 20) break;
  }
  return out;
}

const ROLE_LABEL: Record<Role, string> = {
  'scope-classifier': 'scope',
  'security-reviewer': 'security',
  'security-second-voice': 'security (second voice)',
  'practicality-reviewer': 'practicality',
  'duplication-checker': 'duplication & placement',
  'link-auditor': 'links & sources',
  'language-reviewer': 'language',
  'claim-verifier': 'claim check',
  judge: 'decision',
};

/**
 * Which reviewers speak for each dimension of the table. Links & sources is left out: its HTTP
 * and anchor checks are deterministic and still run, and can still block, without the model.
 */
const DIMENSION_ROLES: Partial<Record<Dimension, readonly Role[]>> = {
  Security: ['security-reviewer', 'security-second-voice'],
  Practicality: ['practicality-reviewer'],
  'Duplication & placement': ['duplication-checker'],
  Language: ['language-reviewer'],
};

/**
 * Dimensions that were asked for but whose every reviewer was unavailable. The table says NOT RUN
 * for them whatever the judge wrote: a verdict there would be the judge's guess, not a review.
 */
export function dimensionsNotRun(outcomes: readonly RoleOutcome[]): Set<Dimension> {
  const out = new Set<Dimension>();
  for (const [dim, roles] of Object.entries(DIMENSION_ROLES) as [Dimension, readonly Role[]][]) {
    const asked = outcomes.filter((o) => roles.includes(o.role));
    if (asked.length > 0 && asked.every((o) => o.status === 'unavailable')) out.add(dim);
  }
  return out;
}

/** Error classes (never error text) in words an operator reads at a glance. */
export function readableWhy(why: string): string {
  const parts = why.split('; ').map((p) => {
    if (p.includes('guardrail_prompt_blocked'))
      return 'blocked by the AI Gateway guardrails (input)';
    if (p.includes('guardrail_response_blocked'))
      return 'blocked by the AI Gateway guardrails (answer)';
    if (p.includes('max_tokens')) return 'reasoning used the whole token budget';
    if (p.includes('refusal')) return 'the model refused';
    if (/\b429\b/.test(p)) return 'rate limited';
    if (/\b(408|504)\b|timeout/i.test(p)) return 'timed out';
    if (p.includes('StructuredOutputError')) return 'answer did not parse';
    return p;
  });
  return parts.join('; ').slice(0, 120);
}

export function modelLine(o: RoleOutcome): string {
  const label = ROLE_LABEL[o.role];
  switch (o.status) {
    case 'ran':
      return `${label}: ${model(o.model).id}`;
    case 'fallback':
      return `${label}: ~~${model(o.failed).id}~~ (unavailable: ${readableWhy(o.why)}) → ${model(o.model).id}`;
    case 'unavailable':
      return `${label}: unavailable (${o.tried.join(', ')}: ${readableWhy(o.why)})`;
  }
}

function reviewModelLine(o: RoleOutcome): string | null {
  return o.status === 'unavailable' ? null : `${ROLE_LABEL[o.role]}: ${model(o.model).id}`;
}

const INVISIBLE_CHARS = /[\p{Cc}\p{Cf}]/gu;

/**
 * Model text shown in a code block for a human to copy: no hidden characters, every link, `//host`,
 * mention and HTML tag the suggestion checks reject replaced by "[removed]" (the text is meant to be
 * pasted, so a defanged link would still carry the attacker's target) unless it is in `keep` (a link
 * the link auditor accepted; checkSuggestions shows no text when any other remains), no run of four backticks
 * that could close the block, at most 600 characters with a visible marker when clipped.
 */
export function inertCode(s: string, keep: readonly string[] = []): string {
  const clipped = s.length > 600;
  const text = s
    .slice(0, 600)
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((l) => l.replace(INVISIBLE_CHARS, ' ').trimEnd())
    .join('\n')
    .replace(RISKY, (m) =>
      keep.includes(m.trim()) ? m : /^[\s(]/.test(m) ? `${m[0]}[removed]` : '[removed]',
    )
    .replace(/`{4,}/g, '```');
  return clipped ? `${text}\n…(clipped)` : text;
}

/** Whether to ask for changes: only for a security or links BLOCKER, never on one's own PR. */
export function reviewEvent(
  d: ReviewDecision,
  ownPull: boolean,
  /** Dimensions whose own reviewer returned BLOCK: the judge's label alone is not enough. */
  confirmed: ReadonlySet<'Security' | 'Links & sources'>,
): 'COMMENT' | 'REQUEST_CHANGES' {
  const blocker = d.mustFix.some(
    (i) =>
      i.severity === 'BLOCKER' &&
      (i.dimension === 'Security' || i.dimension === 'Links & sources') &&
      confirmed.has(i.dimension),
  );
  return blocker && d.verdict !== 'MERGE' && !ownPull ? 'REQUEST_CHANGES' : 'COMMENT';
}

export interface ReviewBodyInput {
  decision: ReviewDecision;
  outcomes: readonly RoleOutcome[];
  changeClass: ChangeClass;
  classWhy: string;
  facts: string;
  rejected: CheckedSuggestions['rejected'];
  linkNotes: readonly string[];
  /** #89: every external link that was checked (code statuses or the auditor's enum). */
  linkChecks?: readonly {
    url: string;
    moved: boolean;
    status: string;
    previous?: string;
    replaced?: string;
  }[];
  allowed: ReadonlySet<string>;
  /** #161 item 16: who each earlier request came from, by lower-case login. */
  requesters?: ReadonlyMap<string, 'maintainer' | 'other' | 'automated'>;
  /** #161: findings made by code, listed before the judge's at their severity. */
  process?: readonly ProcessItem[];
  /** #161 item 9: failed CI jobs; their log tail is shown under Scope & process. */
  ciLogs?: readonly FailedJobLog[];
  /** ADR 0027: the deep pass in one code-written line (`deepSummary`, no hosts), under the models. */
  deep?: string;
}

function items(
  title: string,
  list: readonly Item[],
  allowed: ReadonlySet<string>,
  byCode: readonly ProcessItem[] = [],
): string[] {
  const all = [...byCode.map((i) => ({ ...i, dimension: i.label })), ...list];
  if (all.length === 0) return [];
  return [
    `### ${title}`,
    '',
    ...all.map(
      (i, n) =>
        `${n + 1}. **${i.severity}** \`${inertText(i.file, 200).replace(/`/g, '')}${i.line ? `:${i.line}` : ''}\` (${i.dimension}): ${inertMarkdown(i.text, allowed)}`,
    ),
    '',
  ];
}

/** #161 item 9: each failed job's link and the end of its log, made inert (decisions on #161). */
function ciLogLines(logs: readonly FailedJobLog[]): string[] {
  return logs.flatMap((l) => [
    // Never the fork's workflow or job name under the operator's account (fourth security review of #184).
    `Failed check \`${runName({ name: l.workflow, workflow_id: l.workflowId })}\`: ${inertMarkdown(l.url, new Set(), 200)}`,
    ...(l.excerpt
      ? ['', '```text', publicLogTail(l.excerpt), '```', '']
      : [' (the log could not be read)', '']),
  ]);
}

function inertDetailsText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function reviewBody(r: ReviewBodyInput): string {
  const d = r.decision;
  const a = r.allowed;
  const modelLines = r.outcomes.flatMap((o) => {
    const line = reviewModelLine(o);
    return line === null ? [] : [line];
  });
  const fallbackRoles = r.outcomes
    .filter((o) => o.status === 'fallback')
    .map((o) => ROLE_LABEL[o.role]);
  const unavailableRoles = r.outcomes
    .filter((o) => o.status === 'unavailable')
    .map((o) => ROLE_LABEL[o.role]);
  const lines = [
    '> [!NOTE]',
    '> 🤖 **Automated LLM review (multi-model).** This review was written by language models and may be wrong. Please double-check every point; you do not have to agree with it. Inline suggestions are optional. It was started by a maintainer of this repository.',
    '',
    `**Verdict: ${d.verdict}**`,
    '',
    inertMarkdown(d.rationale, a, 1_000),
    '',
    '<details>',
    '<summary>Review details</summary>',
    '',
    ...(modelLines.length > 0 ? [`Models: ${modelLines.join(' · ')}`, ''] : []),
    ...(fallbackRoles.length > 0 ? [`Fallback used for: ${fallbackRoles.join(', ')}`, ''] : []),
    ...(unavailableRoles.length > 0
      ? [`No reviewer response for: ${unavailableRoles.join(', ')}`, '']
      : []),
    ...(r.deep ? [inertDetailsText(r.deep), ''] : []),
    `Review depth: **${r.changeClass}** (${inertText(r.classWhy, 120)}).`,
    '',
    '### Scope & process',
    '',
    inertDetailsText(r.facts),
    '',
    ...ciLogLines(r.ciLogs ?? []),
  ];
  const notRun = dimensionsNotRun(r.outcomes);
  const rows = [
    ...d.dimensions.filter((x) => !notRun.has(x.dimension)),
    ...[...notRun].map((dimension) => ({
      dimension,
      verdict: 'NOT RUN' as const,
      headline: 'reviewer unavailable',
    })),
  ];
  if (rows.length > 0) {
    lines.push(
      '### Dimension verdicts',
      '',
      '| Dimension | Verdict | Headline |',
      '| --- | --- | --- |',
    );
    for (const x of rows)
      lines.push(
        `| ${x.dimension} | ${x.verdict} | ${tableCell(inertMarkdown(x.headline, a, 240))} |`,
      );
    lines.push('');
  }
  lines.push('</details>', '');
  if (d.verdict === 'CLOSE' && d.closeReasons.length > 0) {
    lines.push(
      '### Reasons for closing',
      '',
      ...d.closeReasons.map((c) => `- ${inertMarkdown(c, a, 400)}`),
      '',
    );
  }
  const code = (s: ProcessItem['severity']) => (r.process ?? []).filter((i) => i.severity === s);
  lines.push(...items('Must-fix before merge', d.mustFix, a, code('MAJOR')));
  if (d.verdict !== 'CLOSE') {
    lines.push(
      ...items('Should-fix', d.shouldFix, a, code('MINOR')),
      ...items('Nits', d.nits, a, code('NIT')),
    );
  }
  if (d.earlierRequests.length > 0)
    lines.push(
      '### Earlier requests',
      '',
      ...d.earlierRequests.map((e) => {
        const role = r.requesters?.get(e.by.toLowerCase());
        const who =
          role === 'automated'
            ? 'earlier automated review'
            : // The login is a code span: a review must not notify maintainers by mention.
              `\`${inertText(e.by, 40).replace(/`/g, '')}\`${role === 'other' ? ' (not a maintainer)' : ''}`;
        const evidence = e.evidence ? `; ${inertMarkdown(e.evidence, a, 200)}` : '';
        return `- ${who}: ${inertMarkdown(e.request, a, 300)} (**${e.status}**${evidence})`;
      }),
      '',
    );
  if (d.outOfScope.length > 0)
    lines.push(
      '### Noticed in existing text (not caused by this PR)',
      '',
      ...d.outOfScope.map(
        (i) =>
          `- \`${inertText(i.file, 200).replace(/`/g, '')}${i.line ? `:${i.line}` : ''}\`: ${inertMarkdown(i.text, a)}`,
      ),
      '',
    );
  const checks = r.linkChecks ?? [];
  if (checks.length > 0)
    lines.push(
      '### Links checked',
      '',
      '| Link | Change | Status |',
      '| --- | --- | --- |',
      ...checks.map((c) => {
        const url = (u: string) => `\`${tableCell(inertText(u, 300).replace(/`/g, ''))}\``;
        const change =
          c.moved && c.previous
            ? `moved from ${url(c.previous)}`
            : c.moved
              ? 'moved'
              : c.replaced
                ? `new (replaces ${url(c.replaced)})`
                : 'new';
        return `| ${url(c.url)} | ${change} | ${tableCell(inertText(c.status, 40))} |`;
      }),
      '',
    );
  if (r.linkNotes.length > 0)
    lines.push(
      '### Links to verify manually',
      '',
      ...r.linkNotes.map((n) => `- ${inertMarkdown(n, NONE, 400)}`),
      '',
    );
  if (r.rejected.length > 0) {
    lines.push(
      '### Suggestions not placed inline',
      '',
      ...r.rejected.flatMap((x) => [
        `- \`${inertText(x.file, 200).replace(/`/g, '')}:${x.line}\`: ${x.why}`,
        ...(x.text.trim()
          ? [
              '',
              '  ````text',
              ...inertCode(x.text, x.keep)
                .split('\n')
                .map((l) => `  ${l}`),
              '  ````',
              '',
            ]
          : []),
      ]),
      '',
    );
  }
  lines.push('---', `<sub>[How this review works](${DOCS_URL}) · Custodes cheatsheet-review</sub>`);
  const body = lines.join('\n');
  const note = '\n\n…(truncated)';
  if (body.length <= BODY_LIMIT) return body;
  // Cut on a line boundary: every inertMarkdown code span is on one line, so none is split and no
  // unchecked URL is freed (eighth security review of #155).
  const head = body.slice(0, BODY_LIMIT - note.length);
  const cut = head.lastIndexOf('\n');
  return `${cut > 0 ? head.slice(0, cut) : ''}${note}`;
}
