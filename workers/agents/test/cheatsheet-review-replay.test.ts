/**
 * #161 Phase 7: replays every recorded OWASP pull request through the whole agent (real paths,
 * every file, every read the broker serves) with scripted models, and checks what code decides:
 * CI must-fixes, reviewer states, the Index.md count, removed content, outdated sources, link
 * fetching and the WAITING_UPDATE label. What the models find is the paid replay's job
 * (`scripts/review-replay.ts`).
 */
import { describe, expect, it } from 'vitest';
import { fixtureFetch, fixtureToMarkdown, type PrFixture } from './helpers/pr-fixture.js';
import {
  LABEL,
  PR,
  REPO,
  decisionJson,
  drive,
  resetEachTest,
  reviewActs,
  scenario,
  type Run,
  type Scenario,
  type Script,
} from './helpers/cheatsheet-review-harness.js';

resetEachTest();

const recorded = import.meta.glob('./fixtures/cheatsheet-review/*-*.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});
const fixtures = new Map(
  Object.entries(recorded).map(([path, text]) => [
    path.replace(/^.*\/|\.json$/g, ''),
    JSON.parse(text as string) as PrFixture,
  ]),
);

/** The whole recorded pull request, opened again on the sandbox with the trigger label. */
const replay = (f: PrFixture): Scenario =>
  scenario({
    pull: {
      ...f.pull,
      number: PR,
      html_url: `https://github.com/${REPO}/pull/${PR}`,
      state: 'open',
      labels: [{ name: LABEL }],
    },
    files: f.files,
    headText: '',
    atRef: f.atRef,
    related: f.related,
    cheatsheets: f.cheatsheets,
    issues: Object.fromEntries(
      Object.entries(f.issues).map(([n, i]) => [Number(n), i]),
    ) as Scenario['issues'],
    comments: f.comments,
    reviews: f.reviews,
    reviewComments: f.reviewComments,
    runs: f.runs,
    failedLogs: f.failedLogs,
    indexes: f.indexes,
  });

const PASS = JSON.stringify({ verdict: 'PASS', findings: [] });
const MERGE = decisionJson({
  verdict: 'MERGE',
  rationale: 'Fine.',
  dimensions: [],
  mustFix: [],
  shouldFix: [],
  nits: [],
  suggestions: [],
});

/** Every reviewer passes and the judge says MERGE; the link auditor answers `status` per URL. */
const neutral =
  (status: (url: string) => string = () => 'OK'): Script =>
  (role, req) => {
    if (role === 'link-auditor') {
      const urls = [...req.user.matchAll(/^URL: (\S+)$/gm)].map((m) => m[1] ?? '');
      return JSON.stringify({
        links: urls.map((url) => ({ url, status: status(url), reason: 'because' })),
      });
    }
    if (role === 'scope-classifier') return JSON.stringify({ class: 'content', why: 'replay' });
    return role === 'judge' ? MERGE : PASS;
  };

async function run(name: string, script: Script = neutral()) {
  const f = fixtures.get(name);
  if (!f) throw new Error(`no fixture ${name}`);
  const fetched: string[] = [];
  const r = await drive({
    scenario: replay(f),
    fetchImpl: fixtureFetch(f, fetched),
    toMarkdown: fixtureToMarkdown(f),
    script,
  });
  return { f, r, fetched, body: reviewActs(r)[0]?.body ?? '' };
}

/** What code alone decides for each recorded pull request when every model is satisfied. */
interface Expected {
  /** Workflows failing at the head: each is a Scope & process must-fix, so REQUEST_CHANGES. */
  failing?: string[];
  openChangeRequest?: string;
  nonMaintainerApproval?: string;
  /** "says **N** ... says M" in the Index.md nit. */
  index?: [number, number];
  newSheets?: string[];
  removed?: string[];
  stale?: string[];
}

const EXPECTED: Record<string, Expected> = {
  '2941-287cc01': {
    nonMaintainerApproval: 'loudmumble',
    removed: ['heading `2.7.2 Rotation`', 'a `yaml` code block'],
    stale: [
      'https://mas.owasp.org/MASTG/tests/android/MASVS-STORAGE/MASTG-TEST-0011',
      'https://pages.nist.gov/800-63-FAQ/#q-b05',
    ],
  },
  '2976-817c013': {
    openChangeRequest: '`randomstuff` on 8da04a6',
    index: [140, 141],
    newSheets: ['HTTP_Request_Smuggling_Prevention_Cheat_Sheet.md'],
  },
  '2982-c74dea9': {
    index: [140, 141],
    newSheets: ['Secure_Application_Development_Cheat_Sheet.md'],
  },
  '3001-c69d969': {},
  '3009-f407ba2': {},
  '3011-9769edb': { removed: ['a `JavaScript` code block'] },
  '3016-3d3d096': { removed: ['a `python` code block'] },
  '3020-37fd884': {},
  '3022-2143550': {},
  '3028-a976e84': {},
  '3038-7d8a810': {
    failing: ['Index Drift Check'],
    index: [140, 141],
    newSheets: ['Server_Side_Document_and_Media_Rendering_Cheat_Sheet.md'],
  },
  '3038-8dd7cc2': {
    openChangeRequest: '`mackowski` on 7d8a810',
    nonMaintainerApproval: 'upublish-simple',
    index: [141, 142],
    newSheets: ['Server_Side_Document_and_Media_Rendering_Cheat_Sheet.md'],
  },
  '3043-a0164c2': {},
  '3056-41b6323': { failing: ['Index Drift Check'], removed: ['a `python` code block'] },
};

const labelAdds = (r: Run) =>
  r.broker.acts.flatMap((a) => (a.action.type === 'issue.label.add' ? a.action.labels : []));

describe('replay: recorded OWASP pull requests (#161 Phase 7)', () => {
  it('covers every recording', () => {
    expect([...fixtures.keys()].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(Object.entries(EXPECTED))('%s', async (name, e) => {
    const { f, r, body } = await run(name);
    const verdict = e.failing ? 'REQUEST_CHANGES' : 'MERGE';
    expect(r.out).toMatchObject({ ok: true, status: 'posted' });
    expect(r.rows[0]).toMatchObject({ verdict, event: 'COMMENT' });
    expect(reviewActs(r)[0]?.commitId).toBe(f.sha);
    // Sandbox: the label follows a posted REQUEST_CHANGES review, and nothing else.
    expect(labelAdds(r)).toEqual(e.failing ? ['WAITING_UPDATE'] : []);

    // Nothing blocks on links while the auditor is satisfied, and the disclosure is read right.
    expect(body).not.toMatch(/\*\*BLOCKER\*\*/);
    expect(body).toContain('- AI Tool Usage Disclosure section: ok');

    const failed = e.failing ?? [];
    expect(body).toContain(
      failed.length === 0 ? ', 0 failed.' : `failed (${failed.map((w) => `\`${w}\``).join(', ')})`,
    );
    for (const w of failed)
      expect(body).toMatch(
        new RegExp(`\\*\\*MAJOR\\*\\* \`[^\`]+\` \\(Scope & process\\): CI check \`${w}\` fails`),
      );
    // The public log lines name the check, never the fork's job name (fourth security review of #184).
    for (const w of failed) expect(body).toContain(`Failed check \`${w}\`: `);
    expect(body).not.toContain('Failed job');

    if (e.openChangeRequest)
      expect(body).toContain(`Open change requests: ${e.openChangeRequest}.`);
    else expect(body).not.toContain('Open change requests');
    if (e.nonMaintainerApproval)
      expect(body).toContain(`Approved by \`${e.nonMaintainerApproval}\`, not a maintainer`);
    else expect(body).not.toContain('not a maintainer: it does not count');

    if (e.index)
      expect(body).toContain(
        `Index.md says **${e.index[0]}** cheat sheets, but master has ${e.index[0]} and this pull request adds 1, so the regenerated index says ${e.index[1]}.`,
      );
    else expect(body).not.toContain('Index.md says');

    for (const s of e.newSheets ?? [])
      expect(body).toMatch(new RegExp(`${s} \\(new\\): \\d+ words`));
    for (const x of e.removed ?? []) expect(body).toContain(x);
    if (!e.removed) expect(body).not.toContain('Removed by this pull request');
    for (const url of e.stale ?? []) expect(body).toContain(`| \`${url}\` | new | STALE |`);
    if (!e.stale) expect(body).not.toContain('| STALE |');
  });
});

describe('replay: the round answers that blocked before #161', () => {
  it('3056 round 13: RFC links are read as .txt sections, and "the page does not say it" for both does not block', async () => {
    const { r, fetched, body } = await run(
      '3056-41b6323',
      neutral((url) => (new URL(url).hostname === 'www.rfc-editor.org' ? 'UNSUPPORTED' : 'OK')),
    );
    expect(fetched).toContain('https://www.rfc-editor.org/rfc/rfc9520.txt');
    expect(fetched).not.toContain('https://www.rfc-editor.org/rfc/rfc9520.html');
    // Two UNSUPPORTED on one host are one note for the operator, not two blockers.
    expect(body).not.toMatch(/\*\*BLOCKER\*\*/);
    expect(body).toMatch(/all 3 links on +`` www\.rfc-editor\.org `` +came back UNSUPPORTED/);
    expect(body).toContain(
      '| `https://www.rfc-editor.org/rfc/rfc9520.html` | new | verify manually |',
    );
    // The CI failure alone keeps REQUEST_CHANGES.
    expect(r.rows[0]).toMatchObject({ verdict: 'REQUEST_CHANGES' });
  });

  it('3009 round 3: the NIST PDF is downloaded once and its text reaches the auditor', async () => {
    const { r, fetched } = await run('3009-f407ba2');
    const pdf = 'https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-190.pdf';
    expect(fetched.filter((u) => u.split('#')[0] === pdf)).toHaveLength(1);
    const auditor = r.models.calls.find((c) => c.role === 'link-auditor')?.req.user ?? '';
    expect(auditor).toContain('Stale images in registries');
  });

  it('2982 round 8: the hub sheet reads three index files for the duplication checker', async () => {
    const { r } = await run('2982-c74dea9');
    expect(r.broker.reads.filter((x) => x.resource === 'repo_index').map((x) => x.index)).toEqual([
      'IndexTopTen.md',
      'IndexProactiveControls.md',
      'IndexASVS.md',
    ]);
  });
});
