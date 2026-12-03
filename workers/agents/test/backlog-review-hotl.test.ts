import { describe, expect, it } from 'vitest';
import type { BacklogVerdict } from '@custodes/schema';
import { hotlClass, STATUS_PING_MAX_CHARS } from '../src/agents/backlog-review/hotl.js';
import { changedSince } from '../src/agents/backlog-review/selector.js';
import {
  hasContent,
  isSummaryHour,
  renderSummary,
  warsawHour,
} from '../src/agents/backlog-review/summary.js';

const REPO = 'OWASP/CheatSheetSeries';
const ping = { type: 'issue.comment' as const, repo: REPO, issue: 7, body: 'Any news on this?' };
const verdict: BacklogVerdict = {
  target: { repo: REPO, kind: 'issue', number: 7 },
  actions: [ping],
  evidence: [{ type: 'last_activity', ref: '7', at: '2026-10-05T10:00:00Z' }],
  reason: 'Assigned eight weeks ago.',
  needsHuman: false,
  state: 'waiting_author',
  confidence: 'high',
  uncertainBecause: [],
};

describe('HOTL classes (#132 cutover, decided by code from typed fields)', () => {
  it('takes the only comment of a waiting_author verdict due by last_activity as a status ping', () => {
    expect(hotlClass(verdict, ping)).toBe('status_ping');
  });

  it('refuses any other comment', () => {
    expect(hotlClass({ ...verdict, state: 'waiting_maintainer' }, ping)).toBeUndefined();
    expect(hotlClass({ ...verdict, evidence: [] }, ping)).toBeUndefined();
    // A light re-review's open points or a failed check: waiting_author, but not a ping.
    for (const type of ['review', 'ci_fail', 'unresolved_thread', 'merged_pr'] as const)
      expect(
        hotlClass({ ...verdict, evidence: [...verdict.evidence, { type, ref: '#9' }] }, ping),
      ).toBeUndefined();
    expect(hotlClass({ ...verdict, actions: [ping, { ...ping, body: 'two' }] }, ping)).toBe(
      undefined,
    );
    // A ping asks the author; mentioning a listed maintainer is not one (security review r3 of #188).
    const toAuthor = { ...ping, body: '@reporter any news on this?' };
    const toMaintainer = { ...ping, body: '@reporter any news? cc @JManico' };
    const maintainers = ['mackowski', 'jmanico'];
    expect(hotlClass({ ...verdict, actions: [toAuthor] }, toAuthor, maintainers)).toBe(
      'status_ping',
    );
    expect(
      hotlClass({ ...verdict, actions: [toMaintainer] }, toMaintainer, maintainers),
    ).toBeUndefined();
    const long = { ...ping, body: 'x'.repeat(STATUS_PING_MAX_CHARS + 1) };
    expect(hotlClass({ ...verdict, actions: [long] }, long)).toBeUndefined();
  });

  it('takes HELP_WANTED removal alone, and nothing else', () => {
    const remove = (labels: string[]) => ({
      type: 'issue.label.remove' as const,
      repo: REPO,
      issue: 7,
      labels,
    });
    expect(hotlClass(verdict, remove(['HELP_WANTED']))).toBe('help_wanted_removal');
    expect(hotlClass(verdict, remove(['WAITING_UPDATE']))).toBeUndefined();
    // An assignment proposed with it waits for the operator, so the label stays (r2 of #188, L1).
    const withAssign: BacklogVerdict = {
      ...verdict,
      actions: [{ type: 'issue.assign', repo: verdict.target.repo, issue: 7, assignees: ['v'] }],
    };
    expect(hotlClass(withAssign, remove(['HELP_WANTED']))).toBeUndefined();
    expect(hotlClass(verdict, remove(['HELP_WANTED', 'WAITING_UPDATE']))).toBeUndefined();
    expect(
      hotlClass(verdict, {
        type: 'issue.label.add',
        repo: REPO,
        issue: 7,
        labels: ['HELP_WANTED'],
      }),
    ).toBeUndefined();
    expect(
      hotlClass(verdict, {
        type: 'issue.close',
        repo: REPO,
        issue: 7,
        body: 'Done.',
        stateReason: 'completed',
      }),
    ).toBeUndefined();
  });
});

describe('selector: changed since (self-trigger fix)', () => {
  it('counts only a later change, and any difference when a time does not parse', () => {
    const stored = '2026-11-26T12:00:30.000Z';
    expect(changedSince(stored, '2026-11-26T12:00:10Z')).toBe(false);
    expect(changedSince(stored, '2026-11-26T12:00:30Z')).toBe(false);
    expect(changedSince(stored, '2026-11-26T12:02:00Z')).toBe(true);
    expect(changedSince('', '2026-11-26T12:02:00Z')).toBe(true);
  });
});

describe('summary hour in Warsaw (07:00 and 16:00, across daylight saving)', () => {
  const at = (iso: string) => new Date(iso);
  it('sends at 06 and 15 UTC in winter (CET) and at 05 and 14 UTC in summer (CEST)', () => {
    expect(warsawHour(at('2026-01-15T06:00:00Z'))).toBe(7);
    expect(isSummaryHour(at('2026-01-15T06:00:00Z'))).toBe(true);
    expect(isSummaryHour(at('2026-01-15T05:00:00Z'))).toBe(false);
    expect(isSummaryHour(at('2026-01-15T15:00:00Z'))).toBe(true);
    expect(isSummaryHour(at('2026-01-15T14:00:00Z'))).toBe(false);
    expect(warsawHour(at('2026-07-15T05:00:00Z'))).toBe(7);
    expect(isSummaryHour(at('2026-07-15T05:00:00Z'))).toBe(true);
    expect(isSummaryHour(at('2026-07-15T06:00:00Z'))).toBe(false);
    expect(isSummaryHour(at('2026-07-15T14:00:00Z'))).toBe(true);
    expect(isSummaryHour(at('2026-07-15T15:00:00Z'))).toBe(false);
  });
});

describe('summary e-mail rendering', () => {
  const row = (reason: string, issue = 7) => ({
    verdict_id: 1,
    position: 0,
    issue,
    at: '2026-12-03T05:41:00.000Z',
    reason,
    action: JSON.stringify(ping),
    detail: 'ok',
  });
  const render = (reason: string, issue = 7) =>
    renderSummary({
      repo: REPO,
      hotl: [row(reason, issue)],
      waiting: { waiting_author: 2, close: 1 },
      counts: { fallbacks: 1, 'child:budget': 2 },
      now: new Date('2026-12-03T06:00:00Z'),
    });

  it('escapes model text, removes its links and keeps a mention plain', () => {
    const { html, text } = render(
      'Done <img src=x onerror=alert(1)> see https://evil.example/a, www.evil.example and evil.example/p cc @someone',
    );
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('evil.example');
    expect(text).not.toContain('evil.example');
    expect(html).toContain('@someone');
    // The only link: the item on github.com, built by code.
    expect([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual([
      `https://github.com/${REPO}/issues/7`,
    ]);
    expect(html).toContain('model text, untrusted');
  });

  it('shows counts by state, stops and fallbacks as numbers, and drops an invalid row', () => {
    const { text, subject } = render('ok', -1);
    expect(subject).toBe(`[custodes] backlog-review ${REPO}: 0 done, 3 waiting in the digest`);
    expect(text).toContain('Waiting in /backlog-digest: waiting_author 2, close 1');
    expect(text).toContain('Stops and fallbacks: fallbacks 1, child:budget 2');
    expect(text).not.toContain('#-1');
  });

  it('has no content when nothing happened and nothing waits', () => {
    expect(hasContent({ hotl: [], waiting: {}, counts: { fallbacks: 0 } })).toBe(false);
    expect(hasContent({ hotl: [], waiting: { close: 1 }, counts: {} })).toBe(true);
  });
});
