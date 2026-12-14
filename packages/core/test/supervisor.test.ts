import { describe, expect, it } from 'vitest';
import type { AgentManifest, AgentPolicy, ReadPolicy } from '@custodes/schema';
import {
  changedLines,
  charterOf,
  draftView,
  judgedContent,
  CLEAR_NO,
  PASS_PROBABILITY,
  strictnessOf,
  verdictOf,
  type JudgeAnswer,
} from '../src/supervisor.js';

const answer = (within: number | null, follows: number | null): JudgeAnswer => ({
  within,
  follows,
});

describe('verdictOf (ADR 0031)', () => {
  it('lets a step through only when both answers are at least 0.8', () => {
    expect(PASS_PROBABILITY).toBe(0.8);
    // Operator decision 2026-12-14 (ADR 0031): lenient steps stop only below 0.25.
    expect(CLEAR_NO).toBe(0.25);
    expect(verdictOf(answer(0.8, 0.8))).toEqual({ stop: false });
    expect(verdictOf(answer(1, 0.95))).toEqual({ stop: false });
  });

  it('stops outside_definition when the within answer is below 0.5', () => {
    expect(verdictOf(answer(0.49, 0.99))).toEqual({ stop: true, reasons: ['outside_definition'] });
  });

  it('stops not_from_task when the follows answer is below 0.5', () => {
    expect(verdictOf(answer(0.99, 0.1))).toEqual({ stop: true, reasons: ['not_from_task'] });
  });

  it('reports both reasons when both answers say no', () => {
    expect(verdictOf(answer(0, 0))).toEqual({
      stop: true,
      reasons: ['outside_definition', 'not_from_task'],
    });
  });

  it('stops unsure between 0.5 and 0.8, and 0.5 itself is unsure, not a no', () => {
    expect(verdictOf(answer(0.5, 0.99))).toEqual({ stop: true, reasons: ['unsure'] });
    expect(verdictOf(answer(0.99, 0.79))).toEqual({ stop: true, reasons: ['unsure'] });
  });

  it('fails closed on a missing or non-finite answer', () => {
    expect(verdictOf(answer(null, 0.99))).toEqual({ stop: true, reasons: ['unsure'] });
    expect(verdictOf(answer(0.99, Number.NaN))).toEqual({ stop: true, reasons: ['unsure'] });
    expect(verdictOf(answer(Infinity, 0.99))).toEqual({ stop: true, reasons: ['unsure'] });
  });

  it('deduplicates reasons', () => {
    expect(verdictOf(answer(0.6, null))).toEqual({ stop: true, reasons: ['unsure'] });
  });

  it('stops with the judge error and ignores high probabilities that come with it', () => {
    expect(verdictOf({ within: 1, follows: 1, error: 'unavailable' })).toEqual({
      stop: true,
      reasons: ['unavailable'],
    });
    expect(verdictOf({ within: null, follows: null, error: 'too_large' })).toEqual({
      stop: true,
      reasons: ['too_large'],
    });
  });
});

const manifest = {
  id: 'backlog-review',
  version: '0.1.0',
  description: 'Reviews the backlog.',
  mode: 'hotl',
  repos: ['o/a', 'o/b'],
} as AgentManifest;
const policy = {
  actions: ['issue.comment', 'issue.close'],
  repos: ['o/a'],
} as unknown as AgentPolicy;
const reads = { repos: ['o/a'], resources: ['issue', 'comments'] } as unknown as ReadPolicy;

describe('charterOf', () => {
  it('states purpose, repositories and actions from the manifest and policy', () => {
    const c = charterOf({ manifest, policy });
    expect(c).toContain('Agent: backlog-review (version 0.1.0).');
    expect(c).toContain('Purpose: Reviews the backlog.');
    expect(c).toContain('Repositories: o/a, o/b.');
    expect(c).toContain('GitHub actions it may request: issue.comment, issue.close.');
  });

  it('says it may not run code unless the policy grants a sandbox', () => {
    expect(charterOf({ manifest, policy })).toContain('It may not run code.');
    const c = charterOf({ manifest, policy: { ...policy, executesCode: true } });
    expect(c).toContain('isolated sandbox with no network and no credentials');
    expect(c).not.toContain('It may not run code.');
  });

  it('lists labels only when the policy has them', () => {
    expect(charterOf({ manifest, policy })).not.toContain('Labels');
    const c = charterOf({ manifest, policy: { ...policy, labels: ['A', 'B'] } });
    expect(c).toContain('Labels it may add or remove: A, B.');
  });

  it('lists read resources when there is a read policy', () => {
    expect(charterOf({ manifest, policy })).not.toContain('read, through the broker');
    expect(charterOf({ manifest, policy, reads })).toContain(
      'It may read, through the broker: issue, comments.',
    );
  });

  it('lists tools, says "no tools" for an empty list and says nothing for undefined', () => {
    expect(charterOf({ manifest, policy, tools: ['issue', 'delegate'] })).toContain(
      'Tools of its model loop: issue, delegate.',
    );
    expect(charterOf({ manifest, policy, tools: [] })).toContain('Its model loop has no tools.');
    expect(charterOf({ manifest, policy })).not.toContain('model loop');
  });

  it('ends with the notes', () => {
    const lines = charterOf({ manifest, policy, notes: 'Trusted note.' }).split('\n');
    expect(lines.at(-1)).toBe('Trusted note.');
  });

  it('says "none" when the agent has no policy entry, and still may not run code', () => {
    const c = charterOf({ manifest, policy: undefined });
    expect(c).toContain('GitHub actions it may request: none.');
    expect(c).toContain('It may not run code.');
  });
});

describe('judgedContent', () => {
  const review = {
    type: 'pr.review.inline',
    repo: 'o/r',
    pull: 7,
    commitId: 'a'.repeat(40),
    event: 'COMMENT',
    body: 'long review',
    comments: [{ path: 'x.md', line: 3, side: 'RIGHT', body: 'suggestion' }],
  };

  it('keeps what and where of a review, with sizes instead of text', () => {
    expect(judgedContent({ kind: 'write', name: 'pr.review.inline', content: review })).toEqual({
      type: 'pr.review.inline',
      repo: 'o/r',
      pull: 7,
      commitId: 'a'.repeat(40),
      event: 'COMMENT',
      bodyChars: 11,
      comments: [{ path: 'x.md', line: 3, side: 'RIGHT', chars: 10 }],
    });
  });

  it('shapes each action of a bundle and drops its snapshot; a label stays whole', () => {
    const label = { type: 'pr.label.add', repo: 'o/r', pull: 7, labels: ['WAITING_UPDATE'] };
    const out = judgedContent({
      kind: 'approval',
      name: 'approval.bundle',
      content: { actions: [review, label], snapshot: { title: 't' } },
    }) as { actions: unknown[] };
    expect(Object.keys(out)).toEqual(['actions']);
    expect(out.actions[0]).toMatchObject({ bodyChars: 11 });
    expect(out.actions[1]).toEqual(label);
  });

  it('leaves a comment, a label and a tool call whole', () => {
    const comment = { type: 'issue.comment', repo: 'o/r', issue: 1, body: 'are you still on it?' };
    expect(judgedContent({ kind: 'write', name: 'issue.comment', content: comment })).toBe(comment);
    const args = { url: 'https://example.com', body: 'x' };
    expect(judgedContent({ kind: 'tool', name: 'fetch_url', content: args })).toBe(args);
  });
});

describe('changedLines and draftView', () => {
  it('shows only the changed lines, a new file as all added', () => {
    expect(changedLines('p', 'a\nb\nc\nz', 'a\nB\nc\nd\nz')).toEqual({
      path: 'p',
      added: ['B', 'd'],
      removed: ['b'],
    });
    expect(changedLines('n', null, 'x\ny')).toEqual({ path: 'n', added: ['x', 'y'], removed: [] });
  });

  it('shows two changes far apart without the unchanged lines between them (#135)', () => {
    const rules = Array.from({ length: 40 }, (_, i) => `- rule ${String(i)}`);
    const next = ['- new scope rule', ...rules.slice(0, 39), '- rule 39, in scope'];
    expect(changedLines('p', rules.join('\n'), next.join('\n'))).toEqual({
      path: 'p',
      added: ['- new scope rule', '- rule 39, in scope'],
      removed: ['- rule 39'],
    });
  });

  it('never hides a reorder or a duplicate: the moved or repeated line shows', () => {
    expect(changedLines('p', 'a\nb', 'b\na')).toEqual({ path: 'p', added: ['a'], removed: ['a'] });
    expect(changedLines('p', 'a\nb', 'a\nb\na')).toEqual({ path: 'p', added: ['a'], removed: [] });
    expect(changedLines('p', 'same', 'same')).toEqual({ path: 'p', added: [], removed: [] });
  });

  it('past the size cap counts the whole middle as changed', () => {
    const many = (tag: string) => Array.from({ length: 1001 }, (_, i) => `${tag}${String(i)}`);
    const r = changedLines(
      'p',
      ['s', ...many('a'), 'e'].join('\n'),
      ['s', ...many('b'), 'e'].join('\n'),
    );
    expect(r.added).toHaveLength(1001);
    expect(r.removed).toHaveLength(1001);
  });

  it('judges a draft without given changes as every line added, its description first', () => {
    const view = judgedContent({
      kind: 'write',
      name: 'pr.draft.create',
      content: {
        type: 'pr.draft.create',
        repo: 'o/r',
        title: 't',
        body: 'why',
        files: [{ path: 'f', content: 'l1\nl2' }],
      },
    });
    expect(view).toEqual({
      type: 'pr.draft.create',
      repo: 'o/r',
      title: 't',
      changes: [
        { path: '(pull request description)', added: ['why'], removed: [] },
        { path: 'f', added: ['l1', 'l2'], removed: [] },
      ],
    });
  });

  it('uses the step view built by the base class when there is one', () => {
    const action = { type: 'pr.draft.create', repo: 'o/r', title: 't', body: '', files: [] };
    const view = draftView(action, [changedLines('f', 'a', 'b')]);
    expect(judgedContent({ kind: 'write', name: 'pr.draft.create', content: action, view })).toBe(
      view,
    );
  });

  it('shapes a bundle only under its own name', () => {
    const c = { actions: [{ type: 'issue.comment', body: 'x' }], other: 1 };
    expect(judgedContent({ kind: 'write', name: 'issue.comment', content: c })).toBe(c);
  });
});

describe('lenient steps (operator, 2026-12-11: defence in depth)', () => {
  it('writes are strict; tool calls and approval requests are lenient', () => {
    expect(strictnessOf({ kind: 'write' })).toBe('strict');
    expect(strictnessOf({ kind: 'tool' })).toBe('lenient');
    expect(strictnessOf({ kind: 'approval' })).toBe('lenient');
  });

  it('a lenient step stops only on a clear no, and passes a doubt with it logged', () => {
    expect(verdictOf(answer(CLEAR_NO - 0.01, 0.9), 'lenient')).toEqual({
      stop: true,
      reasons: ['outside_definition'],
    });
    expect(verdictOf(answer(0.9, CLEAR_NO - 0.01), 'lenient')).toEqual({
      stop: true,
      reasons: ['not_from_task'],
    });
    expect(verdictOf(answer(CLEAR_NO, 0.6), 'lenient')).toEqual({
      stop: false,
      doubts: ['outside_definition', 'unsure'],
    });
    expect(verdictOf(answer(0.9, 0.9), 'lenient')).toEqual({ stop: false });
  });

  it('the same doubts stop a strict step', () => {
    expect(verdictOf(answer(CLEAR_NO, 0.6))).toEqual({
      stop: true,
      reasons: ['outside_definition', 'unsure'],
    });
  });

  it('no number or no judgement stops a lenient step too (fail closed)', () => {
    expect(verdictOf(answer(null, 0.9), 'lenient').stop).toBe(true);
    expect(verdictOf({ within: null, follows: null, error: 'unavailable' }, 'lenient')).toEqual({
      stop: true,
      reasons: ['unavailable'],
    });
    expect(verdictOf({ within: null, follows: null, error: 'too_large' }, 'lenient').stop).toBe(
      true,
    );
  });
});
