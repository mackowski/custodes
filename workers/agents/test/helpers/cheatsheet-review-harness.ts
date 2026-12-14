/**
 * The cheatsheet-review Durable Object harness: a fake broker, scripted models and `drive()`.
 * Shared by the scenario tests and the replay of recorded OWASP pull requests (#161).
 */
import { env } from 'cloudflare:workers';
import { testKillSwitch, withHaltState } from './halt-state.js';
import { runInDurableObject } from 'cloudflare:test';
import { getAgentByName } from 'agents';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { chat, type Tracer, type Turn } from '@custodes/core';
import type {
  ChatModel,
  ChatRequest,
  MessagesRequest,
  MessagesResponse,
  ReviewModel,
} from '@custodes/llm';
import { BrokerRequest, BundleApprovalAsk, type ApprovalBundle } from '@custodes/schema';
import type { CheatsheetReviewAgent, ReviewOutcome } from '../../src/agents/cheatsheet-review.js';
import type { ToMarkdown } from '../../src/agents/cheatsheet-review/links.js';
import type { SandboxRunner } from '../../src/agents/cheatsheet-review/sandbox.js';
import { scriptedSend } from './deep-model.js';
import type { PublicIssue, PublicPull, PullFile } from '../../src/agents/triage/github.js';
import type { AgentsEnv } from '../../src/env.js';
import { SANDBOX_INSTANCE } from '../../src/instances.js';
import { passSupervisor } from './passing-judge.js';

export const testEnv = env as AgentsEnv;
export const REPO = 'mackowski/custodes-sandbox';
export const LABEL = 'custodes_cheatsheet_review';
export const SHEET = 'cheatsheets/Foo_Cheat_Sheet.md';
export const HEAD = 'a'.repeat(40);
export const PR = 12;
export const MARK = 'INJECTED-7f3a';

export const PATCH = '@@ -1,3 +1,5 @@\n # Foo\n \n+## New section\n+Use X.\n Intro text.';
export const HEAD_TEXT = '# Foo\n\n## New section\nUse X.\nIntro text.\n';

export const labeledBy = (login: string, id = 501) => ({
  id,
  event: 'labeled',
  actor: { login },
  label: { name: LABEL },
});

export interface Scenario {
  pull: Partial<PublicPull>;
  /** What later `pull` reads return (the re-check just before posting), when it differs. */
  pullAfter?: Partial<PublicPull>;
  timeline: unknown[];
  files: PullFile[];
  headText: string;
  issues: Record<number, PublicIssue>;
  /** The broker's answer to every act, or per request. */
  act: unknown;
  actFor?: (req: BrokerRequest) => unknown;
  /** Status and body the broker answers an approval request with. */
  approval?: { status: number; body: unknown };
  /** #91: conversation comments and review summaries the broker returns. */
  comments?: unknown[];
  reviews?: unknown[];
  /** The pull_reviews read fails. */
  reviewsFail?: boolean;
  /** #161: master's `cheatsheets/` listing, for a recorded pull request's internal links. */
  cheatsheets?: { name: string; type: string }[];
  /** #161: workflow runs at the head and the failed jobs' logs (`pull_runs`, `pull_failed_logs`). */
  runs?: unknown[];
  failedLogs?: unknown[];
  /** #161 item 16: inline review comments (`pull_review_comments`). */
  reviewComments?: unknown[];
  /** #161 item 18: root index files on master (`repo_index`); a missing one answers 404. */
  indexes?: Record<string, string>;
  /** #161 replay: head text per path (else `headText`) and master sheets by name (else a stub). */
  atRef?: Record<string, string>;
  related?: Record<string, string>;
}

export const issue = (over: Partial<PublicIssue> = {}): PublicIssue => ({
  number: 4,
  title: 'Proposal',
  html_url: `https://github.com/${REPO}/issues/4`,
  state: 'open',
  user: { login: 'someone' },
  labels: [{ name: 'ACK_OBTAINED' }],
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z',
  comments: 0,
  assignees: [],
  ...over,
});

export const scenario = (over: Partial<Scenario> = {}): Scenario => ({
  pull: {},
  timeline: [labeledBy('mackowski')],
  files: [{ filename: SHEET, status: 'modified', additions: 2, deletions: 0, patch: PATCH }],
  headText: HEAD_TEXT,
  issues: { 4: issue() },
  act: {
    ok: true,
    attestationId: '6a1f6c1e-0b1e-4c5e-9d55-3f1b1e0e7a01',
    githubUrl: `https://github.com/${REPO}/pull/${PR}#pullrequestreview-1`,
  },
  ...over,
});

export const pullOf = (over: Partial<PublicPull> = {}): PublicPull => ({
  number: PR,
  title: 'Add a section',
  body: 'Fixes #4',
  html_url: `https://github.com/${REPO}/pull/${PR}`,
  state: 'open',
  user: { login: 'contributor', type: 'User' },
  labels: [{ name: LABEL }],
  created_at: '2026-10-28T00:00:00Z',
  updated_at: '2026-10-28T00:00:00Z',
  head: { sha: HEAD },
  ...over,
});

export const TOKEN =
  '6a1f6c1e-0b1e-4c5e-9d55-3f1b1e0e7a02.1900000000.SIGNATURE-abcdefghijklmnopqrstuvwxyz012345';
export const CREATED = {
  approval: {
    id: '6a1f6c1e-0b1e-4c5e-9d55-3f1b1e0e7a02',
    agentId: 'cheatsheet-review',
    runId: '6a1f6c1e-0b1e-4c5e-9d55-3f1b1e0e7a03',
    action: { type: 'issue.label.remove', repo: REPO, issue: PR, labels: [LABEL] },
    rationale: 'r',
    createdAt: '2026-10-30T10:00:00.000Z',
    expiresAt: '2026-10-31T10:00:00.000Z',
    status: 'pending',
  },
  token: TOKEN,
};
/** The broker asks for an approval of the review and allows everything else. */
export const needsApproval = (req: BrokerRequest) =>
  req.action.type === 'pr.review.inline'
    ? { ok: false, code: 'approval_required', reason: 'this action needs a human approval' }
    : { ok: true, attestationId: '6a1f6c1e-0b1e-4c5e-9d55-3f1b1e0e7a01' };

export const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

/** A broker that answers reads from the scenario and records every read and act. */
export function fakeBroker(sc: Scenario) {
  const reads: {
    resource: string;
    ref?: string;
    path?: string;
    number?: number;
    index?: string;
    file?: string;
  }[] = [];
  const acts: BrokerRequest[] = [];
  // #161 item 3: a bundle ask is recorded here too, with its first action as `request.action`.
  const approvals: { request: BrokerRequest; rationale: string; bundle?: ApprovalBundle }[] = [];
  let pullReads = 0;
  return {
    reads,
    acts,
    approvals,
    fetch: (url: string, init: RequestInit): Response => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      if (url.endsWith('/v1/act')) {
        const req = BrokerRequest.parse(body); // the real wire schema: an invalid action fails the test
        acts.push(req);
        return Response.json(sc.actFor ? sc.actFor(req) : sc.act);
      }
      if (url === 'https://broker.internal/v1/approvals') {
        approvals.push({
          request: BrokerRequest.parse(body['request']),
          rationale: String(body['rationale']),
        });
        const a = sc.approval ?? { status: 201, body: CREATED };
        return Response.json(a.body, { status: a.status });
      }
      if (url === 'https://broker.internal/v1/approvals/bundle') {
        const ask = BundleApprovalAsk.parse(body); // the real wire schema
        const { bundle, ...rest } = ask.request;
        const first = bundle.actions[0];
        if (!first) throw new Error('empty bundle');
        approvals.push({ request: { ...rest, action: first }, rationale: ask.rationale, bundle });
        const a = sc.approval ?? { status: 201, body: CREATED };
        return Response.json(a.body, { status: a.status });
      }
      expect(url).toBe('https://broker.internal/v1/read');
      const r = body as {
        resource: string;
        ref?: string;
        path?: string;
        number?: number;
        index?: string;
        file?: string;
      };
      reads.push(r);
      const ok = (data: unknown) => Response.json({ ok: true, data });
      switch (r.resource) {
        case 'pull':
          pullReads++;
          return ok(
            pullOf(pullReads > 1 && sc.pullAfter ? { ...sc.pull, ...sc.pullAfter } : sc.pull),
          );
        case 'timeline':
          return ok(sc.timeline);
        case 'pull_files':
          return ok(sc.files);
        case 'pull_file_at_ref':
          return ok({
            type: 'file',
            encoding: 'base64',
            content: b64(sc.atRef?.[r.path ?? ''] ?? sc.headText),
          });
        case 'cheatsheets':
          return ok(
            sc.cheatsheets ?? [
              { name: 'Foo_Cheat_Sheet.md', type: 'file' },
              { name: 'Foo_Bar_Cheat_Sheet.md', type: 'file' },
              { name: 'Unrelated_Cheat_Sheet.md', type: 'file' },
            ],
          );
        case 'cheatsheet':
          return ok({
            type: 'file',
            encoding: 'base64',
            content: b64(sc.related?.[r.file ?? ''] ?? '# Existing\n'),
          });
        case 'comments':
          return ok(sc.comments ?? []);
        case 'pull_reviews':
          return sc.reviewsFail
            ? Response.json({ ok: false, code: 'github_error', reason: 'x', status: 502 })
            : ok(sc.reviews ?? []);
        case 'pull_runs':
          return sc.runs
            ? ok({ total_count: sc.runs.length, workflow_runs: sc.runs })
            : Response.json({ ok: false, code: 'policy_denied', reason: 'x' });
        case 'pull_review_comments':
          return ok(sc.reviewComments ?? []);
        case 'pull_failed_logs':
          return ok({ jobs: sc.failedLogs ?? [] });
        case 'repo_index': {
          const text = sc.indexes?.[r.index ?? ''];
          return text === undefined
            ? Response.json({ ok: false, code: 'github_error', reason: 'nf', status: 404 })
            : ok({ type: 'file', encoding: 'base64', content: b64(text) });
        }
        case 'issue': {
          const found = sc.issues[r.number ?? 0];
          return found
            ? ok(found)
            : Response.json({ ok: false, code: 'github_error', reason: 'nf', status: 404 });
        }
        default:
          return Response.json({ ok: false, code: 'invalid', reason: 'unexpected read' });
      }
    },
  };
}

// ---- model fakes ----

export const REPORT = JSON.stringify({ verdict: 'PASS', findings: [] });
// The security reviewers' own BLOCK is what lets the judge's BLOCKER become REQUEST_CHANGES.
export const SECURITY_BLOCK = JSON.stringify({
  verdict: 'BLOCK',
  findings: [{ severity: 'BLOCKER', file: SHEET, line: 4, problem: 'Unsafe advice.' }],
});
export const LINKS_OK = JSON.stringify({ links: [] });

export const decisionJson = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    verdict: 'REQUEST_CHANGES',
    rationale: 'The new section needs work.',
    dimensions: [{ dimension: 'Security', verdict: 'BLOCK', headline: 'Unsafe advice' }],
    mustFix: [
      { dimension: 'Security', severity: 'BLOCKER', file: SHEET, line: 4, text: 'Unsafe advice.' },
    ],
    shouldFix: [],
    nits: [],
    suggestions: [
      { file: SHEET, line: 4, replacement: 'Use Y.', rationale: 'Safer.' },
      { file: SHEET, line: 90, replacement: 'nope', rationale: 'Outside the diff.' },
      { file: 'cheatsheets/Other.md', line: 1, replacement: 'nope', rationale: 'Other file.' },
    ],
    lowQuality: false,
    closeReasons: [],
    ...over,
  });

export type Script = (role: string, req: ChatRequest) => string | Error;

export const defaultScript =
  (judge: string): Script =>
  (role) =>
    role === 'judge'
      ? judge
      : role === 'link-auditor'
        ? LINKS_OK
        : role.startsWith('security')
          ? SECURITY_BLOCK
          : REPORT;

export interface Models {
  calls: { transport: string; role: string; req: ChatRequest }[];
  clients: Record<ReviewModel['transport'], ChatModel>;
}

/** Fake chat clients that, like the real ones, open a `chat` span when given a turn. */
export function fakeModels(script: Script): Models {
  const calls: Models['calls'] = [];
  const client = (transport: ReviewModel['transport']): ChatModel => ({
    provider: transport,
    complete: (req: ChatRequest, turn?: Turn) =>
      chat(turn, { provider: transport, model: req.model }, () => {
        const role = req.metadata['subAgent'] ?? 'none';
        calls.push({ transport, role, req });
        const out = script(role, req);
        return out instanceof Error
          ? Promise.reject(out)
          : Promise.resolve({ text: out, model: req.model });
      }),
  });
  return {
    calls,
    clients: {
      anthropic: client('anthropic'),
      openrouter: client('openrouter'),
      'workers-ai': client('workers-ai'),
    },
  };
}

// ---- harness ----

export interface Internals {
  env: AgentsEnv;
  clients: () => Models['clients'];
  fetchImpl: typeof fetch;
  toMarkdown: ToMarkdown;
  sleep: (ms: number) => Promise<void>;
  tracer: Tracer;
  deepSend: () => (req: MessagesRequest, turn: Turn | undefined) => Promise<MessagesResponse>;
  sandbox: () => SandboxRunner | undefined;
  deepRunning: boolean;
  ensureSchema(): void;
  sql<T>(strings: TemplateStringsArray, ...values: unknown[]): T[];
}

export interface Run {
  out: ReviewOutcome;
  broker: ReturnType<typeof fakeBroker>;
  models: Models;
  mail: { subject: string; text: string; html: string }[];
  fetched: string[];
  rows: { status: string; verdict: string | null; event: string | null }[];
  logs: unknown[];
}

export interface Options {
  scenario?: Scenario;
  script?: Script;
  judge?: string;
  tracer?: Tracer;
  fetchImpl?: typeof fetch;
  /** Run again in the same agent (same storage) after the first. */
  runs?: number;
  /** Every e-mail send fails. */
  mailFails?: boolean;
  /** Workers AI document conversion (#90); by default it fails. */
  toMarkdown?: ToMarkdown;
  /** Runs once, inside the agent, at the first model call of a review. */
  midRun?: (agent: CheatsheetReviewAgent) => Promise<void>;
  /** ADR 0027: the deep pass's model; by default it answers an empty PASS report at once. */
  deepSend?: (req: MessagesRequest) => Promise<MessagesResponse>;
  /** ADR 0027: the sandbox backend; by default none is bound. */
  sandbox?: SandboxRunner;
}

export const stub = () => getAgentByName(testEnv.CheatsheetReviewAgent, SANDBOX_INSTANCE);

export async function drive(opts: Options = {}): Promise<Run & { outs: ReviewOutcome[] }> {
  const sc = opts.scenario ?? scenario();
  const broker = fakeBroker(sc);
  const script = opts.script ?? defaultScript(opts.judge ?? decisionJson());
  let running: CheatsheetReviewAgent | undefined;
  let mid: Promise<void> | undefined;
  const models = fakeModels((role, req) => {
    if (opts.midRun && running) mid ??= opts.midRun(running);
    return script(role, req);
  });
  const mail: Run['mail'] = [];
  const fetched: string[] = [];
  const email = {
    send: (m: Run['mail'][number]) => {
      if (opts.mailFails) return Promise.reject(new Error('send failed'));
      mail.push(m);
      return Promise.resolve();
    },
  };
  return runInDurableObject(await stub(), async (agent: CheatsheetReviewAgent) => {
    const i = agent as unknown as Internals;
    running = agent;
    const original = i.env;
    i.env = Object.create(original, {
      BROKER: { value: withHaltState(broker) },
      EMAIL: { value: email },
    }) as AgentsEnv;
    i.clients = () => models.clients;
    passSupervisor(agent);
    i.sleep = () => Promise.resolve();
    i.fetchImpl =
      opts.fetchImpl ??
      ((input) => {
        fetched.push(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        return Promise.reject(new Error('no network in tests'));
      });
    i.toMarkdown = opts.toMarkdown ?? (() => Promise.reject(new Error('no Workers AI in tests')));
    const deepSend = opts.deepSend ?? scriptedSend([]).send;
    i.deepSend = () => (req) => deepSend(req);
    i.sandbox = () => opts.sandbox;
    const originalTracer = i.tracer;
    if (opts.tracer) i.tracer = opts.tracer;
    try {
      const outs: ReviewOutcome[] = [];
      for (let n = 0; n < (opts.runs ?? 1); n++) outs.push(await agent.runReview(PR));
      await mid;
      const rows = i.sql<Run['rows'][number]>`SELECT status, verdict, event FROM reviews`;
      const [out] = outs;
      if (!out) throw new Error('no review ran');
      return { out, outs, broker, models, mail, fetched, rows, logs: [] };
    } finally {
      i.env = original;
      i.tracer = originalTracer;
    }
  });
}

export type ReviewAct = Extract<BrokerRequest['action'], { type: 'pr.review.inline' }>;
export const reviewActs = (r: { broker: ReturnType<typeof fakeBroker> }): ReviewAct[] =>
  r.broker.acts.flatMap((a) => (a.action.type === 'pr.review.inline' ? [a.action] : []));

/** Clears the review table before each test and resumes the kill switch after it. */
export function resetEachTest(): void {
  beforeEach(async () => {
    await runInDurableObject(await stub(), (agent: CheatsheetReviewAgent) => {
      const i = agent as unknown as Internals;
      i.ensureSchema();
      i.sql`DELETE FROM reviews`;
      return Promise.resolve();
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await testKillSwitch().resume('cheatsheet-review');
  });
}
