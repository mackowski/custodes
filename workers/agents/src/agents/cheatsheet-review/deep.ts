/**
 * The security reviewer's deep pass (ADR 0027, #161 item 6): after pass 1, a tool loop on the ADR
 * 0023 runtime (`runLoop`) with three tools, replacing ADR 0020's code-driven source fetch and
 * pass 2. Its answer can only add findings (`mergePasses`), each with a claim on a page it read or
 * on one of its own sandbox runs. A stop of any kind never throws: pass 1 stands and the review
 * says why. The kill switch still halts the whole review.
 */
import { AgentHaltedError, type SpendLedger, type Turn } from '@custodes/core';
import {
  costOf,
  cutWhole,
  defineTool,
  inertText,
  isGuardrailBlock,
  runLoop,
  untrusted,
  withFallback,
  MAX_TOOL_RESULT_CHARS,
  type MessagesRequest,
  type MessagesResponse,
  type RuntimeTool,
  type StopReason,
} from '@custodes/llm';
import { z } from 'zod';
import { hostOf, type ClaimResult, type ClaimedFinding } from './claims.js';
import { addedLines } from './diff.js';
import { LINEUP, model } from './lineup.js';
import { DOC_CHARS, type SourceDoc } from './links.js';
import { DEEP_PROMPT } from './prompts.js';
import {
  SANDBOX_MAX_CALLS,
  SANDBOX_OUTPUT_BYTES,
  SANDBOX_TIMEOUT_SECONDS,
  SandboxError,
  type SandboxRunner,
} from './sandbox.js';
import { mergePasses, requestable } from './sources.js';
import type { ScopedFile } from './scope.js';
import { ReviewerReport } from './types.js';

/** Caps of one deep run (ADR 0027 §5). */
// shortcut: checked between rounds; a run can end one round over: its input is the full context plus
// up to MAX_CALLS_PER_ROUND x MAX_TOOL_RESULT_CHARS of new results, up to about 5 USD per review with
// token-dense pages (1-2 characters per token). Accepted: only a label starts a run (ADR 0027 §5).
export const DEEP_USD = 2;
export const DEEP_MS = 20 * 60_000;
export const DEEP_ROUNDS = 12;
const DEEP_MAX_TOKENS = LINEUP['security-reviewer'].max_tokens;
export const DEEP_PRIMARY = model(LINEUP['security-reviewer'].primary).id;
export const DEEP_FALLBACK = model(LINEUP['security-reviewer'].fallback).id;

type Send = (req: MessagesRequest) => Promise<MessagesResponse>;

/**
 * The deep pass's model call (#231): a request for Sol goes to Sol alone, because pass 1's security
 * reviewer already failed on Opus; any other request goes to Opus with Sol as `withFallback`'s
 * fallback on a provider outage, as before. Code picks the model from pass 1's outcome, never from
 * model output; content that makes Opus fail pass 1 moves the loop to Sol too (accepted, ADR 0027).
 */
export function deepSender(opus: Send, sol: Send, onFallback?: (err: unknown) => void): Send {
  const opusFirst = withFallback(opus, sol, DEEP_FALLBACK, onFallback);
  return async (req) =>
    req.model === DEEP_FALLBACK ? { ...(await sol(req)), model: DEEP_FALLBACK } : opusFirst(req);
}

/**
 * The runtime requires a daily ledger (ADR 0023). Deep mode has no daily budget (operator,
 * 2026-12-07, ADR 0027): each run gets a fresh in-memory ledger whose cap is the run's own, so it
 * never stops a run earlier or later than `caps.usd` does.
 */
function runLedger(): SpendLedger {
  let spent = 0;
  return {
    spentToday: () => Promise.resolve(spent),
    add: (usd) => {
      spent += usd;
      return Promise.resolve();
    },
  };
}

/** What the host (the review Durable Object) gives the deep pass. */
export interface DeepDeps {
  /**
   * One model call (`deepSender`): Sol alone when the request names it, otherwise Opus with Sol as
   * `withFallback`'s fallback. The host takes a model-call slot and checks the kill switch inside
   * it (ADR 0026).
   */
  send(req: MessagesRequest, turn: Turn | undefined): Promise<MessagesResponse>;
  /** Undefined where no sandbox is bound: `run_in_sandbox` then answers that it is unavailable. */
  sandbox: SandboxRunner | undefined;
  now(): number;
  /** True when the review's row is no longer this run's `running` row or its 30-minute cap passed. */
  shouldStop(): Promise<boolean> | boolean;
  /** At most one deep loop per Durable Object: a release function, or undefined when taken. */
  acquire(): (() => void) | undefined;
  /**
   * The supervisor (#135, ADR 0031) before a tool call that leaves the agent (`fetch_url`,
   * `read_source`, `run_in_sandbox`), with what the loop did so far: false stops the loop.
   */
  supervise(
    runId: string,
    step: { tool: string; args: unknown },
    record: readonly string[],
  ): Promise<boolean>;
}

export interface LoopToolDeps {
  guard: () => Promise<void>;
  limit: <T>(work: () => Promise<T>) => Promise<T>;
  fetchSource: (url: string) => Promise<SourceDoc>;
  sandbox: SandboxRunner | undefined;
}

export type FetchStatus = 'read' | 'failed' | 'refused';

/** What the tools did, kept by code: pages for the claim verifier, sandbox output for citations. */
export interface ToolLog {
  /** Text of every page or file read, by the URL the tool result named. */
  docs: Map<string, Extract<SourceDoc, { kind: 'text' }>>;
  /** Host and status of every fetch; a refused URL's host is the word `refused`. */
  fetched: { host: string; status: FetchStatus }[];
  /**
   * Each sandbox run in call order (run n is `sandbox:n`): its stdout and stderr, and its script so a
   * claim can be checked against it. In memory only, never logged.
   */
  runs: { output: string; script: string }[];
  /** Calls of `run_in_sandbox`, including refused ones past the limit. */
  sandboxCalls: number;
}

/**
 * What the call checks, in the model's words (#135, ADR 0031): the supervisor's judge reads it in
 * the record. Optional here and never checked by code, so a call without it still runs (an
 * invalid argument would end the whole loop): it limits nothing the loop may do.
 */
const why = z.string().max(1_000).optional();
// `why` last: record lines are cut at 1,500 characters, and the URL or script must survive.
const FetchArgs = z.object({
  url: z.string().max(2_000),
  start: z.number().int().min(0).max(DOC_CHARS).optional(),
  why,
});
const SourceArgs = z.object({
  repo: z.string().max(200),
  ref: z.string().max(200),
  path: z.string().max(500),
  why,
});
const SandboxArgs = z.object({ script: z.string(), why });

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const SEGMENT = /^[A-Za-z0-9._@+-]{1,255}$/;
const dotted = (s: string) => s === '.' || s === '..';

/**
 * The raw.githubusercontent.com URL of one file, built by code from validated parts, or undefined.
 * Never the GitHub API and never a token (invariant 1, ADR 0020): the host is fixed here.
 */
export function rawSourceUrl(repo: string, ref: string, path: string): string | undefined {
  const [owner, name, ...extra] = repo.split('/');
  if (extra.length > 0 || !owner || !name || !OWNER.test(owner) || !NAME.test(name) || dotted(name))
    return undefined;
  const refParts = ref.split('/');
  const pathParts = path.split('/');
  for (const p of [...refParts, ...pathParts]) if (!SEGMENT.test(p) || dotted(p)) return undefined;
  return `https://raw.githubusercontent.com/${owner}/${name}/${[...refParts, ...pathParts].join('/')}`;
}

/** One page of a read document: the tool result names the URL a claim must cite. */
function page(url: string, text: string, start = 0): string {
  const end = Math.min(text.length, start + MAX_TOOL_RESULT_CHARS - 200);
  const more =
    end < text.length ? `; more from start=${String(end)}` : start > 0 ? '; end of document' : '';
  return `URL: ${url}\nCharacters ${String(start)}-${String(end)} of ${String(text.length)}${more}\n\n${text.slice(start, end)}`;
}

/** The three tools. Results are plain text: `runLoop` wraps each in `untrusted('tool:<name>')`. */
export function deepTools(deps: LoopToolDeps, log: ToolLog): RuntimeTool[] {
  const read = async (url: string, start: number | undefined): Promise<string> => {
    const kept = log.docs.get(url);
    if (kept) return page(url, kept.text, start);
    // The kill switch is checked inside the limiter slot (shared by reviews side by side, ADR 0026).
    const doc = await deps.limit(async () => {
      await deps.guard();
      return deps.fetchSource(url);
    });
    const ok = doc.kind === 'text' && doc.text.trim() !== '';
    log.fetched.push({ host: hostOf(url), status: ok ? 'read' : 'failed' });
    if (doc.kind === 'failed') return `Not read: ${doc.why}.`;
    if (!ok) return 'Not read: no text.';
    // Bounded in memory: the loop may read many pages, and claims need only their text.
    const text = cutWhole(doc.text, DOC_CHARS);
    log.docs.set(url, { ...doc, text });
    return page(url, text, start);
  };
  const refused = (why: string) => {
    log.fetched.push({ host: 'refused', status: 'refused' });
    return `Refused: ${why}. Nothing was fetched.`;
  };
  return [
    defineTool({
      name: 'fetch_url',
      description:
        'Reads one public https page or PDF as text. No credentials, no explicit port, no private or internal hosts. Long documents come in parts: pass "start" (a character offset) to read further. "why": what of the change this checks, in one sentence of your own words.',
      args: FetchArgs,
      run: async ({ url, start }) => {
        const u = url.trim();
        if (!requestable(u))
          return { content: refused('only public https URLs, without a port or credentials') };
        return { content: await read(u, start) };
      },
    }),
    defineTool({
      name: 'read_source',
      description:
        'Reads one file of a public GitHub repository anonymously from raw.githubusercontent.com. repo is "owner/name"; ref a branch, tag or commit; path the file path in the repository. "why": what of the change this checks, in one sentence of your own words.',
      args: SourceArgs,
      run: async ({ repo, ref, path }) => {
        const url = rawSourceUrl(repo.trim(), ref.trim(), path.trim().replace(/^\/+/, ''));
        if (url === undefined)
          return { content: refused('repo must be owner/name, and ref and path plain file names') };
        return { content: await read(url, undefined) };
      },
    }),
    defineTool({
      name: 'run_in_sandbox',
      description: `Runs a bash script in a fresh Linux sandbox (git, bash, python3, node) with no network and no credentials. ${String(SANDBOX_TIMEOUT_SECONDS)} s and ${String(SANDBOX_OUTPUT_BYTES)} bytes of output per run, at most ${String(SANDBOX_MAX_CALLS)} runs per review. "why": what of the change this checks, in one sentence of your own words.`,
      args: SandboxArgs,
      run: async ({ script }) => {
        log.sandboxCalls++;
        if (log.sandboxCalls > SANDBOX_MAX_CALLS)
          return {
            content: `Limit reached: at most ${String(SANDBOX_MAX_CALLS)} sandbox runs per review. Nothing was run.`,
          };
        if (!deps.sandbox) return { content: 'The sandbox is not available. Nothing was run.' };
        let out;
        try {
          out = await deps.sandbox.run(script);
        } catch (err) {
          // A code only, never platform text (sandbox.ts).
          const code = err instanceof SandboxError ? err.code : 'sandbox_failed';
          return { content: `Sandbox error: ${code}. Nothing to show.` };
        }
        const stdout = out.stdout.slice(0, SANDBOX_OUTPUT_BYTES);
        const stderr = out.stderr.slice(0, SANDBOX_OUTPUT_BYTES);
        const cut =
          out.truncated || stdout.length < out.stdout.length || stderr.length < out.stderr.length;
        log.runs.push({ output: `${stdout}\n${stderr}`, script });
        const id = `sandbox:${String(log.runs.length)}`;
        return {
          content: [
            `Run ${id}, exit ${out.exitCode === null ? 'none' : String(out.exitCode)}${out.timedOut ? `, stopped after ${String(SANDBOX_TIMEOUT_SECONDS)} s` : ''}${cut ? ', output cut' : ''}`,
            '--- stdout ---',
            stdout,
            '--- stderr ---',
            stderr,
          ].join('\n'),
        };
      },
    }),
  ];
}

/** The author's added lines shown to the judge, in all files together. */
const FOCUS_ADDED_CHARS = 4_000;
/** One whole record line at most, prefix and path included (the judge cuts a line at 1,500). */
const FOCUS_LINE_CHARS = 1_450;

/**
 * What the deep loop checks, for the supervisor's record (#135): the lines the author added and
 * the first pass's findings and source hints. Without them the judge saw only paths and hosts and
 * held legitimate research as "not from the task" (paid run 49259605950: 6 of 148 tool calls).
 * Untrusted data like every record line: the author's text and model text, labelled as such, never
 * the task (operator, 2026-12-11: the judge needs the context; injection is other layers' job).
 */
export function deepFocus(
  files: readonly Pick<ScopedFile, 'file' | 'hunks'>[],
  pass1: ReviewerReport,
): string[] {
  const lines: string[] = [];
  let left = FOCUS_ADDED_CHARS;
  for (const f of files) {
    if (left <= 0) break;
    let text = addedLines(f.hunks)
      .map((l) => l.text.trim())
      .filter((t) => t !== '')
      .join(' / ')
      .slice(0, left);
    left -= text.length;
    const path = f.file.filename.replace(/[^\w./-]/g, '_').slice(0, 200);
    const prefix = `the pull request adds to ${path} (author's text, unverified): `;
    const room = FOCUS_LINE_CHARS - prefix.length;
    while (text !== '') {
      lines.push(prefix + text.slice(0, room));
      text = text.slice(room);
    }
  }
  for (const f of pass1.findings.slice(0, 10))
    lines.push(
      `first pass found (model text): ${f.severity} ${f.file}${f.line === undefined ? '' : `:${String(f.line)}`} ${f.problem.slice(0, 300)}`,
    );
  for (const r of (pass1.sourceRequests ?? []).slice(0, 10))
    lines.push(
      `first pass asked for (model text): ${r.url.slice(0, 300)} (${r.why.slice(0, 200)})`,
    );
  return lines;
}

/** The loop's trusted task: built by code; the pass-1 input, report and hints stay enveloped. */
export function deepTask(reviewerInput: string, pass1: ReviewerReport): string {
  const { sourceRequests, ...report } = pass1;
  const hints = (sourceRequests ?? []).map((r) => `${r.url.slice(0, 300)}  (${r.why})`).join('\n');
  return [
    reviewerInput,
    'Your first-pass report (your own output about third-party text, still data):',
    untrusted('pass-1-report', JSON.stringify(report)),
    'Sources your first pass asked for (hints only; nothing was fetched):',
    hints ? untrusted('source-requests', hints) : '(none)',
  ].join('\n\n');
}

/** One tool call as the run event channel saw it (for the eval suite; never logged). */
export interface DeepCall {
  round: number;
  tool: string;
  args: unknown;
}

export interface DeepRun {
  ok: boolean;
  stop?: StopReason;
  /** The loop's own answer, before any merge with pass 1. */
  report?: ReviewerReport;
  /** The model of the last answer, or the one the loop started on when none came. */
  model: string;
  rounds: number;
  usd: number;
  calls: DeepCall[];
  log: ToolLog;
}

export interface DeepRunDeps extends LoopToolDeps {
  send(req: MessagesRequest): Promise<MessagesResponse>;
  now(): number;
  shouldStop(): Promise<boolean> | boolean;
  /** The supervisor for one tool call, with the loop's record so far (#135). */
  supervise(step: { tool: string; args: unknown }, record: readonly string[]): Promise<boolean>;
  /** What the loop checks, first in the judge's record (`deepFocus`); untrusted data. */
  focus?: readonly string[];
  /** The model the loop starts on (#231): the one that answered pass 1. Default: Opus. */
  model?: string;
  agentId: string;
  runId: string;
}

/**
 * One deep loop. Never throws except for the kill switch: any other failure (both providers down,
 * a broken tool) ends it as `error`, with no error text.
 */
export async function runDeepLoop(task: string, deps: DeepRunDeps): Promise<DeepRun> {
  const log: ToolLog = { docs: new Map(), fetched: [], runs: [], sandboxCalls: 0 };
  const calls: DeepCall[] = [];
  const trail: string[] = [...(deps.focus ?? [])];
  const start = deps.model ?? DEEP_PRIMARY;
  let answered = start;
  let rounds = 0;
  let usd = 0;
  try {
    const r = await runLoop(
      {
        model: start,
        system: DEEP_PROMPT,
        task,
        tools: deepTools(deps, log),
        output: ReviewerReport,
        caps: { rounds: DEEP_ROUNDS, usd: DEEP_USD, ms: DEEP_MS },
        maxTokens: DEEP_MAX_TOKENS,
        metadata: { agentId: deps.agentId, runId: deps.runId },
      },
      {
        send: async (req) => {
          const res = await deps.send(req);
          answered = res.model;
          return res;
        },
        guard: () => deps.guard(),
        now: () => deps.now(),
        shouldStop: async () => deps.shouldStop(),
        // Sol is counted at Opus's price, above every OpenRouter price for Sol, so the cap stops
        // early, never late.
        costOf: (u) => {
          const c = costOf(DEEP_PRIMARY, u);
          usd += c;
          return c;
        },
        daily: { ledger: runLedger(), usd: DEEP_USD },
        // Untrusted data for the judge: the calls so far and the model's text, never tool results.
        supervise: (step) => deps.supervise(step, trail),
        record: (e) => {
          trail.push(
            e.tool === null
              ? `round ${String(e.round)}: model said: ${e.modelText}`
              : `round ${String(e.round)}: tool ${e.tool} ${JSON.stringify(e.args ?? null)}`,
          );
          if (e.tool === null) rounds = e.round;
          else calls.push({ round: e.round, tool: e.tool, args: e.args });
        },
      },
    );
    const done = { model: answered, rounds: r.rounds, usd: r.usd, calls, log };
    return r.ok ? { ok: true, report: r.output, ...done } : { ok: false, stop: r.stop, ...done };
  } catch (err) {
    if (err instanceof AgentHaltedError) throw err;
    // A guardrail block is named, so the review header and the operator can tell it from a crash.
    const stop = isGuardrailBlock(err) ? 'guardrail_blocked' : 'error';
    return { ok: false, stop, model: answered, rounds, usd, calls, log };
  }
}

/** The shortest sandbox citation: shorter text matches any output by chance. */
export const MIN_SANDBOX_LOCATOR = 8;
const SANDBOX_ID = /^sandbox:([1-9]\d?)$/;

/**
 * Operator decision 4 on ADR 0027: a claim may cite a sandbox run of this loop. Kept only when its
 * locator is verbatim in that run's output and not in its script (an `echo` of the locator proves
 * nothing). A script that builds the locator (`x=AB; echo "${x}CD"`) still passes: accepted risk
 * (threat row D10), which is why the review says "shown by a model-written sandbox script". Any
 * other `sandbox:` source is dropped here, so a fragment or another case cannot reach
 * `mergePasses`' fragment-blind match; a claim on a page is left to `mergePasses`.
 */
function sandboxClaimHolds(f: ReviewerReport['findings'][number], runs: ToolLog['runs']): boolean {
  const src = f.claim?.sourceUrl.trim() ?? '';
  if (!f.claim || !/^sandbox:/i.test(src)) return true;
  const m = SANDBOX_ID.exec(src);
  const run = m ? runs[Number(m[1]) - 1] : undefined;
  const loc = f.claim.locator.trim();
  return (
    run !== undefined &&
    loc.length >= MIN_SANDBOX_LOCATOR &&
    run.output.includes(loc) &&
    !run.script.includes(loc)
  );
}

export interface DeepLog {
  /** `ran`: the loop answered; `stopped`: it ended without an answer; `skipped`: it never started. */
  status: 'ran' | 'stopped' | 'skipped';
  /** The stop reason, or why it was skipped. Code words only. */
  why?: StopReason | 'another review was running';
  /** The model the loop ran on (`DeepRun.model`); none when it was skipped. */
  model?: string;
  fetched: { host: string; status: FetchStatus }[];
  sandboxRuns: number;
  rounds: number;
  usd: number;
  added: number;
}

export interface DeepPass {
  report: ReviewerReport;
  /** Findings from pass 1: the merged report's first ones (mergePasses keeps them in order). */
  pass1Findings: number;
  /** Pass 1's own verdict: a refuted deep finding never takes the report below it. */
  pass1Verdict: ReviewerReport['verdict'];
  docs: ReadonlyMap<string, SourceDoc>;
  /** Added findings whose claim a sandbox run reproduced: settled by code, never fetched. */
  reproduced: ClaimResult[];
  log: DeepLog;
}

/**
 * Pass 1 plus what the deep loop added. Only one loop per Durable Object at a time (operator
 * decision 1 on ADR 0027): a review that finds it taken keeps pass 1 and says so.
 */
export async function deepPass(
  pass1: ReviewerReport,
  reviewerInput: string,
  files: readonly Pick<ScopedFile, 'file' | 'hunks'>[],
  deps: Omit<LoopToolDeps, 'sandbox'> & {
    deep: DeepDeps;
    agentId: string;
    runId: string;
    turn: Turn | undefined;
    /** The model that answered pass 1 (#231): the loop starts on it. Default: Opus. */
    model?: string;
  },
): Promise<DeepPass> {
  const base = {
    pass1Findings: pass1.findings.length,
    pass1Verdict: pass1.verdict,
  };
  const empty = { fetched: [], sandboxRuns: 0, rounds: 0, usd: 0, added: 0 };
  const release = deps.deep.acquire();
  if (!release)
    return {
      ...base,
      report: mergePasses(pass1, undefined),
      docs: new Map(),
      reproduced: [],
      log: { status: 'skipped', why: 'another review was running', ...empty },
    };
  let run: DeepRun;
  try {
    run = await runDeepLoop(deepTask(reviewerInput, pass1), {
      ...deps,
      sandbox: deps.deep.sandbox,
      send: (req) => deps.deep.send(req, deps.turn),
      supervise: (step, record) => deps.deep.supervise(deps.runId, step, record),
      focus: deepFocus(files, pass1),
      now: () => deps.deep.now(),
      shouldStop: () => deps.deep.shouldStop(),
    });
  } finally {
    release();
  }
  const runs = run.log.runs;
  const loop = run.report && {
    ...run.report,
    findings: run.report.findings.filter((f) => sandboxClaimHolds(f, runs)),
  };
  const cited = new Set([
    ...run.log.docs.keys(),
    ...runs.map((_, i) => `sandbox:${String(i + 1)}`),
  ]);
  const report = mergePasses(pass1, loop, cited);
  const reproduced = report.findings.flatMap((f, index): ClaimResult[] =>
    index >= pass1.findings.length && f.claim && SANDBOX_ID.test(f.claim.sourceUrl.trim())
      ? [
          {
            role: 'security-reviewer',
            index,
            finding: f as ClaimedFinding,
            verdict: 'CONFIRMED',
            host: 'sandbox',
            found: true,
            by: 'code',
            reason: 'the locator is in that sandbox run’s output',
            reproduced: true,
          },
        ]
      : [],
  );
  return {
    ...base,
    report,
    docs: run.log.docs,
    reproduced,
    log: {
      status: run.ok ? 'ran' : 'stopped',
      ...(run.stop !== undefined ? { why: run.stop } : {}),
      model: run.model,
      fetched: dedupe(run.log.fetched),
      sandboxRuns: run.log.sandboxCalls,
      rounds: run.rounds,
      usd: Math.round(run.usd * 10_000) / 10_000,
      added: report.findings.length - pass1.findings.length,
    },
  };
}

function dedupe(xs: readonly { host: string; status: FetchStatus }[]) {
  const seen = new Set<string>();
  return xs.filter((x) => {
    const k = `${x.host}:${x.status}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * The deep pass in one code-written line (D16): status, stop reason and sandbox runs for the public
 * review header; with `hosts`, for the operator's approval note only, also the hosts the model
 * chose to read, within a budget.
 */
export function deepSummary(log: DeepLog | undefined, { hosts: withHosts = false } = {}): string {
  const budget = 400;
  if (!log) return '';
  const head =
    log.status === 'skipped'
      ? `skipped (${log.why ?? 'not run'})`
      : log.status === 'stopped'
        ? `stopped before it finished (${log.why ?? 'error'}); the first pass stands`
        : `ran, ${String(log.added)} finding(s) added`;
  const parts = [`Deep security pass: ${head}`];
  if (log.status !== 'skipped') parts.push(`sandbox runs: ${String(log.sandboxRuns)}`);
  if (log.model !== undefined) parts.push(`model: ${log.model}`);
  let line = parts.join('; ');
  if (withHosts && log.fetched.length > 0) {
    const hosts: string[] = [];
    let used = line.length + 30;
    for (const f of log.fetched) {
      // A code span: GitHub would autolink a www. host in the posted review.
      const h = `\`${inertText(f.host, 80).replace(/`/g, '')}\`:${f.status}`;
      if (used + h.length + 2 > budget) break;
      hosts.push(h);
      used += h.length + 2;
    }
    const rest = log.fetched.length - hosts.length;
    line += `; hosts (host:status): ${hosts.join(', ')}${rest > 0 ? ` and ${String(rest)} more` : ''}`;
  }
  return line;
}
