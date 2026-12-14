import { z } from 'zod';
import {
  BrokerReadResponse,
  HistoryResponse,
  SELF_IMPROVEMENT_BRANCH_PREFIX,
  SELF_IMPROVEMENT_REPO,
  type HistoryEntry,
  type HistoryRequest,
} from '@custodes/schema';

/** The broker service binding (only `fetch` is used); the agent passes its signing broker. */
export interface BrokerFetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/** A failure the run reports by code only (never GitHub or broker text). */
export class SelfImprovementError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'SelfImprovementError';
  }
}

/** One thing a person (or bot) did on a thread after a proposal: a timeline event or a comment. */
export interface OutcomeEvent {
  /** GitHub's id of the timeline event or comment, as a decimal string. */
  id: string;
  /** The comment's or review's `html_url`, when GitHub gives one. */
  url: string | null;
  /** Timeline `event` (labeled, closed, reopened, ...) or `comment`. */
  kind: string;
  actor: string | null;
  /** Set by GitHub (OWNER, MEMBER, ...) on comments and reviews. */
  association: string | null;
  at: string | null;
  label: string | null;
  /** A review's state (APPROVED, CHANGES_REQUESTED, ...). */
  state: string | null;
  /** Comment or review text: untrusted. */
  body: string | null;
}

const Login = z.looseObject({ login: z.string() }).nullable().optional();
const TimelineItem = z.looseObject({
  id: z.number().int().optional(),
  event: z.string().optional(),
  actor: Login,
  user: Login,
  created_at: z.string().optional(),
  submitted_at: z.string().nullable().optional(),
  label: z.looseObject({ name: z.string() }).optional(),
  state: z.string().optional(),
  body: z.string().nullable().optional(),
  author_association: z.string().optional(),
  html_url: z.string().optional(),
});
const PullItem = z.looseObject({
  head: z
    .looseObject({
      ref: z.string(),
      repo: z.looseObject({ full_name: z.string() }).nullable().optional(),
    })
    .optional(),
});
const HistoryDenial = z.object({ ok: z.literal(false), code: z.string().regex(/^[a-z_]{1,40}$/) });

/** The issue itself (title, body, author), for the thread as it was before a proposal. */
const IssueItem = z.looseObject({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().optional(),
  user: Login,
  created_at: z.string(),
});

/** An issue or pull request's opening post: untrusted text. */
export interface ThreadIssue {
  number: number;
  title: string;
  body: string;
  author: string | null;
  createdAt: string;
}

/** The broker's `contents` answer (#133): one UTF-8 text file. */
const ContentsText = z.looseObject({ path: z.string(), sha: z.string(), text: z.string() });

/** History pages read per run at most: 10 × HISTORY_PAGE entries. */
const MAX_HISTORY_PAGES = 10;
/**
 * Timeline pages (of 100) read per thread. The timeline carries the comments too (`commented`), so
 * a long thread is followed past its oldest 100 events; the outcome is rarely later than this.
 */
const MAX_TIMELINE_PAGES = 5;
/** Open pull request pages (of 100) of mackowski/custodes read for the open-PR check. */
const MAX_PULL_PAGES = 3;

/**
 * An agent's trailer (packages/github trailers): a comment carrying it was written by a Custodes
 * agent, not a person, so it is no outcome. Checked on the full body, before any clipping.
 */
const AGENT_TRAILER = /Custodes-Agent:/i;

/**
 * self-improvement's client of the broker (#133): `/v1/history` for what the other agents proposed,
 * and `/v1/read` for outcomes (`timeline`, comments included), the opening post (`issue`), the open pull requests of
 * mackowski/custodes (`pulls`) and its files (`contents`). The agent holds no credential (invariant 1); the broker checks every read against
 * the read policy.
 */
export class SelfImprovementBrokerClient {
  constructor(
    private readonly broker: BrokerFetcher,
    private readonly agentId: string,
    private readonly runId: string,
  ) {}

  private async post(path: string, body: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.broker.fetch(`https://broker.internal${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new SelfImprovementError('broker_unreachable');
    }
    try {
      return await res.json<unknown>();
    } catch {
      throw new SelfImprovementError('broker_invalid_response');
    }
  }

  /**
   * The broker's audit records and approval requests of agent `target` in `[since, until)`, in
   * pages. The broker admits the read only when this agent's read policy lists `target` under
   * `history`; a missing grant answers null (the agent is skipped), any other refusal throws.
   */
  async history(target: string, since: string, until: string): Promise<HistoryEntry[] | null> {
    const out: HistoryEntry[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
      const req: HistoryRequest = {
        agentId: target,
        since,
        until,
        ...(cursor !== undefined ? { cursor } : {}),
      };
      const raw = await this.post('/v1/history', req);
      // Refusals are 400/403 with `{ ok: false, code, reason }`; the code is an enum word.
      const denied = HistoryDenial.safeParse(raw);
      if (denied.success) {
        if (denied.data.code === 'policy_denied') return null;
        throw new SelfImprovementError(`history_${denied.data.code}`);
      }
      const parsed = HistoryResponse.safeParse(raw);
      if (!parsed.success) throw new SelfImprovementError('history_invalid');
      out.push(...parsed.data.entries);
      cursor = parsed.data.nextCursor;
      if (cursor === undefined) return out;
    }
    return out;
  }

  /** One `/v1/read`; null for GitHub's 404 (a missing file), a coded error for anything else. */
  private async read(req: Record<string, unknown>): Promise<unknown> {
    const raw = await this.post('/v1/read', { agentId: this.agentId, runId: this.runId, ...req });
    const parsed = BrokerReadResponse.safeParse(raw);
    if (!parsed.success) throw new SelfImprovementError('read_invalid');
    if (parsed.data.ok) return parsed.data.data;
    if (parsed.data.code === 'github_error' && parsed.data.status === 404) return null;
    throw new SelfImprovementError(`read_${String(req['resource'])}_${parsed.data.code}`);
  }

  async timeline(repo: string, number: number): Promise<OutcomeEvent[]> {
    const out: OutcomeEvent[] = [];
    for (let page = 1; page <= MAX_TIMELINE_PAGES; page++) {
      const data = await this.read({
        repo,
        resource: 'timeline',
        number,
        query: { per_page: 100, page },
      });
      const items = z.array(TimelineItem).safeParse(data ?? []);
      if (!items.success) throw new SelfImprovementError('read_timeline_invalid');
      for (const t of items.data) {
        if (t.id === undefined) continue;
        // Another agent's comment, whoever posted it, is not a person's outcome (review round 1).
        if (typeof t.body === 'string' && AGENT_TRAILER.test(t.body)) continue;
        out.push({
          id: String(t.id),
          url: t.html_url ?? null,
          kind: t.event === 'commented' ? 'comment' : (t.event ?? 'unknown'),
          actor: t.actor?.login ?? t.user?.login ?? null,
          association: t.author_association ?? null,
          at: t.created_at ?? t.submitted_at ?? null,
          label: t.label?.name ?? null,
          state: t.state ?? null,
          body: t.body ?? null,
        });
      }
      if (items.data.length < 100) break;
    }
    return out;
  }

  /**
   * The issue's (or pull request's) title, body and author as they are now: what the agent was
   * shown, minus later edits (shortcut: GitHub keeps no body history the read can reach).
   */
  async issue(repo: string, number: number): Promise<ThreadIssue | null> {
    const data = await this.read({ repo, resource: 'issue', number, query: {} });
    if (data === null) return null;
    const i = IssueItem.safeParse(data);
    if (!i.success || i.data.number !== number)
      throw new SelfImprovementError('read_issue_invalid');
    return {
      number,
      title: i.data.title,
      body: i.data.body ?? '',
      author: i.data.user?.login ?? null,
      createdAt: i.data.created_at,
    };
  }

  /**
   * How many self-improvement pull requests are open on mackowski/custodes: head branch under the
   * agent's prefix, in the repository itself (a fork's branch of the same name is not counted).
   * More open pull requests than the pages read is an error, not a guess.
   */
  async openAgentPulls(): Promise<number> {
    let n = 0;
    for (let page = 1; page <= MAX_PULL_PAGES; page++) {
      const data = await this.read({
        repo: SELF_IMPROVEMENT_REPO,
        resource: 'pulls',
        query: { state: 'open', per_page: 100, page },
      });
      const items = z.array(PullItem).safeParse(data ?? []);
      if (!items.success) throw new SelfImprovementError('read_pulls_invalid');
      for (const p of items.data)
        if (
          p.head?.ref.startsWith(SELF_IMPROVEMENT_BRANCH_PREFIX) === true &&
          p.head.repo?.full_name === SELF_IMPROVEMENT_REPO
        )
          n++;
      if (items.data.length < 100) return n;
    }
    throw new SelfImprovementError('read_pulls_too_many');
  }

  /**
   * A text file of mackowski/custodes on its default branch, or null when it does not exist. The
   * broker serves `{ path, sha, text }` and only for paths `contentsPathAllowed` accepts.
   */
  async file(path: string): Promise<string | null> {
    const data = await this.read({ repo: SELF_IMPROVEMENT_REPO, resource: 'contents', path });
    if (data === null) return null;
    const f = ContentsText.safeParse(data);
    if (!f.success || f.data.path !== path) throw new SelfImprovementError('read_contents_invalid');
    return f.data.text;
  }
}
