/**
 * Serves a recorded OWASP pull request (#161, `scripts/snapshot-pr.ts`) to cheatsheet-review tests:
 * the GitHub answers a fake broker returns, and the external pages behind `fetchImpl` and
 * `toMarkdown`. Pure data; no network.
 */
import type { FailedJobLog } from '@custodes/schema';
import type { ToMarkdown } from '../../src/agents/cheatsheet-review/links.js';
import type { PublicPull, PullFile } from '../../src/agents/triage/github.js';

export interface RecordedPage {
  status: number;
  contentType: string;
  text: string;
  truncated: boolean;
}

export interface RecordedRun {
  id: number;
  workflow_id: number;
  name: string;
  event: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  head_sha: string;
  created_at: string;
  run_attempt: number;
}

export interface PrFixture {
  repo: string;
  number: number;
  sha: string;
  master: string;
  asof: string;
  note: string;
  pull: PublicPull;
  files: PullFile[];
  /** Changed cheat sheets at the head, as text. */
  atRef: Record<string, string>;
  comments: unknown[];
  reviews: unknown[];
  reviewComments: unknown[];
  runs: RecordedRun[];
  /** What the broker's `pull_failed_logs` returned at the head (recorded with its own excerpt). */
  failedLogs: FailedJobLog[];
  /** `cheatsheets/` on master when the review ran. */
  cheatsheets: { name: string; type: string }[];
  /** Sheets the head links to, as text on master. */
  related: Record<string, string>;
  /** Root index files on master, as text (only for hub sheets and Index.md edits). */
  indexes: Record<string, string>;
  issues: Record<string, unknown>;
  /** External pages by URL without its #fragment, plus the adapter twins (NVD API, RFC .txt). */
  pages: Record<string, RecordedPage>;
}

const PDF_MARK = '%PDF-fixture ';

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

/**
 * `fetchImpl` over the recorded pages. Unknown URLs answer 503 (unreachable, "verify manually", never a blocker), and `fetched` shows which pages
 * the agent asked for (`fetched`). A PDF answers with a marker body that `fixtureToMarkdown` maps
 * back to the recorded text, standing in for Workers AI's conversion.
 */
export function fixtureFetch(f: PrFixture, fetched: string[] = []): typeof fetch {
  return (input) => {
    const url = urlOf(input);
    fetched.push(url);
    const page = f.pages[url.split('#')[0] ?? url];
    if (!page) return Promise.resolve(new Response('not recorded', { status: 503 }));
    const body =
      page.contentType === 'application/pdf' ? `${PDF_MARK}${url.split('#')[0]}` : page.text;
    return Promise.resolve(
      new Response(body, {
        status: page.status || 502,
        headers: { 'content-type': page.contentType || 'text/plain' },
      }),
    );
  };
}

/** `toMarkdown` for the PDFs `fixtureFetch` served: the recorded `pdftotext` output. */
export function fixtureToMarkdown(f: PrFixture): ToMarkdown {
  return async (_name, blob) => {
    const head = await blob.text();
    const page = head.startsWith(PDF_MARK) ? f.pages[head.slice(PDF_MARK.length)] : undefined;
    return page ? { format: 'markdown', data: page.text } : { format: 'error', error: 'unknown' };
  };
}

/** The head text of one changed sheet; throws on a path the fixture does not hold. */
export function headText(f: PrFixture, path: string): string {
  const t = f.atRef[path];
  if (t === undefined) throw new Error(`fixture #${f.number} has no head text for ${path}`);
  return t;
}

const b64 = (s: string): string => {
  let bin = '';
  for (const byte of new TextEncoder().encode(s)) bin += String.fromCharCode(byte);
  return btoa(bin);
};

/**
 * The broker's `/v1/read` over a recording, for the paid replay (`scripts/eval-review-replay.ts`):
 * the pull request reopened as it was at its head. Acts and approvals are refused; nothing is
 * posted anywhere.
 */
export function fixtureBroker(f: PrFixture): {
  fetch(input: string, init?: RequestInit): Promise<Response>;
} {
  const file = (text: string | undefined) =>
    text === undefined ? undefined : { type: 'file', encoding: 'base64', content: b64(text) };
  return {
    fetch: (input, init) => {
      const notFound = Response.json({
        ok: false,
        code: 'github_error',
        reason: 'nf',
        status: 404,
      });
      if (!input.endsWith('/v1/read'))
        return Promise.resolve(
          Response.json({ ok: false, code: 'policy_denied', reason: 'replay' }),
        );
      const r = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        resource: string;
        number?: number;
        path?: string;
        file?: string;
        index?: string;
        query?: { page?: number };
      };
      const later = (r.query?.page ?? 1) > 1;
      const data: Record<string, unknown> = {
        pull: { ...f.pull, state: 'open' },
        pull_files: later ? [] : f.files,
        pull_file_at_ref: file(f.atRef[r.path ?? '']),
        cheatsheets: f.cheatsheets,
        cheatsheet: file(f.related[r.file ?? '']),
        issue: f.issues[String(r.number)],
        comments: later ? [] : f.comments,
        pull_reviews: later ? [] : f.reviews,
        pull_review_comments: later ? [] : f.reviewComments,
        pull_runs: { total_count: f.runs.length, workflow_runs: f.runs },
        pull_failed_logs: { jobs: f.failedLogs },
        repo_index: file(f.indexes[r.index ?? '']),
      };
      const out = data[r.resource];
      return Promise.resolve(out === undefined ? notFound : Response.json({ ok: true, data: out }));
    },
  };
}
