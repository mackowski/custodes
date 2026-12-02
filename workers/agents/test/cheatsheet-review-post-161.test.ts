/**
 * #161 post-processing after the judge, checked on recorded OWASP pull requests: suggestions that
 * drop content (round 4/12, item 11).
 */
import { describe, expect, it } from 'vitest';
import { parsePatch } from '../src/agents/cheatsheet-review/diff.js';
import { checkSuggestions, droppedFacts } from '../src/agents/cheatsheet-review/render.js';
import type { PrFixture } from './helpers/pr-fixture.js';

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

describe('render.checkSuggestions: no silent loss of content (#161 item 11)', () => {
  const f = fixture('3038-7d8a810');
  const path = 'cheatsheets/Server_Side_Document_and_Media_Rendering_Cheat_Sheet.md';
  const hunks = parsePatch(f.files.find((x) => x.filename === path)?.patch);
  const at = hunks.flatMap((h) => h.lines).find((l) => l.text.includes('169.254.0.0/16'));
  const line = at?.newLine ?? 0;
  const current = at?.text ?? '';
  const suggest = (replacement: string, rationale = 'Cover IPv6 too.') =>
    checkSuggestions(
      [{ file: path, line, replacement, rationale }],
      new Map([[path, hunks]]),
      new Set(),
    );

  it('3038: a rewording that adds IPv6 but drops `169.254.0.0/16` is not placed inline', () => {
    const replacement = current.replace(
      'Block private ranges, loopback and link-local `169.254.0.0/16`.',
      'Block private, loopback and link-local addresses in both IPv4 and IPv6.',
    );
    expect(replacement).not.toBe(current);
    const out = suggest(replacement);
    expect(out.comments).toEqual([]);
    expect(out.rejected[0]?.why).toContain('drops `169.254.0.0/16` from the line');
  });

  it('keeps the literal and the suggestion is placed; a rationale that names the removal allows it', () => {
    const kept = current.replace(
      'link-local `169.254.0.0/16`.',
      'link-local addresses in both IPv4 and IPv6, including `169.254.0.0/16`.',
    );
    expect(suggest(kept).comments).toHaveLength(1);
    const dropped = current.replace(' and link-local `169.254.0.0/16`', '');
    expect(suggest(dropped, 'Remove `169.254.0.0/16`: it is covered above.').comments).toHaveLength(
      1,
    );
  });

  it('droppedFacts sees code spans, link targets and numbers, not words', () => {
    expect(
      droppedFacts(
        'Use `--no-network` (see [docs](https://example.com/a)) for 3 hosts and 0.5% of 10,000.',
        'Use the flag for hosts.',
      ),
    ).toEqual(['--no-network', 'https://example.com/a', '3', '0.5%', '10,000']);
    expect(droppedFacts('Version 2 of the API', 'API version 2')).toEqual([]);
  });
});
