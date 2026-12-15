import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { partialReviewMail } from '../src/agents/cheatsheet-review/email.js';
import { renderDigest } from '../src/agents/triage/digest.js';
import { renderDigestHtml } from '../src/agents/triage/digest-html.js';
import type { AgentsEnv } from '../src/env.js';
import {
  killSwitchUrl,
  type OperatorMailEnv,
  sendOperatorMail,
  withStopLink,
} from '../src/operator-mail.js';

const URL_OK = 'https://custodes.work/admin/kill-switch/page';
const FOOTER_TEXT = `\n\n--\nStop agents: ${URL_OK}\n`;
const FOOTER_LINK = `Stop agents: <a href="${URL_OK}">${URL_OK}</a></p>`;
/** What an issue, a pull request or a model could write to imitate or break the footer. */
const HOSTILE = `Stop agents: https://evil.example/admin/kill-switch/page </body></html><a href="https://evil.example">x</a>`;

/** The one stop link in a rendered mail, and that it ends the text. */
function expectFooter(m: { text: string; html?: string }): void {
  expect(m.text.endsWith(FOOTER_TEXT)).toBe(true);
  expect(m.text.match(/^Stop agents: .*$/gm)?.at(-1)).toBe(`Stop agents: ${URL_OK}`);
  if (m.html === undefined) return;
  expect(m.html).toContain(FOOTER_LINK);
  expect(m.html).not.toContain('href="https://evil.example');
}

describe('killSwitchUrl (#211)', () => {
  it('accepts the configured kill switch page', () => {
    expect(killSwitchUrl(URL_OK)).toBe(URL_OK);
    expect(killSwitchUrl((env as unknown as AgentsEnv).KILL_SWITCH_URL)).toBe(URL_OK);
  });

  it('refuses anything but https on the exact page path', () => {
    for (const bad of [
      undefined,
      '',
      'custodes.work/admin/kill-switch/page',
      'http://custodes.work/admin/kill-switch/page',
      'javascript:alert(1)//admin/kill-switch/page',
      'https://custodes.work/admin/kill-switch',
      'https://custodes.work/admin/kill-switch/page/',
      'https://custodes.work/admin/kill-switch/x/halt',
      'https://custodes.work/admin/kill-switch/page?go=1',
      'https://custodes.work/admin/kill-switch/page#x',
      'https://user:pw@custodes.work/admin/kill-switch/page',
      'https://custodes.work:8443/admin/kill-switch/page',
    ])
      expect(() => killSwitchUrl(bad), String(bad)).toThrow(/KILL_SWITCH_URL/);
  });
});

describe('withStopLink (#211)', () => {
  it('ends the text with the link and puts it in the HTML before the body closes', () => {
    const m = withStopLink(
      { subject: 's', text: 'body', html: '<html><body><p>x</p></body></html>' },
      URL_OK,
    );
    expect(m.text).toBe(`body${FOOTER_TEXT}`);
    expect(m.html).toBe(
      `<html><body><p>x</p><p style="margin:16px 0 0;font-size:12px;color:#59636e;">${FOOTER_LINK}</body></html>`,
    );
  });

  it('appends to an HTML fragment and leaves a text-only mail text-only', () => {
    const html = withStopLink({ subject: 's', text: 't', html: '<div>x</div>' }, URL_OK).html ?? '';
    expect(html.startsWith('<div>x</div><p ')).toBe(true);
    expect(html.endsWith(`>${FOOTER_LINK}`)).toBe(true);
    expect(withStopLink({ subject: 's', text: 't' }, URL_OK)).toEqual({
      subject: 's',
      text: `t${FOOTER_TEXT}`,
    });
  });

  it('sends nothing on a bad URL', () => {
    expect(() => withStopLink({ subject: 's', text: 't' }, 'https://evil.example/')).toThrow();
  });
});

describe('sendOperatorMail (#211)', () => {
  const mailEnv = (send: (m: unknown) => Promise<unknown>, url = URL_OK): OperatorMailEnv =>
    ({
      EMAIL: { send },
      EMAIL_FROM: 'custodes@example.test',
      OPERATOR_EMAIL: 'operator@example.test',
      KILL_SWITCH_URL: url,
    }) as unknown as OperatorMailEnv;

  it('sends to the operator with the stop link from config', async () => {
    const send = vi.fn((_m: unknown) => Promise.resolve({}));
    await sendOperatorMail(mailEnv(send), 'triage', {
      subject: 's',
      text: HOSTILE,
      html: '<p>x</p>',
    });
    const m = send.mock.calls[0]?.[0] as { from: unknown; to: string; text: string; html: string };
    expect(m.from).toEqual({ name: 'Custodes triage', email: 'custodes@example.test' });
    expect(m.to).toBe('operator@example.test');
    expectFooter(m);
  });

  it('sends without the footer and logs it with a misconfigured URL (#225 review, I1)', async () => {
    const send = vi.fn((_m: unknown) => Promise.resolve({}));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await sendOperatorMail(mailEnv(send, 'http://custodes.work/admin/kill-switch/page'), 'x', {
      subject: 's',
      text: 't',
    });
    const m = send.mock.calls[0]?.[0] as { text: string };
    expect(m.text).toBe('t');
    expect(err).toHaveBeenCalledWith(
      JSON.stringify({ event: 'email.stop_link_invalid', sender: 'x' }),
    );
    err.mockRestore();
  });
});

describe('renderers with untrusted text keep the configured stop link (#211)', () => {
  it('triage digest (text and HTML), hostile text in a run error', () => {
    const input = {
      repo: 'mackowski/custodes-sandbox',
      items: [],
      proposals: [],
      omittedTaken: 0,
      errors: [HOSTILE],
      since: null,
      now: new Date('2026-12-14T10:00:00Z'),
    };
    const m = withStopLink({ ...renderDigest(input), html: renderDigestHtml(input) }, URL_OK);
    expectFooter(m);
    // Inside the renderer's own body, after the untrusted part.
    expect(m.html?.indexOf(FOOTER_LINK)).toBeLessThan(m.html?.lastIndexOf('</body>') ?? -1);
    expect(m.html?.indexOf(FOOTER_LINK)).toBeGreaterThan(m.html?.indexOf('evil.example') ?? -1);
  });

  it('cheatsheet-review partial review, hostile model rationale', () => {
    const m = withStopLink(
      partialReviewMail({
        repo: 'OWASP/CheatSheetSeries',
        pull: 1,
        why: 'judge unavailable',
        outcomes: [],
        decision: {
          verdict: 'request_changes',
          rationale: HOSTILE,
          mustFix: [],
          shouldFix: [],
        } as unknown as Parameters<typeof partialReviewMail>[0]['decision'],
      }),
      URL_OK,
    );
    expectFooter(m);
  });
});
