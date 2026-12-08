/**
 * The recorded OWASP pull requests (#161) hold the facts the regression tests rely on. If a
 * re-recording loses one, this fails first, before a test of the agent passes for the wrong reason.
 */
import { describe, expect, it } from 'vitest';
import { fixtureFetch, fixtureToMarkdown, type PrFixture } from './helpers/pr-fixture.js';

const raw = import.meta.glob('./fixtures/cheatsheet-review/*-*.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});
const all: Record<string, PrFixture> = Object.fromEntries(
  Object.entries(raw).map(([path, text]) => [path, JSON.parse(text as string) as PrFixture]),
);
const byName = (name: string): PrFixture => {
  const f = all[`./fixtures/cheatsheet-review/${name}.json`];
  if (!f) throw new Error(`no fixture ${name}`);
  return f;
};

describe('recorded OWASP pull requests (#161)', () => {
  it('records every manifest entry at the head its file name says', () => {
    expect(Object.keys(all).length).toBe(14);
    for (const [path, f] of Object.entries(all)) {
      expect(path).toContain(`${f.number}-${f.sha.slice(0, 7)}`);
      expect(f.pull.head.sha).toBe(f.sha);
      expect(Object.keys(f.atRef).length).toBeGreaterThan(0);
      expect(f.cheatsheets.length).toBeGreaterThan(100);
    }
  });

  it('3038 round 4: a failed Index Drift Check with its log, and NVD pages that are JS shells', () => {
    const f = byName('3038-7d8a810');
    const drift = f.runs.filter((r) => r.name === 'Index Drift Check');
    expect(drift.map((r) => r.conclusion)).toContain('failure');
    expect(f.failedLogs[0]?.step).toBe('Check for drift');
    const nvd = f.pages['https://nvd.nist.gov/vuln/detail/CVE-2022-35583'];
    expect(nvd?.text.length).toBeLessThan(4000);
    expect(nvd?.text).toContain('NVD - Home');
    expect(
      f.pages['https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=CVE-2022-35583']?.text,
    ).toContain('wkhtmlTOpdf 0.12.6');
    const txt = f.pages['https://wkhtmltopdf.org/usage/wkhtmltopdf.txt']?.text ?? '';
    expect(txt).toContain('--disable-local-file-access');
    expect(txt).toContain('--disable-javascript');
  });

  it('3056: a failed Index Drift Check and RFC 9520 with its SERVFAIL section', () => {
    const f = byName('3056-41b6323');
    expect(f.failedLogs.map((l) => l.workflow)).toContain('Index Drift Check');
    expect(f.pages['https://www.rfc-editor.org/rfc/rfc9520.txt']?.text).toMatch(
      /2\.1\.\s+SERVFAIL Responses/,
    );
  });

  it('3009: the NIST SP 800-190 PDF converts to text that holds both cited sections', async () => {
    const f = byName('3009-f407ba2');
    const url = 'https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-190.pdf';
    const res = await fixtureFetch(f)(url);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    const md = await fixtureToMarkdown(f)('source.pdf', await res.blob());
    expect(md.data?.match(/Stale images in registries/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it('round 12 and round 7 hold the other reviewers the review left out', () => {
    const states = (f: PrFixture) =>
      (f.reviews as { user: { login: string } | null; state: string }[]).map(
        (r) => `${r.user?.login}:${r.state}`,
      );
    expect(states(byName('3038-8dd7cc2'))).toEqual(
      expect.arrayContaining(['mackowski:CHANGES_REQUESTED', 'upublish-simple:APPROVED']),
    );
    expect(states(byName('2976-817c013'))).toContain('randomstuff:CHANGES_REQUESTED');
  });
});
