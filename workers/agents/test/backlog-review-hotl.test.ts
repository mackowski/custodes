import { describe, expect, it } from 'vitest';
import type { BacklogVerdict, BrokerAction, IssueSnapshot } from '@custodes/schema';
import { helpWantedAddProblem } from '@custodes/core';
import {
  CI_APPROVALS_PER_DAY,
  FULL_REVIEW_LABEL,
  fullReviewRunning,
  hotlClass,
  hotlGuard,
  hotlLabel,
  retryAfter,
  STATUS_PING_MAX_CHARS,
  statusPingOf,
  type GuardState,
  type HotlContext,
} from '../src/agents/backlog-review/hotl.js';
import { changedSince } from '../src/agents/backlog-review/selector.js';
import {
  approvalLink,
  hasContent,
  isSummaryHour,
  itemUrl,
  renderSummary,
  warsawHour,
  type SummaryInput,
  type WaitingItem,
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

const snapshot: IssueSnapshot = {
  state: 'open',
  labels: ['ACK_OBTAINED', 'HELP_WANTED'],
  assignees: ['volunteer'],
  comments: 1,
  updatedAt: '2026-11-20T10:00:00Z',
  commentsDigest: '0'.repeat(64),
};
/** Quiet for 13 days and assigned, as the broker read it. */
const ctx: HotlContext = { snapshot, now: new Date('2026-12-03T10:00:00Z') };
const h = (v: BacklogVerdict, a: BrokerAction, c: HotlContext = ctx) => hotlClass(v, a, c);

describe('HOTL guards and deferral (ADR 0032)', () => {
  const g = (over: Partial<GuardState> = {}): GuardState => ({
    snapshot,
    now: ctx.now,
    inCooldown: false,
    reviewRunning: false,
    reviewAdds: 0,
    ...over,
  });

  it('defers by reason: cooldown, not quiet, a running review, the per-run cap', () => {
    expect(hotlGuard('status_ping', g())).toBeNull();
    expect(hotlGuard('status_ping', g({ inCooldown: true }))).toBe('cooldown');
    const busy = { ...snapshot, updatedAt: '2026-11-30T10:00:00Z' };
    expect(hotlGuard('status_ping', g({ snapshot: busy }))).toBe('not_quiet');
    // A date that does not parse defers.
    expect(hotlGuard('status_ping', g({ snapshot: { ...snapshot, updatedAt: 'x' } }))).toBe(
      'not_quiet',
    );
    // Quiet is the ping's rule only.
    expect(hotlGuard('help_wanted_removal', g({ snapshot: busy }))).toBeNull();
    expect(hotlGuard('full_review_label', g({ reviewRunning: true }))).toBe('review_running');
    expect(hotlGuard('full_review_label', g({ reviewAdds: 1 }))).toBe('run_cap');
  });

  it('retries after 5 quiet days, the end of the cooldown, a day, or at the next run', () => {
    const now = ctx.now;
    const updatedAt = '2026-12-01T10:00:00Z';
    expect(retryAfter('not_quiet', 'status_ping', { now, updatedAt }).toISOString()).toBe(
      '2026-12-06T10:00:00.000Z',
    );
    const lastWrite = new Date('2026-12-01T00:00:00Z');
    expect(retryAfter('cooldown', 'status_ping', { now, updatedAt, lastWrite }).toISOString()).toBe(
      '2026-12-06T00:00:00.000Z',
    );
    expect(retryAfter('daily_cap', 'status_ping', { now, updatedAt }).toISOString()).toBe(
      '2026-12-04T10:00:00.000Z',
    );
    for (const r of ['run_cap', 'review_running', 'next_run'] as const)
      expect(retryAfter(r, 'full_review_label', { now, updatedAt })).toEqual(now);
  });
});

describe('HOTL classes (#132 cutover, decided by code from typed fields)', () => {
  it('takes the only comment of a waiting_author verdict due by last_activity as a status ping', () => {
    expect(h(verdict, ping)).toBe('status_ping');
  });

  it('refuses any other comment', () => {
    expect(h({ ...verdict, state: 'waiting_maintainer' }, ping)).toBeUndefined();
    // Issues only: a pull request's waiting_author comment may name a failed check or open review
    // points (security review of #207, pass 3; operator decision 2026-12-10).
    expect(h({ ...verdict, target: { ...verdict.target, kind: 'pull' } }, ping)).toBeUndefined();
    const pullSnap = {
      ...ctx,
      snapshot: { ...snapshot, headSha: 'a'.repeat(40), reviewsDigest: '0'.repeat(64) },
    };
    expect(h(verdict, ping, pullSnap)).toBeUndefined();
    expect(h({ ...verdict, evidence: [] }, ping)).toBeUndefined();
    // A light re-review's open points or a failed check: waiting_author, but not a ping.
    for (const type of ['review', 'ci_fail', 'unresolved_thread', 'merged_pr'] as const)
      expect(
        h({ ...verdict, evidence: [...verdict.evidence, { type, ref: '#9' }] }, ping),
      ).toBeUndefined();
    expect(h({ ...verdict, actions: [ping, { ...ping, body: 'two' }] }, ping)).toBe(undefined);
    // A ping asks the author; mentioning a listed maintainer is not one (security review r3 of #188).
    const toAuthor = { ...ping, body: '@reporter any news on this?' };
    const toMaintainer = { ...ping, body: '@reporter any news? cc @JManico' };
    const maintainers = ['mackowski', 'jmanico'];
    expect(h({ ...verdict, actions: [toAuthor] }, toAuthor, { ...ctx, maintainers })).toBe(
      'status_ping',
    );
    expect(
      h({ ...verdict, actions: [toMaintainer] }, toMaintainer, { ...ctx, maintainers }),
    ).toBeUndefined();
    // Quiet by the broker's read, not by the model's evidence (security review r4 of #188): the
    // guard's, not the class's (ADR 0032), so a busy item defers the ping.
    const busy = { ...ctx, snapshot: { ...snapshot, updatedAt: '2026-11-30T10:00:00Z' } };
    expect(h(verdict, ping, busy)).toBe('status_ping');
    const long = { ...ping, body: 'x'.repeat(STATUS_PING_MAX_CHARS + 1) };
    expect(h({ ...verdict, actions: [long] }, long)).toBeUndefined();
    // One HOTL write per verdict: a second direct write carries no snapshot and the broker
    // refuses it (lean review of #188). The ping goes first, the removal waits for an approval (operator
    // decision 2026-12-10, after the ready evals of #188).
    const removal = {
      type: 'issue.label.remove' as const,
      repo: REPO,
      issue: 7,
      labels: ['HELP_WANTED'],
    };
    const both: BacklogVerdict = { ...verdict, actions: [removal, ping] };
    expect(h(both, ping)).toBe('status_ping');
    expect(h(both, removal)).toBeUndefined();
    // An item that is not quiet keeps the ping's class (the guard defers it, ADR 0032); the caller
    // says so with `pingWaits`, and the removal is then the only direct write left: it acts.
    const notQuiet = { ...ctx, snapshot: { ...ctx.snapshot, updatedAt: ctx.now.toISOString() } };
    expect(h(both, ping, notQuiet)).toBe('status_ping');
    expect(h(both, removal, notQuiet)).toBeUndefined();
    expect(h(both, removal, { ...notQuiet, pingWaits: true })).toBe('help_wanted_removal');
    expect(statusPingOf(both, notQuiet)).toEqual(ping);
    expect(statusPingOf({ ...verdict, actions: [removal] }, ctx)).toBeUndefined();
    // Two comments: neither is a ping, so the removal is the only HOTL write (pass 6, N1).
    const twoComments = { ...verdict, actions: [removal, ping, { ...ping, body: 'two' }] };
    expect(h(twoComments, removal)).toBe('help_wanted_removal');
    // Two removals: neither is HOTL (pass 6).
    expect(h({ ...verdict, actions: [removal, removal] }, removal)).toBeUndefined();
    // No reference to another issue or PR (security review of #188, L1).
    const cites = { ...ping, body: 'Any news? Related: #2797 #2801' };
    expect(h({ ...verdict, actions: [cites] }, cites)).toBeUndefined();
    const linked = { ...ping, body: 'Any news? [update](//evil.example/x)' };
    expect(h({ ...verdict, actions: [linked] }, linked)).toBeUndefined();
    // An e-mail address is autolinked as `mailto:` (security review of #188, pass 4, L2).
    const mail = { ...ping, body: 'Any news? Reach me at a@jmanico.com' };
    expect(h({ ...verdict, actions: [mail] }, mail)).toBeUndefined();
  });

  it('takes HELP_WANTED removal alone, and nothing else', () => {
    const remove = (labels: string[]) => ({
      type: 'issue.label.remove' as const,
      repo: REPO,
      issue: 7,
      labels,
    });
    // No status ping in the verdict (a ping goes first, see the class test above).
    const alone: BacklogVerdict = { ...verdict, actions: [remove(['HELP_WANTED'])] };
    expect(h(alone, remove(['HELP_WANTED']))).toBe('help_wanted_removal');
    expect(h(alone, remove(['WAITING_UPDATE']))).toBeUndefined();
    // Issues only (security review of #207, pass 4).
    const onPull: BacklogVerdict = { ...alone, target: { ...alone.target, kind: 'pull' } };
    expect(h(onPull, remove(['HELP_WANTED']))).toBeUndefined();
    const pullRead = {
      ...ctx,
      snapshot: { ...snapshot, headSha: 'a'.repeat(40), reviewsDigest: '0'.repeat(64) },
    };
    expect(h(alone, remove(['HELP_WANTED']), pullRead)).toBeUndefined();
    // Only from an assigned item, by the broker's read (security review r4 of #188).
    const unassigned = { ...ctx, snapshot: { ...snapshot, assignees: [] } };
    expect(h(alone, remove(['HELP_WANTED']), unassigned)).toBeUndefined();
    // Only when the broker read the label on the item (security review r5 of #188).
    const unlabelled = { ...ctx, snapshot: { ...snapshot, labels: ['ACK_OBTAINED'] } };
    expect(h(alone, remove(['HELP_WANTED']), unlabelled)).toBeUndefined();
    // An assignment proposed with it waits for the operator, so the label stays (r2 of #188, L1).
    const withAssign: BacklogVerdict = {
      ...verdict,
      actions: [{ type: 'issue.assign', repo: verdict.target.repo, issue: 7, assignees: ['v'] }],
    };
    expect(h(withAssign, remove(['HELP_WANTED']))).toBeUndefined();
    const withUnassign: BacklogVerdict = {
      ...verdict,
      actions: [{ type: 'issue.unassign', repo: verdict.target.repo, issue: 7, assignees: ['v'] }],
    };
    expect(h(withUnassign, remove(['HELP_WANTED']))).toBeUndefined();
    expect(h(verdict, remove(['HELP_WANTED', 'WAITING_UPDATE']))).toBeUndefined();
    expect(
      h(verdict, {
        type: 'issue.label.add',
        repo: REPO,
        issue: 7,
        labels: ['HELP_WANTED'],
      }),
    ).toBeUndefined();
    expect(
      h(verdict, {
        type: 'issue.close',
        repo: REPO,
        issue: 7,
        body: 'Done.',
        stateReason: 'completed',
      }),
    ).toBeUndefined();
  });
});

describe('full_review_label class (ADR 0030)', () => {
  const add = (labels: string[], issue = 9) => ({
    type: 'issue.label.add' as const,
    repo: REPO,
    issue,
    labels,
  });
  const ci = {
    type: 'pr.ci.approve' as const,
    repo: REPO,
    pull: 9,
    headSha: 'a'.repeat(40),
  };
  const full: BacklogVerdict = {
    ...verdict,
    target: { repo: REPO, kind: 'pull', number: 9 },
    state: 'needs_full_review',
    evidence: [],
    actions: [add([FULL_REVIEW_LABEL]), ci],
  };
  const pullCtx: HotlContext = {
    ...ctx,
    snapshot: {
      ...snapshot,
      labels: [],
      assignees: [],
      headSha: 'a'.repeat(40),
      reviewsDigest: '0'.repeat(64),
    },
  };

  it('takes the single trigger label add of a needs_full_review pull request', () => {
    expect(h(full, add([FULL_REVIEW_LABEL]), pullCtx)).toBe('full_review_label');
    // Letter case as GitHub compares labels; the CI approval is its own class (ADR 0032).
    expect(h(full, add(['Custodes_CheatSheet_Review']), pullCtx)).toBe('full_review_label');
    expect(h(full, ci, pullCtx)).toBe('ci_approve');
    expect(hotlLabel(add([FULL_REVIEW_LABEL]))).toBe('full review requested');
    expect(hotlLabel(ci)).toBe('CI approval');
    // HELP_WANTED add and removal read as what they are (ADR 0032).
    expect(hotlLabel(add(['help_wanted']))).toBe('HELP_WANTED added');
    expect(
      hotlLabel({ type: 'issue.label.remove', repo: REPO, issue: 7, labels: ['HELP_WANTED'] }),
    ).toBe('HELP_WANTED removal');
    expect(hotlLabel(ping)).toBe('status ping');
  });

  it('takes the single CI approval on an open pull request at the head read (ADR 0032)', () => {
    expect(h(full, { ...ci, headSha: 'b'.repeat(40) }, pullCtx)).toBeUndefined();
    const closed = { ...pullCtx, snapshot: { ...pullCtx.snapshot, state: 'closed' as const } };
    expect(h(full, ci, closed)).toBeUndefined();
    expect(h({ ...full, target: { ...full.target, kind: 'issue' } }, ci, pullCtx)).toBeUndefined();
    expect(h(full, ci, ctx)).toBeUndefined();
    expect(h({ ...full, actions: [ci, ci] }, ci, pullCtx)).toBeUndefined();
    // The CI cap is the guard's: 10 direct approvals a day.
    const g = { snapshot: pullCtx.snapshot, now: ctx.now, inCooldown: false };
    expect(
      hotlGuard('ci_approve', { ...g, reviewRunning: false, reviewAdds: 0, ciToday: 9 }),
    ).toBeNull();
    expect(
      hotlGuard('ci_approve', {
        ...g,
        reviewRunning: false,
        reviewAdds: 0,
        ciToday: CI_APPROVALS_PER_DAY,
      }),
    ).toBe('daily_cap');
  });

  it('refuses any other label, state, kind or snapshot', () => {
    expect(h(full, add(['WAITING_UPDATE']), pullCtx)).toBeUndefined();
    expect(h(full, add([FULL_REVIEW_LABEL, 'WAITING_UPDATE']), pullCtx)).toBeUndefined();
    for (const state of ['waiting_author', 'needs_rereview', 'ready_to_merge'] as const)
      expect(h({ ...full, state }, add([FULL_REVIEW_LABEL]), pullCtx)).toBeUndefined();
    // An issue, by the target or by the broker's read.
    const onIssue: BacklogVerdict = { ...full, target: { ...full.target, kind: 'issue' } };
    expect(h(onIssue, add([FULL_REVIEW_LABEL]), pullCtx)).toBeUndefined();
    expect(h(full, add([FULL_REVIEW_LABEL]), ctx)).toBeUndefined();
    // Closed, or already labelled, by the broker's read.
    const closed = { ...pullCtx, snapshot: { ...pullCtx.snapshot, state: 'closed' as const } };
    expect(h(full, add([FULL_REVIEW_LABEL]), closed)).toBeUndefined();
    const labelled = {
      ...pullCtx,
      snapshot: { ...pullCtx.snapshot, labels: [FULL_REVIEW_LABEL] },
    };
    expect(h(full, add([FULL_REVIEW_LABEL]), labelled)).toBeUndefined();
    // Two label adds in one verdict: neither is HOTL.
    const two = { ...full, actions: [add([FULL_REVIEW_LABEL]), add(['WAITING_UPDATE'])] };
    expect(h(two, add([FULL_REVIEW_LABEL]), pullCtx)).toBeUndefined();
  });
});

describe('help_wanted_add class (ADR 0032)', () => {
  const add = (labels: string[]) => ({
    type: 'issue.label.add' as const,
    repo: REPO,
    issue: 7,
    labels,
  });
  const unclaimed: HotlContext = { ...ctx, snapshot: { ...snapshot, labels: [], assignees: [] } };
  const v: BacklogVerdict = {
    ...verdict,
    state: 'waiting_maintainer',
    actions: [add(['HELP_WANTED'])],
  };

  it('takes HELP_WANTED alone on an open, unassigned issue without it', () => {
    expect(h(v, add(['HELP_WANTED']), unclaimed)).toBe('help_wanted_add');
    expect(h(v, add(['help_wanted']), unclaimed)).toBe('help_wanted_add');
  });

  it('refuses an assigned, labelled or closed issue, a pull request, or an assignment', () => {
    expect(h(v, add(['HELP_WANTED']), ctx)).toBeUndefined();
    const closed = { ...unclaimed, snapshot: { ...unclaimed.snapshot, state: 'closed' as const } };
    expect(h(v, add(['HELP_WANTED']), closed)).toBeUndefined();
    const labelled = { ...unclaimed, snapshot: { ...unclaimed.snapshot, labels: ['HELP_WANTED'] } };
    expect(h(v, add(['HELP_WANTED']), labelled)).toBeUndefined();
    expect(h(v, add(['HELP_WANTED', 'docker']), unclaimed)).toBeUndefined();
    const assign = { type: 'issue.assign' as const, repo: REPO, issue: 7, assignees: ['x'] };
    expect(
      h({ ...v, actions: [add(['HELP_WANTED']), assign] }, add(['HELP_WANTED']), unclaimed),
    ).toBeUndefined();
    expect(
      h({ ...v, target: { ...v.target, kind: 'pull' } }, add(['HELP_WANTED']), unclaimed),
    ).toBeUndefined();
  });

  it('reads the timeline: an open linked pull request or a maintainer removal rules it out', () => {
    const removed = (login: unknown) => ({
      event: 'unlabeled',
      label: { name: 'help_wanted' },
      actor: login === undefined ? null : { login },
    });
    const pr = (state: string) => ({
      event: 'cross-referenced',
      source: { issue: { number: 9, state, pull_request: {} } },
    });
    expect(helpWantedAddProblem([], ['mackowski'])).toBeNull();
    expect(helpWantedAddProblem([pr('closed'), removed('drive-by')], ['mackowski'])).toBeNull();
    expect(helpWantedAddProblem([pr('open')], ['mackowski'])).toBe('open_linked_pr');
    expect(helpWantedAddProblem([removed('MacKowski')], ['mackowski'])).toBe('maintainer_removed');
    // No actor: fails safe.
    expect(helpWantedAddProblem([removed(undefined)], [])).toBe('maintainer_removed');
    // An issue (not a pull request) cross-referencing it does not count.
    expect(
      helpWantedAddProblem(
        [{ event: 'cross-referenced', source: { issue: { number: 9, state: 'open' } } }],
        [],
      ),
    ).toBeNull();
  });
});

describe('full review running (option D on #212)', () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const pr = (labels: string[], minutesAgo: number) => ({
    labels: labels.map((name) => ({ name })),
    updated_at: new Date(now.getTime() - minutesAgo * 60_000).toISOString(),
  });
  it('sees a labelled pull request changed within the hour, in any letter case', () => {
    expect(fullReviewRunning([pr(['docs'], 5), pr([FULL_REVIEW_LABEL], 30)], now)).toBe(true);
    expect(fullReviewRunning([pr(['Custodes_CheatSheet_Review'], 59)], now)).toBe(true);
  });
  it('ignores a label older than an hour (a failed review), and unlabelled pull requests', () => {
    expect(fullReviewRunning([pr([FULL_REVIEW_LABEL], 61)], now)).toBe(false);
    expect(fullReviewRunning([pr(['WAITING_UPDATE'], 1)], now)).toBe(false);
    expect(fullReviewRunning([], now)).toBe(false);
  });
  it('counts a date that does not parse as running (fails safe)', () => {
    expect(
      fullReviewRunning([{ labels: [{ name: FULL_REVIEW_LABEL }], updated_at: 'x' }], now),
    ).toBe(true);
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

describe('summary e-mail rendering (ADR 0032)', () => {
  const row = (reason: string, issue = 7, action: BrokerAction = ping) => ({
    verdict_id: 1,
    position: 0,
    issue,
    at: '2026-12-03T05:41:00.000Z',
    reason,
    action: JSON.stringify(action),
    detail: 'ok',
  });
  const TOKEN = `${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}.1764417600.${'m'.repeat(32)}`;
  const BASE = 'https://custodes.work/admin/approvals/link';
  const waitingItem = (over: Partial<WaitingItem> = {}): WaitingItem => ({
    issue: 12,
    kind: 'pull',
    state: 'ready_to_merge',
    actions: ['pr.review.approve'],
    reason: 'CI green, every point fixed.',
    token: TOKEN,
    ...over,
  });
  const input = (over: Partial<SummaryInput> = {}): SummaryInput => ({
    repo: REPO,
    now: new Date('2026-12-03T06:00:00Z'),
    hotl: [],
    waiting: [],
    waitingMore: 0,
    linkBase: BASE,
    deferred: [],
    look: [],
    lookMore: 0,
    notCreated: {},
    noLongerPending: 0,
    counts: {},
    heartbeat: { lastRun: '2026-12-03T05:41:00.000Z', pending: 0 },
    ...over,
  });
  const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);

  it('escapes model and D1 text, removes its links and keeps a mention plain', () => {
    const evil =
      'Done <img src=x onerror=alert(1)> see https://evil.example/a, www.evil.example and evil.example/p cc @someone';
    const { html, text } = renderSummary(
      input({ hotl: [row(evil)], waiting: [waitingItem({ reason: evil, state: '<b>x</b>' })] }),
    );
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>x</b>');
    expect(html).not.toContain('evil.example');
    expect(text).not.toContain('evil.example');
    expect(html).toContain('@someone');
    expect(html).toContain('model text, untrusted');
    // The only links: items on github.com and the approval link, all built by code.
    expect(hrefs(html)).toEqual([
      `https://github.com/${REPO}/issues/7`,
      `https://github.com/${REPO}/pull/12`,
      `${BASE}/${TOKEN}`,
    ]);
  });

  it('builds /pull/N or /issues/N by kind and labels each HOTL class', () => {
    const ci: BrokerAction = {
      type: 'pr.ci.approve',
      repo: REPO,
      pull: 9,
      headSha: 'a'.repeat(40),
    };
    const hw: BrokerAction = {
      type: 'issue.label.add',
      repo: REPO,
      issue: 8,
      labels: ['HELP_WANTED'],
    };
    const { html, text } = renderSummary(
      input({
        hotl: [row('r', 9, ci), row('r', 8, hw)],
        look: [{ issue: 5, kind: 'issue', why: 'no_proposal' }],
      }),
    );
    expect(hrefs(html)).toEqual([
      `https://github.com/${REPO}/pull/9`,
      `https://github.com/${REPO}/issues/8`,
      `https://github.com/${REPO}/issues/5`,
    ]);
    expect(text).toContain('#9 CI approval: ok');
    expect(text).toContain('#8 HELP_WANTED added: ok');
    expect(text).toContain('#5: needs a human, nothing proposed');
  });

  it('drops a malformed token or a bad link base: the item stays, with no link', () => {
    for (const over of [
      { token: 'not-a-token' },
      { token: `${TOKEN}"><a href="https://evil.example` },
    ]) {
      const { html, text } = renderSummary(input({ waiting: [waitingItem(over)] }));
      expect(hrefs(html)).toEqual([`https://github.com/${REPO}/pull/12`]);
      expect(text).toContain('No valid approval link');
      expect(html).not.toContain('evil.example');
    }
    for (const linkBase of ['http://custodes.work/x', 'javascript:alert(1)', '', `${BASE}?a=1`])
      expect(hrefs(renderSummary(input({ linkBase, waiting: [waitingItem()] })).html)).toEqual([
        `https://github.com/${REPO}/pull/12`,
      ]);
  });

  it('shows the rest over the cap as a count, and deferred, approvals and stops as numbers', () => {
    const { text, subject } = renderSummary(
      input({
        waiting: [waitingItem()],
        waitingMore: 30,
        deferred: [{ reason: 'not_quiet', n: 2, oldest: '2026-11-30T06:00:00Z' }],
        lookMore: 4,
        notCreated: { pending_cap: 1 },
        noLongerPending: 2,
        counts: { fallbacks: 1, 'child:budget': 2 },
        hotl: [row('ok', -1)],
      }),
    );
    expect(subject).toBe(`[custodes] backlog-review ${REPO}: 0 done, 31 waiting for your approval`);
    expect(text).toContain('and 30 more in the next e-mail');
    expect(text).toContain('Deferred (tried again without a model call): not_quiet 2 (oldest 3d)');
    expect(text).toContain('and 4 more in the next e-mail');
    expect(text).toContain('Approvals not created: pending_cap 1');
    // The agent cannot see decisions: an approved link counts here too, under an honest label.
    expect(text).toContain('Links no longer pending (approved, rejected or expired): 2');
    expect(text).not.toContain('expired 2');
    expect(text).toContain('Stops and fallbacks: fallbacks 1, child:budget 2');
    expect(text).not.toContain('#-1');
    expect(text).toContain('Last run: 2026-12-03 05:41 UTC · approval links not expired: 0');
  });

  it('has no content when nothing happened and nothing waits', () => {
    expect(hasContent(input({ counts: { fallbacks: 0 } }))).toBe(false);
    expect(hasContent(input({ waitingMore: 1 }))).toBe(true);
    expect(hasContent(input({ look: [{ issue: 1, kind: 'issue', why: 'no_proposal' }] }))).toBe(
      true,
    );
    expect(hasContent(input({ notCreated: { pending_cap: 1 } }))).toBe(true);
    expect(hasContent(input({ noLongerPending: 1 }))).toBe(true);
  });
  it('builds approval links only from an https base and a token of the broker shape', () => {
    expect(approvalLink(`${BASE}/`, TOKEN)).toBe(`${BASE}/${TOKEN}`);
    expect(approvalLink(BASE, 'x')).toBeNull();
    expect(itemUrl(REPO, 'pull', 3)).toBe(`https://github.com/${REPO}/pull/3`);
    expect(itemUrl(REPO, 'issue', 3)).toBe(`https://github.com/${REPO}/issues/3`);
  });
});
