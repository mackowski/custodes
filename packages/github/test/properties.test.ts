// Property-based (fuzz) tests for the broker's path builder.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BrokerReadRequest, CheatSheetFile } from '@custodes/schema';
import { buildReadPath } from '../src/read.js';

const pathy = fc.oneof(
  fc
    .array(
      fc.constantFrom(
        '..',
        '/',
        '\\',
        '%2e',
        '%2f',
        '.',
        'md',
        '.md',
        'A',
        '_',
        '-',
        '?',
        '#',
        ' ',
        '\u0000',
      ),
      {
        maxLength: 20,
      },
    )
    .map((p) => p.join('')),
  fc.string({ unit: 'binary', maxLength: 140 }),
);

const request = fc.record({
  agentId: fc.constant('triage'),
  runId: fc.constant('9d7c1e9e-2b1a-4b6e-9a2e-1f7d1c2b3a44'),
  repo: fc.constant('OWASP/CheatSheetSeries'),
  resource: fc.constantFrom(
    'issues',
    'labels',
    'cheatsheets',
    'issue',
    'timeline',
    'comments',
    'pull_files',
    'pull_reviews',
    'pull_review_comments',
    'cheatsheet',
    'pulls',
    'pull',
    'pull_file_at_ref',
    'cheatsheet_search',
  ),
  query: fc.record(
    {
      labels: pathy,
      since: fc.constantFrom('2026-09-01T00:00:00Z', '../x', 'x&per_page=1'),
      per_page: fc.integer({ min: -5, max: 200 }),
      page: fc.integer({ min: -5, max: 20 }),
    },
    { requiredKeys: [] },
  ),
  number: fc.option(fc.integer({ min: -10, max: 2_000_000 }), { nil: undefined }),
  search: fc.option(
    fc.oneof(
      pathy,
      fc.constantFrom('password storage', 'repo:evil/x', 'a OR b', 'jwt path:x'),
      fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 _.-]{1,30}$/),
    ),
    { nil: undefined },
  ),
  file: fc.option(pathy, { nil: undefined }),
  path: fc.option(
    fc.oneof(
      pathy,
      pathy.map((p) => `cheatsheets/${p}`),
      pathy.map((p) => `cheatsheets_draft/${p}`),
    ),
    { nil: undefined },
  ),
  ref: fc.option(
    fc.oneof(
      fc.constant('0123456789abcdef0123456789abcdef01234567'),
      pathy,
      fc.constant('main'),
      fc.constant('0123456789abcdef0123456789abcdef01234567&x=1'),
    ),
    { nil: undefined },
  ),
});

describe('buildReadPath() properties', () => {
  it('every request the schema accepts maps to a path inside the repository allow-list', () => {
    fc.assert(
      fc.property(request, (raw) => {
        const parsed = BrokerReadRequest.safeParse(
          Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined)),
        );
        if (!parsed.success) return;
        const path = buildReadPath(parsed.data);
        const [route = '', query = ''] = path.split('?');
        if (parsed.data.resource === 'cheatsheet_search') {
          // The caller's words, then exactly the broker's own two qualifiers.
          expect(route).toBe('/search/code');
          expect(new URLSearchParams(query).get('q')).toMatch(
            /^[A-Za-z0-9][A-Za-z0-9 _.-]* repo:OWASP\/CheatSheetSeries path:cheatsheets$/,
          );
          return;
        }
        expect(route).toMatch(
          /^\/repos\/OWASP\/CheatSheetSeries\/(issues(\/\d+(\/(timeline|comments))?)?|labels|contents\/cheatsheets(_draft)?(\/[A-Za-z0-9_.-]+\.md)?|pulls(\/\d+(\/(files|reviews|comments))?)?)$/,
        );
        expect(route).not.toContain('..');
        if (parsed.data.resource === 'pull_file_at_ref')
          expect(query).toMatch(/^ref=[0-9a-f]{40}$/);
        expect(path).not.toMatch(/[#\s\\]/);
        expect(
          query
            .split('&')
            .filter(Boolean)
            .every((kv) => /^[a-z_]+=[^&]*$/.test(kv)),
        ).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });

  it('cheat sheet names never contain a path separator or start with a dot', () => {
    fc.assert(
      fc.property(pathy, (name) => {
        if (CheatSheetFile.safeParse(name).success)
          expect(name).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.md$/);
      }),
      { numRuns: 1000 },
    );
  });
});
