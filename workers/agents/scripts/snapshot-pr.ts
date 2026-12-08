/**
 * Records a real OWASP/CheatSheetSeries pull request, as it stood at one head commit, into a test
 * fixture for cheatsheet-review (#161). Operator tooling, never deployed and never run by an agent:
 * GitHub reads go through the operator's own `gh` login (read-only API calls; prefix
 * `GH_TOKEN=$(gh auth token --user mackowski)`), external pages are fetched anonymously.
 *
 * The fixture holds the GitHub answers in the shapes the broker's `/v1/read` returns, so tests can
 * serve them from a fake broker, plus the external pages the PR cites, so `fetchImpl` can serve them.
 * Comments and reviews are cut at `asof`, the moment the review was run, so nothing later leaks in.
 *
 * Usage: node workers/agents/scripts/snapshot-pr.ts [<pr>...]   (default: every manifest entry)
 * Writes workers/agents/test/fixtures/cheatsheet-review/<pr>-<sha7>.json.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
// A dev script: the broker's own selection and excerpt, without making the agents depend on the adapter.
import { latestFailedRuns, logExcerpt } from '../../../packages/github/src/read.js';
import { RepoIndexFile, type FailedJobLog } from '@custodes/schema';
import { HUB_LINKS, relatedSheets, sheetLinks } from '../src/agents/cheatsheet-review/input.js';
import {
  fetchable,
  MAX_BYTES,
  PDF_MAX_BYTES,
  readBytes,
} from '../src/agents/cheatsheet-review/links.js';

const REPO = 'OWASP/CheatSheetSeries';
const DIR = new URL('../test/fixtures/cheatsheet-review/', import.meta.url);
/** Plain text and PDFs: enough for section selection in long RFCs and `.txt` docs. */
const PAGE_CHARS = 120_000;
/** HTML: the audit reads at most 40 000 characters of text a page, so more markup is dead weight. */
const HTML_CHARS = 40_000;
/** HTML with a deprecation banner, kept up to the banner however deep (MASTG: past 300 000). */
const BANNER_HTML_CHARS = 600_000;
/** PDFs as text: NIST SP 800-190 is ~160 000 characters and its cited sections sit past 120 000. */
const PDF_CHARS = 200_000;
const MAX_LINKED_SHEETS = 2;
const MAX_PAGES = 15;

interface Entry {
  pr: number;
  /** Head commit reviewed (short sha is fine); omitted: the last commit before `asof`. */
  sha?: string;
  /**
   * Upper bound (ISO) for picking the head when `sha` is omitted. The cut for comments and reviews
   * is the first post by the operator after the head commit (the round's own result), minus 1 s.
   */
  asof?: string;
  note: string;
}

interface Page {
  status: number;
  contentType: string;
  /** Page text; for a PDF, the `pdftotext` output standing in for Workers AI `toMarkdown`. */
  text: string;
  truncated: boolean;
}

const gh = (path: string): unknown =>
  JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 << 20 }));
const ghPaged = (path: string): unknown[] =>
  (
    JSON.parse(
      execFileSync('gh', ['api', '--paginate', '--slurp', path], {
        encoding: 'utf8',
        maxBuffer: 64 << 20,
      }),
    ) as unknown[][]
  ).flat();
const ghRaw = (path: string): string =>
  execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 << 20 });

const before = (asof: string) => (x: { created_at?: string; submitted_at?: string }) =>
  (x.submitted_at ?? x.created_at ?? '') <= asof;

function headAt(pr: number, entry: Entry): string {
  if (entry.sha) return (gh(`repos/${REPO}/commits/${entry.sha}`) as { sha: string }).sha;
  const commits = ghPaged(`repos/${REPO}/pulls/${pr}/commits?per_page=100`) as {
    sha: string;
    commit: { committer: { date: string } };
  }[];
  const bound = entry.asof ?? new Date().toISOString();
  const last = commits.filter((c) => c.commit.committer.date <= bound).at(-1);
  if (!last) throw new Error(`#${pr}: no commit before ${bound}`);
  return last.sha;
}

/** The newest commit on the default branch at `asof`: what "master" was when the review ran. */
function masterAt(asof: string): string {
  const [c] = gh(`repos/${REPO}/commits?sha=master&until=${asof}&per_page=1`) as { sha: string }[];
  if (!c) throw new Error(`no master commit before ${asof}`);
  return c.sha;
}

function fileAt(path: string, ref: string): unknown {
  try {
    return gh(
      `repos/${REPO}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`,
    );
  } catch {
    return null;
  }
}

const decode = (f: unknown): string => {
  const c = (f as { content?: string } | null)?.content;
  return c ? Buffer.from(c, 'base64').toString('utf8') : '';
};

/** What the broker's `pull_failed_logs` returns for these runs (same selection, same excerpt). */
function failedLogs(
  runs: {
    id: number;
    workflow_id: number;
    name: string;
    conclusion: string | null;
    created_at: unknown;
  }[],
) {
  const out: FailedJobLog[] = [];
  for (const run of latestFailedRuns(
    runs.map((r) => ({ ...r, created_at: String(r.created_at) })),
  )) {
    const jobs = (
      gh(`repos/${REPO}/actions/runs/${run.id}/jobs`) as {
        jobs: {
          id: number;
          name: string;
          conclusion: string;
          html_url: string;
          steps?: { name: string; conclusion: string }[];
        }[];
      }
    ).jobs;
    for (const job of jobs.filter((j) => j.conclusion === 'failure')) {
      if (out.length >= 2) return out;
      let excerpt: string | null;
      try {
        excerpt = logExcerpt(ghRaw(`repos/${REPO}/actions/jobs/${job.id}/logs`));
      } catch {
        excerpt = null;
      }
      out.push({
        runId: run.id,
        workflowId: run.workflow_id,
        workflow: run.name ?? '',
        job: job.name,
        step: job.steps?.find((s) => s.conclusion === 'failure')?.name ?? null,
        url: job.html_url,
        excerpt,
      });
    }
  }
  return out;
}

/** External links on added lines, as the link audit would see them. */
function addedLinks(files: { patch?: string }[]): string[] {
  const urls = new Set<string>();
  for (const f of files)
    for (const line of (f.patch ?? '').split('\n'))
      if (line.startsWith('+'))
        for (const m of line.matchAll(/https:\/\/[^\s)<>\]"'`]+/g))
          urls.add(m[0].replace(/[.,;:]+$/, ''));
  return [...urls].slice(0, MAX_PAGES);
}

/**
 * GET with the agent's host rule on every hop (`fetchable`: https, a public DNS name, not ours), so
 * a link in a recorded pull request cannot pull a page from the operator's network into a public
 * fixture (security review of #184, finding 5). Any status is kept, with its body, as recorded.
 */
async function get(url: string): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    if (!fetchable(current)) throw new Error(`not fetched (host or scheme): ${current}`);
    const res = await fetch(current, {
      redirect: 'manual',
      headers: { 'user-agent': 'custodes-fixture-recorder' },
      signal: AbortSignal.timeout(20_000),
    });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!next) return res;
    await res.body?.cancel();
    current = new URL(next, current).toString();
  }
  throw new Error('too many redirects');
}

async function page(url: string): Promise<Page> {
  try {
    const res = await get(url);
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
    let text: string;
    // The agent's caps (10 MiB for a PDF, 2 MB otherwise). pdftotext parses a file any PR author can
    // link, on the operator's machine: accepted by the operator 2026-12-03 within this cap.
    if (contentType === 'application/pdf') {
      const pdf = await readBytes(res, PDF_MAX_BYTES);
      // stdin to stdout: the downloaded bytes never touch the disk.
      text = pdf.over
        ? 'PDF over 10 MiB, not converted'
        : execFileSync('pdftotext', ['-', '-'], {
            input: Buffer.from(pdf.bytes),
            encoding: 'utf8',
            maxBuffer: 64 << 20,
            timeout: 30_000,
          });
    } else {
      // Script and style bodies never reach the auditor (`stripMarkup`); the tags stay, so a
      // JavaScript shell still looks like one.
      text = slimHtml(new TextDecoder().decode((await readBytes(res, MAX_BYTES)).bytes));
    }
    // A deprecation or supersession banner can sit deep in a page (OWASP MAS puts it after its
    // menus): keep such a page whole, so the outdated-source check sees what the agent sees.
    const banner = /Deprecated Test|is deprecated|superseded by|withdrawn|Obsoleted by/i.test(text);
    const cap =
      contentType === 'text/html'
        ? banner
          ? BANNER_HTML_CHARS
          : HTML_CHARS
        : contentType === 'application/pdf'
          ? PDF_CHARS
          : PAGE_CHARS;
    return {
      status: res.status,
      contentType,
      text: text.slice(0, cap),
      truncated: text.length > cap,
    };
  } catch (e) {
    return { status: 0, contentType: '', text: (e as Error).message, truncated: false };
  }
}

/**
 * Keeps what the link audit reads from HTML: text, the title, and the `id`/`name` anchors. Script
 * and style bodies, SVG, comments and every other attribute go; the script tags themselves stay so
 * a JavaScript shell still looks like one.
 */
/** Repeats until nothing changes, so a comment split around another one cannot reassemble. */
function withoutComments(html: string): string {
  let out = html;
  for (let before = ''; before !== out;) {
    before = out;
    out = out.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  }
  return out;
}

function slimHtml(html: string): string {
  return withoutComments(html)
    .replace(/(<(script|style)\b)[^>]*>[\s\S]*?(<\/\2>)/gi, '$1>$3')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, '')
    .replace(/<([a-zA-Z][\w-]*)\b([^>]*)>/g, (_m, tag: string, attrs: string) => {
      const keep = [...attrs.matchAll(/\s(id|name)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi)]
        .map((a) => ` ${a[1]}=${a[2]}`)
        .join('');
      return `<${tag}${keep}>`;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

/** The fields of a comment, review or review comment that the agent reads. */
function slimPost(p: Record<string, unknown>): Record<string, unknown> {
  const user = p['user'] as { login: string; type: string } | null;
  const keep = [
    'id',
    'body',
    'author_association',
    'state',
    'commit_id',
    'original_commit_id',
    'path',
    'line',
    'original_line',
    'start_line',
    'side',
    'in_reply_to_id',
    'pull_request_review_id',
    'created_at',
    'updated_at',
    'submitted_at',
    'html_url',
  ];
  const out: Record<string, unknown> = {
    user: user ? { login: user.login, type: user.type } : null,
  };
  for (const k of keep) if (p[k] !== undefined) out[k] = p[k];
  return out;
}

/**
 * The machine-readable twins the link audit's host adapters will read (#161 items 7, 23), recorded
 * next to the page itself so tests can serve both.
 */
function adapterTargets(doc: string): string[] {
  const cve =
    /^https:\/\/(?:nvd\.nist\.gov\/vuln\/detail\/|www\.cve\.org\/CVERecord\?id=)(CVE-\d{4}-\d+)/i.exec(
      doc,
    );
  if (cve) {
    const id = (cve[1] ?? '').toUpperCase();
    return [
      `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${id}`,
      `https://cveawg.mitre.org/api/cve/${id}`,
    ];
  }
  const rfc = /^https:\/\/www\.rfc-editor\.org\/rfc\/(rfc\d+)(?:\.html)?$/.exec(doc);
  if (rfc) return [`https://www.rfc-editor.org/rfc/${rfc[1]}.txt`];
  return [];
}

/** Internal links to other sheets in a text: `Foo_Cheat_Sheet.md` file names. */
const linkedSheets = (text: string): string[] => [
  ...new Set([...text.matchAll(/([A-Za-z0-9_-]+_Cheat_Sheet\.md)/g)].map((m) => m[1] ?? '')),
];

const OPERATOR = 'mackowski';

/**
 * GitHub returns a review's state today; a review dismissed after `asof` was still in force then.
 * Puts back the state it had, from the `review_dismissed` timeline events.
 */
function asOfState(
  pr: number,
  asof: string,
  reviews: Record<string, unknown>[],
): Record<string, unknown>[] {
  const later = new Map<number, string>();
  for (const e of ghPaged(`repos/${REPO}/issues/${pr}/timeline?per_page=100`) as {
    event: string;
    created_at: string;
    dismissed_review?: { review_id: number; state: string };
  }[])
    if (e.event === 'review_dismissed' && e.dismissed_review && e.created_at > asof)
      later.set(e.dismissed_review.review_id, e.dismissed_review.state.toUpperCase());
  return reviews.map((r) => {
    const was = later.get(r['id'] as number);
    return was && r['state'] === 'DISMISSED' ? { ...r, state: was } : r;
  });
}

/** The pull request fields the agent reads (`PublicPull`), at the reviewed head. */
function trimPull(pull: Record<string, unknown>, sha: string): Record<string, unknown> {
  const user = pull['user'] as { login: string; type: string };
  const base = pull['base'] as { sha: string; ref: string };
  return {
    number: pull['number'],
    title: pull['title'],
    body: pull['body'],
    html_url: pull['html_url'],
    state: pull['state'],
    draft: pull['draft'],
    user: { login: user.login, type: user.type },
    author_association: pull['author_association'],
    labels: (pull['labels'] as { name: string }[]).map((l) => ({ name: l.name })),
    created_at: pull['created_at'],
    updated_at: pull['updated_at'],
    head: { sha },
    base: { sha: base.sha, ref: base.ref },
  };
}

/** The moment the round's review ran: just before the operator's first post after the head commit. */
function reviewMoment(pr: number, sha: string): string {
  const committed = (
    gh(`repos/${REPO}/commits/${sha}`) as { commit: { committer: { date: string } } }
  ).commit.committer.date;
  const posts = [
    ...(
      ghPaged(`repos/${REPO}/issues/${pr}/comments?per_page=100`) as {
        user: { login: string };
        created_at: string;
      }[]
    ).map((c) => ({ login: c.user.login, at: c.created_at })),
    ...(
      ghPaged(`repos/${REPO}/pulls/${pr}/reviews?per_page=100`) as {
        user: { login: string } | null;
        submitted_at?: string;
      }[]
    ).map((r) => ({ login: r.user?.login ?? '', at: r.submitted_at ?? '' })),
  ]
    .filter((p) => p.login === OPERATOR && p.at > committed)
    .map((p) => p.at)
    .sort();
  const first = posts[0];
  return first ? new Date(Date.parse(first) - 1000).toISOString() : new Date().toISOString();
}

async function record(entry: Entry): Promise<void> {
  const { pr } = entry;
  const sha = headAt(pr, entry);
  const asof = reviewMoment(pr, sha);
  const master = masterAt(asof);
  const pull = gh(`repos/${REPO}/pulls/${pr}`) as Record<string, unknown> & {
    base: { sha: string };
    head: { sha: string };
  };
  // The files as they were at the reviewed head: compare against the merge base when the PR moved on.
  const files =
    pull.head.sha === sha
      ? ghPaged(`repos/${REPO}/pulls/${pr}/files?per_page=100`)
      : (gh(`repos/${REPO}/compare/${pull.base.sha}...${sha}`) as { files: unknown[] }).files;
  const fileList = files as { filename: string; status: string; patch?: string }[];
  const atRef: Record<string, unknown> = {};
  for (const f of fileList)
    if (/^cheatsheets(_draft)?\/.+\.md$/.test(f.filename) && f.status !== 'removed')
      atRef[f.filename] = fileAt(f.filename, sha);
  const comments = (ghPaged(`repos/${REPO}/issues/${pr}/comments?per_page=100`) as never[]).filter(
    before(asof),
  );
  // PENDING: the operator's own unsubmitted draft and its inline comments, visible only to their
  // token; never into a public fixture (eleventh and twelfth security reviews of #184).
  const allReviews = ghPaged(`repos/${REPO}/pulls/${pr}/reviews?per_page=100`) as Record<
    string,
    unknown
  >[];
  const pending = new Set(allReviews.filter((r) => r['state'] === 'PENDING').map((r) => r['id']));
  const reviews = asOfState(
    pr,
    asof,
    allReviews.filter((r) => r['state'] !== 'PENDING').filter(before(asof)),
  );
  const reviewComments = (
    ghPaged(`repos/${REPO}/pulls/${pr}/comments?per_page=100`) as Record<string, unknown>[]
  )
    .filter((c) => !pending.has(c['pull_request_review_id']))
    .filter(before(asof)) as never[];
  const runs = (
    gh(`repos/${REPO}/actions/runs?head_sha=${sha}&per_page=100`) as {
      workflow_runs: Record<string, unknown>[];
    }
  ).workflow_runs.map((r) => ({
    id: r['id'] as number,
    workflow_id: r['workflow_id'] as number,
    name: r['name'] as string,
    event: r['event'],
    status: r['status'],
    conclusion: r['conclusion'] as string | null,
    html_url: r['html_url'],
    head_sha: r['head_sha'],
    created_at: r['created_at'],
    run_attempt: r['run_attempt'],
  }));
  const cheatsheets = gh(`repos/${REPO}/contents/cheatsheets?ref=${master}`) as {
    name: string;
    type: string;
  }[];
  const headTexts = Object.values(atRef).map(decode).join('\n');
  const linked = linkedSheets(headTexts);
  const related: Record<string, string> = {};
  // The sheets the head links to, and the two the agent reads as related by name (#161 replay).
  const byName = relatedSheets(
    Object.keys(atRef),
    cheatsheets.map((c) => c.name),
  );
  for (const name of [...new Set([...linked.slice(0, MAX_LINKED_SHEETS), ...byName])])
    related[name] = decode(fileAt(`cheatsheets/${name}`, master));
  // Index files are large; keep them only for a hub sheet, by the agent's own rule and file list
  // (lean review of #184: the recorder had its own copies).
  const needsIndexes = Object.values(atRef).some((t) => sheetLinks(decode(t)).size >= HUB_LINKS);
  const indexes: Record<string, string> = {};
  if (needsIndexes)
    for (const name of RepoIndexFile.options) indexes[name] = decode(fileAt(name, master));
  const issueNumbers = [
    ...new Set(
      [...((pull['body'] as string | null) ?? '').matchAll(/(?:#|issues\/)(\d{3,5})\b/g)].map((m) =>
        Number(m[1]),
      ),
    ),
  ].filter((n) => n !== pr);
  const issues: Record<number, unknown> = {};
  for (const n of issueNumbers.slice(0, 3)) {
    try {
      issues[n] = gh(`repos/${REPO}/issues/${n}`);
    } catch {
      /* not an issue in this repo */
    }
  }
  // One copy per document: links that differ only in their #fragment share it.
  const pages: Record<string, Page> = {};
  for (const url of addedLinks(fileList)) {
    const doc = url.split('#')[0] ?? url;
    pages[doc] ??= await page(doc);
    for (const twin of adapterTargets(doc)) pages[twin] ??= await page(twin);
  }

  const fixture = {
    repo: REPO,
    number: pr,
    sha,
    master,
    asof,
    note: entry.note,
    recordedAt: new Date().toISOString(),
    pull: trimPull(pull, sha),
    files,
    atRef: Object.fromEntries(Object.entries(atRef).map(([k, v]) => [k, decode(v)])),
    comments: comments.map(slimPost),
    reviews: reviews.map(slimPost),
    reviewComments: reviewComments.map(slimPost),
    runs,
    failedLogs: failedLogs(runs),
    cheatsheets: cheatsheets.map((c) => ({ name: c.name, type: c.type })),
    related,
    indexes,
    issues,
    pages,
  };
  const out = new URL(`${pr}-${sha.slice(0, 7)}.json`, DIR);
  writeFileSync(out, `${JSON.stringify(fixture, null, 1)}\n`);
  console.log(
    `#${pr} @ ${sha.slice(0, 7)}: ${fileList.length} files, ${Object.keys(pages).length} pages, ${runs.length} runs -> ${out.pathname}`,
  );
}

const manifest = JSON.parse(readFileSync(new URL('manifest.json', DIR), 'utf8')) as Entry[];
const wanted = process.argv.slice(2).map(Number);
for (const entry of manifest.filter((e) => wanted.length === 0 || wanted.includes(e.pr)))
  await record(entry);
