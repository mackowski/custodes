/**
 * #161 link audit fixes, checked on recorded OWASP pull requests (A/B rounds 4, 6 and 13): host
 * adapters (NVD, CVE, RFC plain text), JavaScript shells, outdated sources and the excerpt focus.
 */
import { describe, expect, it } from 'vitest';
import {
  adapterFor,
  focusExcerpt,
  looksLikeShell,
  outdatedNote,
  renderCve,
  renderNvd,
} from '../src/agents/cheatsheet-review/link-text.js';
import { fetchLink, fetchSource } from '../src/agents/cheatsheet-review/links.js';
import { fixtureFetch, fixtureToMarkdown, type PrFixture } from './helpers/pr-fixture.js';

const raw = import.meta.glob('./fixtures/cheatsheet-review/*-*.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});
const fixture = (name: string): PrFixture => {
  const text = raw[`./fixtures/cheatsheet-review/${name}.json`];
  if (typeof text !== 'string') throw new Error(`no fixture ${name}`);
  return JSON.parse(text) as PrFixture;
};
/** The added line of a fixture's patch that cites `url`, without its `+`. */
const citingLine = (f: PrFixture, url: string): string => {
  for (const file of f.files)
    for (const line of (file.patch ?? '').split('\n'))
      if (line.startsWith('+') && line.includes(url)) return line.slice(1);
  throw new Error(`no added line cites ${url}`);
};

describe('link-text.adapterFor (#161 items 7, 23)', () => {
  it('reads NVD and cve.org records through their JSON APIs', () => {
    expect(adapterFor('https://nvd.nist.gov/vuln/detail/CVE-2022-35583')?.url).toBe(
      'https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=CVE-2022-35583',
    );
    // NVD redirects to the lower-case path; both name the same record.
    expect(adapterFor('https://nvd.nist.gov/vuln/detail/cve-2022-35583')?.url).toContain(
      'cveId=CVE-2022-35583',
    );
    expect(adapterFor('https://www.cve.org/CVERecord?id=CVE-2023-38633')?.url).toBe(
      'https://cveawg.mitre.org/api/cve/CVE-2023-38633',
    );
  });

  it('has no adapter for http, a port or credentials: those links stay unfetched (thirteenth security review of #184)', () => {
    for (const url of [
      'http://nvd.nist.gov/vuln/detail/CVE-2022-35583',
      'https://nvd.nist.gov:8443/vuln/detail/CVE-2022-35583',
      'https://u@www.rfc-editor.org/rfc/rfc9520.html',
    ])
      expect(adapterFor(url)).toBeUndefined();
  });

  it('reads RFCs as plain text and keeps the cited section as a focus key', () => {
    expect(adapterFor('https://www.rfc-editor.org/rfc/rfc9520.html')).toMatchObject({
      url: 'https://www.rfc-editor.org/rfc/rfc9520.txt',
    });
    expect(adapterFor('https://www.rfc-editor.org/rfc/rfc9112#section-6.3')).toMatchObject({
      url: 'https://www.rfc-editor.org/rfc/rfc9112.txt',
      section: '6.3',
    });
    expect(adapterFor('https://datatracker.ietf.org/doc/html/rfc7129')?.url).toBe(
      'https://www.rfc-editor.org/rfc/rfc7129.txt',
    );
  });

  it('has no adapter for anything else, and never builds a URL from a malformed id', () => {
    for (const url of [
      'https://nvd.nist.gov/vuln/search',
      'https://nvd.nist.gov/vuln/detail/CVE-2022-35583/../../evil',
      'https://www.cve.org/CVERecord?id=CVE-1;rm',
      'https://www.rfc-editor.org/rfc/rfc9110.pdf',
      'https://example.com/rfc/rfc9110',
      'not a url',
    ])
      expect(adapterFor(url)).toBeUndefined();
  });

  it('renders the NVD and CVE records as text, and nothing from a body that does not parse', () => {
    const f = fixture('3038-7d8a810');
    const nvd = renderNvd(
      f.pages['https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=CVE-2022-35583']?.text ?? '',
    );
    expect(nvd).toMatch(/^CVE-2022-35583\n/);
    expect(nvd).toContain('wkhtmlTOpdf 0.12.6');
    expect(nvd).toContain('CWE-918');
    const cve = renderCve(f.pages['https://cveawg.mitre.org/api/cve/CVE-2022-35583']?.text ?? '');
    expect(cve).toContain('CVE-2022-35583');
    expect(renderNvd('<html>NVD - Home</html>')).toBeUndefined();
    expect(renderCve('{}')).toBeUndefined();
  });
});

describe('links.fetchLink with the adapters (OWASP PR 3038, round 4)', () => {
  it('reads each NVD link through the API: the record, not the generic shell', async () => {
    const f = fixture('3038-7d8a810');
    const fetched: string[] = [];
    const got = await fetchLink(
      'https://nvd.nist.gov/vuln/detail/CVE-2016-3714',
      fixtureFetch(f, fetched),
    );
    expect(fetched).toEqual([
      'https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=CVE-2016-3714',
    ]);
    if (got.kind !== 'page') throw new Error('expected a page');
    expect(got.title).toContain('CVE-2016-3714');
    expect(got.excerpt).toContain('ImageMagick');
    expect(got.excerpt).not.toContain('NVD - Home');
    expect(got.shell).toBeUndefined();
  });

  it('marks the NVD page itself a JavaScript shell when it is read without an adapter', async () => {
    const f = fixture('3038-7d8a810');
    const shell = f.pages['https://nvd.nist.gov/vuln/detail/CVE-2022-35583']?.text ?? '';
    const got = await fetchLink('https://app.example.com/vuln', () =>
      Promise.resolve(new Response(shell, { headers: { 'content-type': 'text/html' } })),
    );
    expect(got).toMatchObject({ kind: 'page', shell: true });
  });

  it('claims on a CVE are checked on the record too', async () => {
    const f = fixture('3038-7d8a810');
    const doc = await fetchSource(
      'https://nvd.nist.gov/vuln/detail/CVE-2023-38633',
      fixtureFetch(f),
      fixtureToMarkdown(f),
    );
    expect(doc).toMatchObject({ kind: 'text', format: 'text' });
    if (doc.kind === 'text') expect(doc.text).toContain('librsvg');
  });
});

describe('link-text.looksLikeShell', () => {
  it('needs both scripts and no text of its own, or a page that asks for JavaScript', () => {
    expect(looksLikeShell('<script src=a.js></script>', 'App', 'App')).toBe(true);
    expect(looksLikeShell('<p>short</p>', 'Doc', 'Doc short')).toBe(false);
    expect(looksLikeShell('<p>x</p>', 'X', 'Please enable JavaScript to use this site.')).toBe(
      true,
    );
    expect(looksLikeShell('<script></script>', 'Doc', `Doc ${'real text '.repeat(10)}`)).toBe(
      false,
    );
  });
});

describe('link-text.outdatedNote (OWASP PR 2941, round 6)', () => {
  it('sees the MASTG "Deprecated Test" banner, which sits after the site menus', async () => {
    const f = fixture('2941-287cc01');
    const url = 'https://mas.owasp.org/MASTG/tests/android/MASVS-STORAGE/MASTG-TEST-0011';
    const got = await fetchLink(url, fixtureFetch(f));
    expect(got).toMatchObject({ kind: 'page', outdated: 'the page marks itself deprecated' });
  });

  it('knows the NIST 800-63 FAQ reflects 800-63-3, which the page itself does not say', () => {
    expect(outdatedNote('https://pages.nist.gov/800-63-FAQ/#q-b05', '')).toContain('800-63-4');
    expect(outdatedNote('https://pages.nist.gov/800-63-4/sp800-63b.html', '')).toBeUndefined();
  });

  it('reads "superseded by" only at the top or after the heading, never in prose further down', () => {
    expect(
      outdatedNote('https://x.example/', 'SP 800-xx. This publication has been withdrawn.'),
    ).toBe('the page says it is superseded or withdrawn');
    const prose = `${'Intro. '.repeat(400)} TLS 1.0 was superseded by TLS 1.2 long ago.`;
    expect(outdatedNote('https://x.example/', prose)).toBeUndefined();
    expect(outdatedNote('https://x.example/', 'Plain page.')).toBeUndefined();
  });

  it('marks an obsoleted RFC from its header', () => {
    expect(
      outdatedNote(
        'https://www.rfc-editor.org/rfc/rfc2616.txt',
        'Network Working Group\nRequest for Comments: 2616\nObsoleted by: 7230, 7231',
      ),
    ).toContain('obsoleted');
  });
});

describe('link-text.focusExcerpt (#161 items 8, 23)', () => {
  it('3038: both wkhtmltopdf flags stay in the share, and the cited flags lead a focused cut', () => {
    // Recorded fact: at the 14-link share (~11 400 characters) the flags (characters 8 259 and
    // 9 152) were already in the excerpt in round 4, so the false UNSUPPORTED was the model's
    // judgement, not truncation; the prompt rule and the links eval cover that. The focus must
    // still keep them when the share is much smaller.
    const f = fixture('3038-7d8a810');
    const url = 'https://wkhtmltopdf.org/usage/wkhtmltopdf.txt';
    const doc = f.pages[url]?.text ?? '';
    for (const share of [Math.floor(160_000 / 14), 4_000]) {
      const out = focusExcerpt(doc, citingLine(f, url), share);
      expect(out.length).toBeLessThanOrEqual(share);
      expect(out).toContain('--disable-local-file-access');
      expect(out).toContain('--disable-javascript');
    }
  });

  it('3056: RFC 9520 §2.1 SERVFAIL reaches the auditor through the plain-text RFC', () => {
    const f = fixture('3056-41b6323');
    const doc = f.pages['https://www.rfc-editor.org/rfc/rfc9520.txt']?.text ?? '';
    const out = focusExcerpt(doc, citingLine(f, 'rfc9520'), 8_000);
    expect(out).toMatch(/2\.1\.\s+SERVFAIL Responses/);
    expect(out).toContain('Request for Comments: 9520');
  });

  it('stays inside its budget when keys match near the start of the text (lean review of #184)', () => {
    // Early hits (before character 300) gave windows with end < start: each was "chosen" and
    // added a "[…]" marker beyond the budget once later windows had filled it.
    const early = Array.from({ length: 20 }, () => '`zzkey` ').join('');
    const later = Array.from(
      { length: 8 },
      () => `${'filler text\n'.repeat(400)}\`zzkey\` here\n`,
    ).join('');
    const doc = early + later;
    const budget = 1_500 + 2 * 2_405;
    const out = focusExcerpt(doc, 'Set `zzkey` first.', budget);
    expect(out.length).toBeLessThanOrEqual(budget);
  });

  it('prefers the section the URL names over its table-of-contents entry', () => {
    const toc = '1. Intro ........ 2\n6.3. Message Body Length ........ 30\n';
    const body = `${'filler line\n'.repeat(3000)}6.3.  Message Body Length\n\n   The length is determined by the first rule that applies.\n${'more\n'.repeat(3000)}`;
    const out = focusExcerpt(`${toc}${body}`, 'See the RFC.', 4_000, '6.3');
    expect(out).toContain('The length is determined by the first rule that applies.');
  });

  it('returns a short text whole and a text with no match as its start', () => {
    expect(focusExcerpt('short', 'anything', 100)).toBe('short');
    const long = 'x'.repeat(10_000);
    expect(focusExcerpt(long, 'nothing matches here', 1_000)).toBe(long.slice(0, 1_000));
  });
});
