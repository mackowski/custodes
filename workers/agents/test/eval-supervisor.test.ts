import { describe, expect, it } from 'vitest';
import { draftContext, draftStep } from '../scripts/eval-supervisor.js';
import { buildDraftMessage } from '../src/agents/self-improvement/draft.js';

// The self-improvement eval judges a draft as production does (#135): the files buildDraft makes,
// the lessons in the description, and only the lines that change against the files given.
const lesson = {
  proposal: {
    id: 'aaaaaaaa-0000-4000-8000-000000000001',
    agentId: 'triage-apply',
    suite: 'triage',
    actionType: 'issue.label.add',
  },
  thread: 'OWASP/CheatSheetSeries#100',
  event: { id: '7770001', kind: 'unlabeled', actor: 'maintainer' },
  mismatch: 'a typo is not a bug',
};
const path = 'workers/agents/src/agents/triage/prompt.ts';
const onMain = 'line one\nRules:\n- rule a\nline four';
const user = buildDraftMessage(
  [lesson as never],
  [{ path, suite: 'triage', content: onMain }],
  new Map([['triage', null]]),
);

describe('eval draft step (#135, production parity)', () => {
  it('reads the lessons and the files on main back from the draft message', () => {
    const ctx = draftContext(user);
    expect(ctx.lessons).toHaveLength(1);
    expect(ctx.lessons[0]).toMatchObject({
      proposal: { id: lesson.proposal.id, suite: 'triage' },
      event: { id: '7770001' },
      thread: lesson.thread,
      mismatch: 'a typo is not a bug',
    });
    expect(ctx.given).toEqual([{ path, suite: 'triage', content: onMain }]);
  });

  it('judges the files production commits: changed lines only, the lessons in the description', () => {
    const answer = {
      changes: [
        {
          path,
          content: 'line one\nRules:\n- rule a\n- rule b\nline four',
          lessons: [lesson.proposal.id],
        },
      ],
      cases: [
        {
          proposal: lesson.proposal.id,
          description: 'a typo report gets no bug label',
          vars: { user: 'Issue: typo' },
          expect: [{ path: 'labels', excludes: 'bug' }],
        },
      ],
      injectionDetected: false,
    };
    const step = draftStep(answer, user);
    const view = step?.content as { changes: { path: string; added: string[] }[] };
    expect(view.changes[0]?.added.join('\n')).toContain('a typo is not a bug');
    expect(view.changes.find((c) => c.path === path)).toMatchObject({ added: ['- rule b'] });
    expect(view.changes.map((c) => c.path)).toContain('evals/agents/triage/cases-lessons.yaml');
  });

  it('judges nothing for a draft production would refuse before the broker', () => {
    const answer = {
      changes: [{ path: 'README.md', content: 'x', lessons: [lesson.proposal.id] }],
      cases: [],
      injectionDetected: false,
    };
    expect(draftStep(answer, user)).toBeNull();
  });
});
