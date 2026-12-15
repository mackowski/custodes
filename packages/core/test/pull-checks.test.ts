import { describe, expect, it } from 'vitest';
import { approvedAtHead, changesNonMarkdown, runsHeldAt, runsSettledAt } from '../src/index.js';

const HEAD = 'a'.repeat(40);
const run = (over: Record<string, unknown> = {}) => ({
  head_sha: HEAD,
  status: 'completed',
  conclusion: 'success',
  ...over,
});

describe('pull checks (ADR 0033)', () => {
  it('runsSettledAt: at least one run, all at the head, completed, none held', () => {
    expect(runsSettledAt([run(), run({ conclusion: 'failure' })], HEAD)).toBe(true);
    expect(runsSettledAt([], HEAD)).toBe(false);
    expect(runsSettledAt([run({ conclusion: 'action_required' })], HEAD)).toBe(false);
    expect(runsSettledAt([run({ status: 'queued', conclusion: null })], HEAD)).toBe(false);
    expect(runsSettledAt([run({ head_sha: 'b'.repeat(40) })], HEAD)).toBe(false);
    expect(runsSettledAt([null], HEAD)).toBe(false);
  });
  it('runsHeldAt: a run at the head held for approval', () => {
    expect(runsHeldAt([run(), run({ conclusion: 'action_required' })], HEAD)).toBe(true);
    expect(runsHeldAt([run({ conclusion: 'action_required', head_sha: 'b' })], HEAD)).toBe(false);
  });
  it('approvedAtHead: the login (any case) APPROVED at exactly that head', () => {
    const r = (login: string, state: string, commit_id: string) => ({
      user: { login },
      state,
      commit_id,
    });
    expect(approvedAtHead([r('MACKOWSKI', 'APPROVED', HEAD)], 'mackowski', HEAD)).toBe(true);
    expect(approvedAtHead([r('mackowski', 'APPROVED', 'b')], 'mackowski', HEAD)).toBe(false);
    expect(approvedAtHead([r('mackowski', 'COMMENTED', HEAD)], 'mackowski', HEAD)).toBe(false);
    expect(approvedAtHead([r('jmanico', 'APPROVED', HEAD)], 'mackowski', HEAD)).toBe(false);
  });
  it('changesNonMarkdown: any file or rename-from path that is not *.md, or has no name', () => {
    expect(changesNonMarkdown([{ filename: 'a/b.md' }, { filename: 'cheatsheets/X.md' }])).toBe(
      false,
    );
    // Markdown that tools read as instructions goes by hand (#225 review, L1).
    for (const p of [
      '.github/skills/x.md',
      '.github/copilot-instructions.md',
      '.claude/agents/x.md',
      'CLAUDE.md',
      'docs/AGENTS.md',
      'Gemini.md',
      'CLAUDE.local.md',
      'AGENTS.override.md',
      'AGENT.md',
      'WARP.md',
    ])
      expect(changesNonMarkdown([{ filename: p }]), p).toBe(true);
    expect(changesNonMarkdown([{ filename: 'a.md', previous_filename: '.github/x.md' }])).toBe(
      true,
    );
    expect(
      changesNonMarkdown([{ filename: 'a.md' }, { filename: '.github/workflows/x.yml' }]),
    ).toBe(true);
    expect(changesNonMarkdown([{ filename: 'a.md', previous_filename: 'a.py' }])).toBe(true);
    expect(changesNonMarkdown([{ filename: 'A.MD' }])).toBe(true);
    expect(changesNonMarkdown([{}])).toBe(true);
  });
});
