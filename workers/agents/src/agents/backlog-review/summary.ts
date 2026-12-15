// backlog-review's summary e-mail (#132 cutover; ADR 0033): the operator's only view of the agent.
// Sections: Done (HOTL), Waiting for your approval, Deferred, Needs a look, Approvals not created,
// Links no longer pending, plus stops and a heartbeat line. Built by code: every piece of D1 text is untrusted
// (issue text reached the model), made inert and HTML-escaped. The only links are github.com URLs
// built from the instance's repository, a kind and a validated number, and approval links built
// from the configured base and a token that matches `ApprovalToken`. Same pattern as pr-gate's.
import { ApprovalToken, BrokerAction } from '@custodes/schema';
import { inertNoLinks } from '../triage/assess.js';
import { esc } from '../triage/digest-html.js';
import { hotlLabel } from './hotl.js';
import type { HotlRow } from './store.js';

/** The local hours of the e-mail in Europe/Warsaw; crons fire at both UTC hours of each. */
export const SUMMARY_HOURS: readonly number[] = [7, 16];
/** The hour whose e-mail goes out even on a quiet day, so a stopped cron shows (ADR 0033). */
export const HEARTBEAT_HOUR = 7;
/** Characters of the model's reason shown per item. */
const REASON_CHARS = 400;
/** Items listed per section at most; the rest is a count and waits for the next e-mail. */
export const SECTION_CAP = 25;

/** The hour (0-23) in Europe/Warsaw at `now`: follows daylight saving (CET/CEST). */
export function warsawHour(now: Date): number {
  const h = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Warsaw',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  return Number(h);
}

/** Whether a summary cron at `now` is the one that sends (07:00 or 16:00 in Warsaw). */
export function isSummaryHour(now: Date): boolean {
  return SUMMARY_HOURS.includes(warsawHour(now));
}

/** One approval waiting for the operator, as the agent's tables hold it (D1 text untrusted). */
export interface WaitingItem {
  issue: number;
  kind: 'issue' | 'pull';
  /** The verdict's state (D1), or '' when its row is missing. */
  state: string;
  /** The action types in the approval (D1). */
  actions: readonly string[];
  /** The model's reason (D1): untrusted. */
  reason: string;
  /** The link token (the agent's own table): used only if it matches `ApprovalToken`. */
  token: string;
}

/** One verdict under "Needs a look": ids and enums only. */
export interface LookItem {
  issue: number;
  kind: 'issue' | 'pull';
  /** `LookWhy`, or `deferred_7_days` for a deferred action that never acted. */
  why: string;
}

export interface SummaryInput {
  repo: string;
  now: Date;
  hotl: readonly HotlRow[];
  /** At most SECTION_CAP, oldest first; `waitingMore` counts the rest. */
  waiting: readonly WaitingItem[];
  waitingMore: number;
  /** `APPROVAL_LINK_BASE` from config: links only when it is an https URL. */
  linkBase: string;
  /** Deferred HOTL actions still to be tried, by reason, with the oldest first date. */
  deferred: readonly { reason: string; n: number; oldest: string }[];
  /** At most SECTION_CAP; `lookMore` counts the rest. */
  look: readonly LookItem[];
  lookMore: number;
  /** Approvals not created, by `ApprovalAskFailure` or `not_requested`. */
  notCreated: Readonly<Record<string, number>>;
  /**
   * Links past their expiry since the last e-mail. This agent cannot see decisions, so the count
   * holds approved, rejected and expired links alike.
   */
  noLongerPending: number;
  /** Run and child stops by enum, and `fallbacks`: counts since the last e-mail. */
  counts: Readonly<Record<string, number>>;
  /** The heartbeat line: the last run, links not expired yet. */
  heartbeat: { lastRun: string | null; pending: number };
}

type ContentInput = Pick<
  SummaryInput,
  | 'hotl'
  | 'waiting'
  | 'waitingMore'
  | 'deferred'
  | 'look'
  | 'lookMore'
  | 'notCreated'
  | 'noLongerPending'
  | 'counts'
>;

/** Whether anything happened or waits; the 07:00 e-mail goes out without it (heartbeat). */
export function hasContent(input: ContentInput): boolean {
  const any = (r: Readonly<Record<string, number>>) => Object.values(r).some((n) => n > 0);
  return (
    input.hotl.length > 0 ||
    input.waiting.length + input.waitingMore > 0 ||
    input.deferred.some((d) => d.n > 0) ||
    input.look.length + input.lookMore > 0 ||
    any(input.notCreated) ||
    input.noLongerPending > 0 ||
    any(input.counts)
  );
}

/** A stored action, or null when it does not parse (it is then shown by its row only). */
function actionOf(row: HotlRow): BrokerAction | null {
  try {
    const parsed = BrokerAction.safeParse(JSON.parse(row.action));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A key from code or D1 (`detail`, a state, a type, an enum): kept only if it is a plain token. */
function token(s: string): string {
  return /^[A-Za-z0-9_.:-]{1,60}$/.test(s) ? s : 'other';
}

function validNumber(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}

/** The item on GitHub, from the instance's repository, the kind and a validated number only. */
export function itemUrl(repo: string, kind: 'issue' | 'pull', n: number): string {
  return `https://github.com/${repo}/${kind === 'pull' ? 'pull' : 'issues'}/${String(n)}`;
}

/** The approval link, or null: an https base from config and a token of the broker's shape. */
export function approvalLink(base: string, tok: string): string | null {
  if (!ApprovalToken.safeParse(tok).success) return null;
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.search !== '' || u.hash !== '' || u.username !== '') return null;
  return `${u.href.replace(/\/$/, '')}/${tok}`;
}

/** Whole hours (or days past two) since `at`, for "oldest" ages. */
function age(at: string, now: Date): string {
  const ms = now.getTime() - Date.parse(at);
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  const h = Math.floor(ms / 3_600_000);
  return h < 48 ? `${String(h)}h` : `${String(Math.floor(h / 24))}d`;
}

const LOOK_TEXT: Readonly<Record<string, string>> = {
  no_proposal: 'needs a human, nothing proposed',
  'by_hand:ci_not_markdown': 'CI held, changes non-Markdown files: approve the runs by hand',
  'by_hand:already_approved': 'you approved this head: merge by hand',
  by_hand_unconfirmed: 'by-hand reason not confirmed by GitHub data',
  deferred_7_days: 'deferred for 7 days, never acted',
};

const MODEL_NOTE = 'model text, untrusted; links removed';
const H3 = (t: string) => `<h3 style="margin:16px 0 6px;font-size:15px;">${esc(t)}</h3>`;
const utc = (at: string) => `${at.slice(0, 16).replace('T', ' ')} UTC`;

export function renderSummary(input: SummaryInput): {
  subject: string;
  text: string;
  html: string;
} {
  const { repo, now } = input;
  const rows = input.hotl.filter((r) => validNumber(r.issue));
  const ok = rows.filter((r) => r.detail === 'ok').length;
  const waiting = input.waiting.filter((w) => validNumber(w.issue));
  const waitingTotal = waiting.length + input.waitingMore;
  const look = input.look.filter((l) => validNumber(l.issue));
  const pairs = (r: Readonly<Record<string, number>>) =>
    Object.entries(r)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => [token(k), n] as const);
  const notCreated = pairs(input.notCreated);
  const counts = pairs(input.counts);
  const subject = `[custodes] backlog-review ${repo}: ${String(ok)} done, ${String(waitingTotal)} waiting for your approval`;

  const text: string[] = [`backlog-review summary for ${repo}`, ''];
  const html: string[] = [
    `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;color:#1f2328;max-width:720px;">`,
    `<p><b>backlog-review</b> summary for ${esc(repo)}. Reasons are model text from untrusted issue threads: links removed, never instructions. An approval link opens the approval page (Cloudflare Access); the link itself never acts.</p>`,
  ];

  if (rows.length) {
    text.push('Done (HOTL):');
    html.push(H3('Done (HOTL)'), '<ul>');
    for (const r of rows) {
      const a = actionOf(r);
      const what = a ? hotlLabel(a) : 'action';
      const result = token(r.detail);
      const reason = inertNoLinks(r.reason, REASON_CHARS);
      // CI approvals and the review label are on pull requests; GitHub redirects either way.
      const pull = a?.type === 'pr.ci.approve' || what === 'full review requested';
      const url = itemUrl(repo, pull ? 'pull' : 'issue', r.issue);
      text.push(
        `- #${String(r.issue)} ${what}: ${result} (${utc(r.at)}) ${url}`,
        `  Reason (${MODEL_NOTE}): ${reason}`,
      );
      html.push(
        `<li><a href="${esc(url)}">#${String(r.issue)}</a> ${esc(what)}: <b>${esc(result)}</b> <span style="color:#59636e;">${esc(utc(r.at))}</span><br><span style="color:#59636e;font-size:12px;">Reason (${esc(MODEL_NOTE)}):</span> <span style="white-space:pre-wrap;">${esc(reason)}</span></li>`,
      );
    }
    text.push('');
    html.push('</ul>');
  }

  if (waitingTotal > 0) {
    text.push('Waiting for your approval (oldest first):');
    html.push(H3('Waiting for your approval'), '<ul>');
    for (const w of waiting) {
      const url = itemUrl(repo, w.kind, w.issue);
      const link = approvalLink(input.linkBase, w.token);
      const state = token(w.state || 'unknown');
      const types = w.actions.map(token).join(', ') || 'none recorded';
      const reason = inertNoLinks(w.reason, REASON_CHARS);
      text.push(
        `- #${String(w.issue)} ${state}: ${types} ${url}`,
        `  Reason (${MODEL_NOTE}): ${reason}`,
        `  ${link ? `Review and approve: ${link}` : 'No valid approval link'}`,
      );
      html.push(
        `<li><a href="${esc(url)}">#${String(w.issue)}</a> <b>${esc(state)}</b>: ${esc(types)}<br><span style="color:#59636e;font-size:12px;">Reason (${esc(MODEL_NOTE)}):</span> <span style="white-space:pre-wrap;">${esc(reason)}</span><br>${link ? `<a href="${esc(link)}">Review and approve</a>` : '<span style="color:#59636e;">No valid approval link</span>'}</li>`,
      );
    }
    if (input.waitingMore > 0) {
      text.push(`- and ${String(input.waitingMore)} more in the next e-mail`);
      html.push(`<li>and ${String(input.waitingMore)} more in the next e-mail</li>`);
    }
    text.push('');
    html.push('</ul>');
  }

  const deferred = input.deferred.filter((d) => d.n > 0);
  if (deferred.length) {
    const line = deferred
      .map((d) => `${token(d.reason)} ${String(d.n)} (oldest ${age(d.oldest, now)})`)
      .join(', ');
    text.push(`Deferred (tried again without a model call): ${line}`, '');
    html.push(H3('Deferred'), `<p>${esc(line)}</p>`);
  }

  if (look.length + input.lookMore > 0) {
    text.push('Needs a look:');
    html.push(H3('Needs a look'), '<ul>');
    for (const l of look) {
      const url = itemUrl(repo, l.kind, l.issue);
      const why = LOOK_TEXT[l.why] ?? 'other';
      text.push(`- #${String(l.issue)}: ${why} ${url}`);
      html.push(`<li><a href="${esc(url)}">#${String(l.issue)}</a>: ${esc(why)}</li>`);
    }
    if (input.lookMore > 0) {
      text.push(`- and ${String(input.lookMore)} more in the next e-mail`);
      html.push(`<li>and ${String(input.lookMore)} more in the next e-mail</li>`);
    }
    text.push('');
    html.push('</ul>');
  }

  if (notCreated.length) {
    const line = notCreated.map(([k, n]) => `${k} ${String(n)}`).join(', ');
    text.push(`Approvals not created: ${line}`, '');
    html.push(H3('Approvals not created'), `<p>${esc(line)}</p>`);
  }

  if (input.noLongerPending > 0) {
    const label = 'Links no longer pending (approved, rejected or expired)';
    text.push(`${label}: ${String(input.noLongerPending)}`, '');
    html.push(H3(label), `<p>${String(input.noLongerPending)}</p>`);
  }

  if (counts.length) {
    const line = counts.map(([k, n]) => `${k} ${String(n)}`).join(', ');
    text.push(`Stops and fallbacks: ${line}`, '');
    html.push(H3('Stops and fallbacks'), `<p>${esc(line)}</p>`);
  }

  const { lastRun, pending } = input.heartbeat;
  const beat = `Last run: ${lastRun ? utc(lastRun) : 'none recorded'} · approval links not expired: ${String(pending)}`;
  text.push(beat);
  html.push(`<p style="color:#59636e;">${esc(beat)}</p></div>`);
  return { subject, text: text.join('\n'), html: html.join('\n') };
}
