import { z } from 'zod';
import {
  BrokerReadResponse,
  HistoryResponse,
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
});
const CommentItem = z.looseObject({
  id: z.number().int(),
  user: Login,
  created_at: z.string(),
  body: z.string().nullable().optional(),
  author_association: z.string().optional(),
});
const HistoryDenial = z.object({ ok: z.literal(false), code: z.string().regex(/^[a-z_]{1,40}$/) });

/** The broker's `contents` answer (#133): one UTF-8 text file. */
const ContentsText = z.looseObject({ path: z.string(), sha: z.string(), text: z.string() });

/** History pages read per run at most: 10 × HISTORY_PAGE entries. */
const MAX_HISTORY_PAGES = 10;
/** Timeline pages (of 100) read per thread: the outcome of a proposal is rarely later than that. */
const MAX_TIMELINE_PAGES = 3;

/**
 * self-improvement's client of the broker (#133): `/v1/history` for what the other agents proposed,
 * and `/v1/read` for outcomes (`timeline`, `comments`) and for files of mackowski/custodes
 * (`contents`). The agent holds no credential (invariant 1); the broker checks every read against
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
        out.push({
          id: String(t.id),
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

  async comments(repo: string, number: number): Promise<OutcomeEvent[]> {
    const data = await this.read({ repo, resource: 'comments', number, query: { per_page: 100 } });
    const items = z.array(CommentItem).safeParse(data ?? []);
    if (!items.success) throw new SelfImprovementError('read_comments_invalid');
    return items.data.map((c) => ({
      id: String(c.id),
      kind: 'comment',
      actor: c.user?.login ?? null,
      association: c.author_association ?? null,
      at: c.created_at,
      label: null,
      state: null,
      body: c.body ?? null,
    }));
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
