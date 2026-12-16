/**
 * Every agent e-mail to the operator goes out here, with a "Stop agents" link to the gateway's kill
 * switch page at the end (#211). The page is behind Cloudflare Access and a GET only shows state:
 * halting is a POST form on the page, so the link itself never acts. The URL comes only from the
 * Worker's `KILL_SWITCH_URL` var (pinned to the gateway's domain by packages/core bindings.test),
 * never from model, GitHub or D1 text, and is checked on every use: a bad value sends the mail
 * without the footer and logs `email.stop_link_invalid` (security review of #225, I1: a broken
 * var must not silence the supervisor's stop alarm or any other operator e-mail).
 */
import type { AgentsEnv } from './env.js';

export const KILL_SWITCH_PATH = '/admin/kill-switch/page';

/** The kill switch page from config: https, the page's exact path, nothing else. Throws otherwise. */
export function killSwitchUrl(raw: string | undefined): string {
  let u: URL;
  try {
    u = new URL(raw ?? '');
  } catch {
    throw new Error('KILL_SWITCH_URL is not a URL');
  }
  if (
    u.protocol !== 'https:' ||
    u.pathname !== KILL_SWITCH_PATH ||
    u.port !== '' ||
    u.username !== '' ||
    u.password !== '' ||
    u.search !== '' ||
    u.hash !== ''
  )
    throw new Error(`KILL_SWITCH_URL must be https://<gateway>${KILL_SWITCH_PATH}`);
  return u.href;
}

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export interface OperatorMail {
  subject: string;
  text: string;
  html?: string;
}

/**
 * Appends the footer to the text and, when there is one, the HTML (before the renderer's own
 * `</body>`; renderers escape every untrusted `<`, so the last one is theirs).
 */
export function withStopLink(mail: OperatorMail, url: string): OperatorMail {
  const href = killSwitchUrl(url);
  const text = `${mail.text}\n\n--\nStop agents: ${href}\n`;
  if (mail.html === undefined) return { ...mail, text };
  const footer = `<p style="margin:16px 0 0;font-size:12px;color:#59636e;">Stop agents: <a href="${escapeHtml(href)}">${escapeHtml(href)}</a></p>`;
  const end = mail.html.lastIndexOf('</body>');
  const html =
    end === -1
      ? `${mail.html}${footer}`
      : `${mail.html.slice(0, end)}${footer}${mail.html.slice(end)}`;
  return { ...mail, text, html };
}

export type OperatorMailEnv = Pick<
  AgentsEnv,
  'EMAIL' | 'EMAIL_FROM' | 'OPERATOR_EMAIL' | 'KILL_SWITCH_URL'
>;

/**
 * One e-mail to the operator from `Custodes <sender>`, with the stop link (without it, and a log
 * line, when `KILL_SWITCH_URL` is bad). The caller guards first.
 */
export async function sendOperatorMail(
  env: OperatorMailEnv,
  sender: string,
  mail: OperatorMail,
): Promise<void> {
  let m = mail;
  try {
    m = withStopLink(mail, env.KILL_SWITCH_URL);
  } catch {
    console.error(JSON.stringify({ event: 'email.stop_link_invalid', sender }));
  }
  await env.EMAIL.send({
    from: { name: `Custodes ${sender}`, email: env.EMAIL_FROM },
    to: env.OPERATOR_EMAIL,
    subject: m.subject,
    text: m.text,
    ...(m.html !== undefined ? { html: m.html } : {}),
  });
}
