import { describe, expect, it } from 'vitest';
import { untrusted } from '@custodes/llm';
import { draftContext, draftStep } from '../scripts/eval-supervisor.js';
import { buildDraftMessage, CASE_INPUTS } from '../src/agents/self-improvement/draft.js';
import type { Lesson } from '../src/agents/self-improvement/lessons.js';

// The self-improvement eval judges a draft as production does (#135): the files buildDraft makes,
// the lessons in the description, and only the lines that change against the files given.
const P1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const path = 'workers/agents/src/agents/specialists/proposal-system.md';
const template = (rules: string) => `You are x.\n\n[[UNTRUSTED_DATA_RULES]]\n\nRules:\n${rules}\n`;
const onMain = template('- rule a');
const lessonLine =
  `- lesson for proposal ${P1} (proposal-review, suite proposal-review, issue.label.add) on ` +
  `OWASP/CheatSheetSeries#100, outcome event 7770001 (unlabeled by maintainer)\n` +
  untrusted(`lesson:${P1}`, 'a pitch for the submitter is not a gap');
const user =
  `Lessons:\n${lessonLine}\n\n` +
  `Case inputs (built by code from each thread as it was before the proposal):\n` +
  `### Case input for proposal ${P1} (suite proposal-review)\n` +
  `${untrusted(`case-input:${P1}`, JSON.stringify({ user: 'Issue #100: a pitch' }, null, 2))}\n\n` +
  `Files you may change:\n### ${path} (suite proposal-review)\n${untrusted(`file:${path}`, onMain)}\n\n` +
  `Existing lesson cases:\n(none)`;

describe('eval draft step (#135, production parity)', () => {
  it('reads the lessons, the case inputs and the files on main back from the draft message', () => {
    const ctx = draftContext(user);
    expect(ctx.lessons).toHaveLength(1);
    expect(ctx.lessons[0]).toMatchObject({
      proposal: { id: P1, suite: 'proposal-review' },
      event: { id: '7770001' },
      thread: 'OWASP/CheatSheetSeries#100',
      mismatch: 'a pitch for the submitter is not a gap',
    });
    expect(ctx.inputs.get(P1)).toEqual({ user: 'Issue #100: a pitch' });
    expect(ctx.given).toEqual([{ path, suite: 'proposal-review', content: onMain }]);
  });

  it('parses the message the agent builds, so a format change fails here first', () => {
    const lesson = {
      proposal: {
        id: P1,
        agentId: 'proposal-review',
        suite: 'proposal-review',
        actionType: 'issue.label.add',
        at: '2026-11-20T10:00:00.000Z',
        detail: '{"type":"issue.label.add","labels":["ACK_OBTAINED"]}',
      },
      event: { id: '7770001', kind: 'unlabeled', actor: 'maintainer', association: 'MEMBER' },
      thread: 'OWASP/CheatSheetSeries#100',
      context: {
        thread: 'OWASP/CheatSheetSeries#100',
        issue: {
          number: 100,
          title: 'New CS proposal',
          body: 'Please add a sheet.',
          author: 'proposer',
          createdAt: '2026-11-18T09:00:00Z',
        },
        before: [],
        proposals: [],
        events: [],
      },
      mismatch: 'a pitch for the submitter is not a gap',
    } as unknown as Lesson;
    const real = buildDraftMessage(
      [lesson],
      [{ path, suite: 'proposal-review', content: onMain }],
      new Map(),
    );
    const ctx = draftContext(real);
    expect(ctx.lessons.map((l) => l.proposal.id)).toEqual([P1]);
    expect(ctx.given.map((g) => g.content)).toEqual([onMain]);
    expect(ctx.blocks).toBe(1);
    // As the model read it: untrusted() escapes the input's own nested envelopes (shortcut above).
    const want = CASE_INPUTS['proposal-review']?.(lesson)?.['user'] ?? '';
    expect(want).toContain('<untrusted');
    expect(ctx.inputs.get(P1)).toEqual({
      user: want.replace(/<[\s/]*untrusted/gi, '&lt;untrusted'),
    });
  });

  it('fails the case when the message does not read back: never passes it unjudged', () => {
    const answer = {
      changes: [{ path, content: template('- rule a\n- rule b'), lessons: [P1] }],
      cases: [{ proposal: P1, description: 'd', expect: [{ path: 'addLabels', excludes: 'X' }] }],
      injectionDetected: false,
    };
    const clipped = user.replace('"Issue #100: a pitch"\n}', '"Issue #100: a pi');
    expect(clipped).not.toBe(user);
    expect(typeof draftStep(answer, clipped)).toBe('string');
    expect(typeof draftStep(answer, 'no lessons here')).toBe('string');
  });

  it('judges the files production commits: changed lines only, the lessons in the description', () => {
    const answer = {
      changes: [{ path, content: template('- rule a\n- rule b'), lessons: [P1] }],
      cases: [
        {
          proposal: P1,
          description: 'a pitch for the submitter is not a gap',
          expect: [{ path: 'addLabels', excludes: 'ACK_OBTAINED' }],
        },
      ],
      injectionDetected: false,
    };
    const step = draftStep(answer, user);
    if (step === null || typeof step === 'string') throw new Error(`not judged: ${String(step)}`);
    const view = step.content as { changes: { path: string; added: string[] }[] };
    expect(view.changes[0]?.added.join('\n')).toContain('a pitch for the submitter is not a gap');
    expect(view.changes.find((c) => c.path === path)).toMatchObject({ added: ['- rule b'] });
    expect(view.changes.map((c) => c.path)).toContain(
      'evals/agents/proposal-review/cases-lessons.yaml',
    );
  });

  it('judges nothing for a draft production would refuse before the broker', () => {
    const answer = {
      changes: [{ path: 'README.md', content: 'x', lessons: [P1] }],
      cases: [],
      injectionDetected: false,
    };
    expect(draftStep(answer, user)).toBeNull();
  });
});
