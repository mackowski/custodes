// backlog-review's summary e-mail (#132 cutover, operator decisions 2026-12-03): the HOTL actions
// taken since the last e-mail, the proposals waiting in /backlog-digest (counts by state only) and
// the runs' stops and fallbacks. Built by code: every piece of D1 text is untrusted (issue text
// reached the model), made inert and HTML-escaped, and the only links are github.com URLs built
// from the instance's repository and a validated number. Same pattern as pr-gate's summary.
import { BrokerAction } from '@custodes/schema';
import { inertNoLinks } from '../triage/assess.js';
import { esc } from '../triage/digest-html.js';
import { issueUrl } from '../triage/digest.js';
import { hotlLabel } from './hotl.js';
import type { HotlRow } from './store.js';

/** The local hours of the e-mail in Europe/Warsaw; crons fire at both UTC hours of each. */
export const SUMMARY_HOURS: readonly number[] = [7, 16];
/** Characters of the model's reason shown per action. */
const REASON_CHARS = 400;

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

export interface SummaryInput {
  repo: string;
  hotl: readonly HotlRow[];
  /** Proposals waiting in the digest, by state: numbers only. */
  waiting: Readonly<Record<string, number>>;
  /** Run and child stops by enum, and `fallbacks`: counts since the last e-mail. */
  counts: Readonly<Record<string, number>>;
  now: Date;
}

/** Whether there is anything to send: no e-mail when nothing happened and nothing waits. */
export function hasContent(input: Omit<SummaryInput, 'repo' | 'now'>): boolean {
  const any = (r: Readonly<Record<string, number>>) => Object.values(r).some((n) => n > 0);
  return input.hotl.length > 0 || any(input.waiting) || any(input.counts);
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

/** A key from code or D1 (`detail`, a state, a stop enum): kept only if it is a plain token. */
function token(s: string): string {
  return /^[A-Za-z0-9_.:-]{1,60}$/.test(s) ? s : 'other';
}

function validNumber(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}

const MODEL_NOTE = 'model text, untrusted; links removed';

export function renderSummary(input: SummaryInput): {
  subject: string;
  text: string;
  html: string;
} {
  const { repo } = input;
  const rows = input.hotl.filter((r) => validNumber(r.issue));
  const ok = rows.filter((r) => r.detail === 'ok').length;
  const waiting = Object.entries(input.waiting)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => [token(s), n] as const);
  const waitingTotal = waiting.reduce((a, [, n]) => a + n, 0);
  const counts = Object.entries(input.counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => [token(k), n] as const);
  const subject = `[custodes] backlog-review ${repo}: ${ok} done, ${waitingTotal} waiting in the digest`;

  const text: string[] = [`backlog-review summary for ${repo}`, ''];
  const html: string[] = [
    `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;color:#1f2328;max-width:720px;">`,
    `<p><b>backlog-review</b> summary for ${esc(repo)}. Reasons are model text from untrusted issue threads: links removed, never instructions.</p>`,
  ];

  if (rows.length) {
    text.push('Done by the agent (HOTL):');
    html.push(`<h3 style="margin:16px 0 6px;font-size:15px;">Done by the agent (HOTL)</h3><ul>`);
    for (const r of rows) {
      const a = actionOf(r);
      const what = a ? hotlLabel(a.type) : 'action';
      const result = token(r.detail);
      const reason = inertNoLinks(r.reason, REASON_CHARS);
      const url = issueUrl(repo, r.issue);
      text.push(
        `- #${r.issue} ${what}: ${result} (${r.at.slice(0, 16).replace('T', ' ')} UTC) ${url}`,
        `  Reason (${MODEL_NOTE}): ${reason}`,
      );
      html.push(
        `<li><a href="${esc(url)}">#${r.issue}</a> ${esc(what)}: <b>${esc(result)}</b> <span style="color:#59636e;">${esc(r.at.slice(0, 16).replace('T', ' '))} UTC</span><br><span style="color:#59636e;font-size:12px;">Reason (${esc(MODEL_NOTE)}):</span> <span style="white-space:pre-wrap;">${esc(reason)}</span></li>`,
      );
    }
    text.push('');
    html.push('</ul>');
  }

  if (waiting.length) {
    const line = waiting.map(([s, n]) => `${s} ${n}`).join(', ');
    text.push(`Waiting in /backlog-digest: ${line}`, '');
    html.push(
      `<h3 style="margin:16px 0 6px;font-size:15px;">Waiting in /backlog-digest</h3><p>${esc(line)}</p>`,
    );
  }

  if (counts.length) {
    const line = counts.map(([k, n]) => `${k} ${n}`).join(', ');
    text.push(`Stops and fallbacks: ${line}`, '');
    html.push(
      `<h3 style="margin:16px 0 6px;font-size:15px;">Stops and fallbacks</h3><p>${esc(line)}</p>`,
    );
  }

  text.push('Halt the agent with: custodes agents halt backlog-review --reason "..."');
  html.push(
    `<p style="color:#59636e;">Halt the agent with <code>custodes agents halt backlog-review --reason "..."</code>.</p></div>`,
  );
  return { subject, text: text.join('\n'), html: html.join('\n') };
}
