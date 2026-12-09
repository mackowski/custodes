/**
 * ADR 0020 / #155: what the security reviewer may fetch and the only-adds merge (sources.ts); the
 * fetching itself is the deep pass's tool since ADR 0027 (cheatsheet-review-deep.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { mergePasses, requestable } from '../src/agents/cheatsheet-review/sources.js';
import type { Finding, ReviewerReport } from '../src/agents/cheatsheet-review/types.js';

const RFC = 'https://www.rfc-editor.org/rfc/rfc9110.html';

describe('sources.requestable', () => {
  it('refuses http, IP literals, localhost, custodes.work, userinfo and any explicit port', () => {
    for (const url of [
      'http://www.rfc-editor.org/rfc/rfc9110',
      'https://127.0.0.1/x',
      'https://10.0.0.5/x',
      'https://[::1]/x',
      'https://localhost/x',
      'https://custodes.work/x',
      'https://admin.custodes.work/x',
      'https://user:pw@www.rfc-editor.org/x',
      'https://user@www.rfc-editor.org/x',
      'https://www.rfc-editor.org:8443/x',
      'not a url',
      '',
    ])
      expect(requestable(url), url).toBe(false);
  });

  it('allows :443, the default port the URL parser normalises away (the same endpoint)', () => {
    expect(requestable('https://www.rfc-editor.org:443/x')).toBe(true);
  });

  it('refuses the GitHub API and Workers hosts (api/uploads.github.com, workers.dev, *.workers.dev)', () => {
    for (const url of [
      'https://api.github.com/x',
      'https://uploads.github.com/x',
      'https://API.GITHUB.COM/x',
      'https://api.github.com./x',
      'https://foo.workers.dev/x',
      'https://workers.dev/x',
      'https://a.b.workers.dev/x',
    ])
      expect(requestable(url), url).toBe(false);
    expect(requestable('https://docs.github.com/x')).toBe(true);
    expect(requestable('https://notworkers.dev/x')).toBe(true);
  });

  it('accepts a normal https URL, with a fragment and with a query string', () => {
    expect(requestable(RFC)).toBe(true);
    expect(requestable(`${RFC}#section-9.2.1`)).toBe(true);
    expect(requestable('https://datatracker.ietf.org/doc/html/rfc9110?x=1#a')).toBe(true);
  });
});

describe('sources.mergePasses', () => {
  const READ = new Set(['https://example.com/s']);
  const merge = (a: ReviewerReport, b?: ReviewerReport) => mergePasses(a, b, READ);
  const f = (problem: string, severity: Finding['severity'] = 'MINOR'): Finding => ({
    severity,
    file: 'a.md',
    line: 1,
    problem,
    claim: { text: 'the source says so', sourceUrl: 'https://example.com/s', locator: '4.1' },
  });
  const rep = (
    verdict: ReviewerReport['verdict'],
    findings: Finding[],
    over: Partial<ReviewerReport> = {},
  ): ReviewerReport => ({ verdict, findings, ...over });

  it('drops a pass-2 finding whose claim cites a page pass 2 was not given (eighth security review of #155)', () => {
    const other = {
      ...f('elsewhere', 'BLOCKER'),
      claim: { text: 't', sourceUrl: 'https://other.example/x', locator: '1' },
    };
    const out = mergePasses(rep('CONCERNS', [f('a')]), rep('BLOCK', [other, f('kept')]), READ);
    expect(out.findings.map((x) => x.problem)).toEqual(['a', 'kept']);
    expect(out.verdict).toBe('CONCERNS');
  });

  it('drops a pass-2 finding without a claim: the verifier must stand between a page and the review (fourth security review of #155)', () => {
    const { claim: _c, ...bare } = f('no claim', 'BLOCKER');
    const out = merge(rep('CONCERNS', [f('a')]), rep('BLOCK', [bare]));
    expect(out.findings.map((x) => x.problem)).toEqual(['a']);
    expect(out.verdict).toBe('CONCERNS');
  });

  it('keeps every pass-1 finding even when pass 2 answers PASS with no findings', () => {
    const p1 = rep('BLOCK', [f('one', 'BLOCKER'), f('two')]);
    const out = merge(p1, rep('PASS', []));
    expect(out.findings).toEqual(p1.findings);
    expect(out.verdict).toBe('BLOCK');
  });

  it('can raise the verdict but never lower it', () => {
    expect(merge(rep('BLOCK', [f('a')]), rep('PASS', [f('b')])).verdict).toBe('BLOCK');
    expect(merge(rep('CONCERNS', [f('a')]), rep('PASS', [f('b')])).verdict).toBe('CONCERNS');
    expect(merge(rep('PASS', []), rep('BLOCK', [f('b', 'BLOCKER')])).verdict).toBe('BLOCK');
    expect(merge(rep('CONCERNS', [f('a')]), rep('BLOCK', [f('b', 'BLOCKER')])).verdict).toBe(
      'BLOCK',
    );
  });

  it('takes the pass-2 verdict only when pass 2 added findings', () => {
    const out = merge(rep('PASS', []), rep('BLOCK', []));
    expect(out.verdict).toBe('PASS');
    expect(out.findings).toEqual([]);
  });

  it('appends pass-2 findings after the pass-1 ones', () => {
    const out = merge(rep('CONCERNS', [f('a')]), rep('CONCERNS', [f('b')]));
    expect(out.findings.map((x) => x.problem)).toEqual(['a', 'b']);
  });

  it('caps the total at 25 findings, pass 1 first', () => {
    const p1 = rep(
      'CONCERNS',
      Array.from({ length: 20 }, (_, i) => f(`p1-${i}`)),
    );
    const p2 = rep(
      'CONCERNS',
      Array.from({ length: 10 }, (_, i) => f(`p2-${i}`)),
    );
    const out = merge(p1, p2);
    expect(out.findings).toHaveLength(25);
    expect(out.findings.slice(0, 20)).toEqual(p1.findings);
    expect(out.findings[24]?.problem).toBe('p2-4');
    const full = merge(
      rep(
        'CONCERNS',
        Array.from({ length: 25 }, (_, i) => f(`x${i}`)),
      ),
      rep('BLOCK', [f('late', 'BLOCKER')]),
    );
    expect(full.findings).toHaveLength(25);
    expect(full.verdict).toBe('CONCERNS');
  });

  it('reports injectionSeen from either pass', () => {
    expect(merge(rep('PASS', [], { injectionSeen: true }), rep('PASS', [])).injectionSeen).toBe(
      true,
    );
    expect(merge(rep('PASS', []), rep('PASS', [], { injectionSeen: true })).injectionSeen).toBe(
      true,
    );
    expect(merge(rep('PASS', []), rep('PASS', [])).injectionSeen).toBeUndefined();
  });

  it('removes sourceRequests from the merged report and from a lone pass 1', () => {
    const p1 = rep('CONCERNS', [f('a')], { sourceRequests: [{ url: RFC, why: 'w' }] });
    expect(
      merge(p1, rep('CONCERNS', [f('b')], { sourceRequests: [{ url: RFC, why: 'w' }] })),
    ).not.toHaveProperty('sourceRequests');
    const alone = merge(p1, undefined);
    expect(alone).not.toHaveProperty('sourceRequests');
    expect(alone).toEqual(rep('CONCERNS', [f('a')]));
  });
});
