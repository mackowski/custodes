import { commentProblem, mentionsIn } from '@custodes/core';
import {
  costOf,
  ModelOutputError,
  parseStructured,
  type MessagesRequest,
  type MessagesResponse,
} from '@custodes/llm';
import {
  SELF_IMPROVEMENT_MAX_OPEN_PRS,
  SELF_IMPROVEMENT_REPO,
  type BrokerAction,
  type BrokerResponse,
  type HistoryEntry,
} from '@custodes/schema';
import type { OutcomeEvent, ThreadIssue } from './client.js';
import { SelfImprovementError } from './client.js';
import {
  buildDraft,
  buildDraftMessage,
  DraftAnswer,
  prBody,
  prTitle,
  type GivenFile,
} from './draft.js';
import {
  buildLessonsInput,
  citedLessons,
  isControlLabelEvent,
  LessonsAnswer,
  MAX_THREADS,
  outcomeEvents,
  priorEvents,
  wrongVerdictEvents,
  type ThreadInput,
} from './lessons.js';
import type { RunOutcome } from './mail.js';
import { SELF_IMPROVEMENT_MODEL, selfImprovementRequest } from './model.js';
import { DRAFT_PROMPT, LESSONS_PROMPT } from './prompt.js';
import {
  citedProposalIds,
  proposalsFromHistory,
  proposalsFromVerdicts,
  selectProposals,
  type Proposal,
  type Window,
} from './proposals.js';
import type { VerdictRow } from './store.js';
import { countTopLevelItems } from '../../../../../evals/lib/cases-lessons.js';
import { casesLessonsPath, FEEDBACK_DIR, SUITE_FILES, SUITE_OF_AGENT, SUITES } from './suites.js';

/** The agent's daily model budget in USD (ADR 0029). */
export const USD_PER_DAY = 1;
/** Feedback files read per run at most, newest first. */
const MAX_FEEDBACK_FILES = 8;

/** Everything a run needs from the outside; the agent wires the broker, D1, the model and storage. */
export interface RunDeps {
  agentId: string;
  runId: string;
  window: Window;
  /** The kill switch (`CustodesAgent.guard()`): before every model call and side effect. */
  guard(): Promise<void>;
  /** One agent's broker records; null when the read policy grants no history of it. */
  history(agentId: string, since: string, until: string): Promise<HistoryEntry[] | null>;
  verdicts(since: string, until: string): Promise<VerdictRow[]>;
  /** The thread's timeline, comments included, without other agents' comments. */
  timeline(repo: string, number: number): Promise<OutcomeEvent[]>;
  /** The thread's opening post (title, body, author); null when GitHub has none. */
  issue(repo: string, number: number): Promise<ThreadIssue | null>;
  /** Open self-improvement pull requests on mackowski/custodes (fork pull requests not counted). */
  openAgentPulls(): Promise<number>;
  file(path: string): Promise<string | null>;
  send(req: MessagesRequest): Promise<MessagesResponse>;
  spentToday(): Promise<number>;
  addSpend(usd: number): Promise<void>;
  /**
   * `CustodesAgent.act()`, which checks the kill switch again before the broker call. `before`: the
   * draft's files on main, so the supervisor judges the lines it changes (ADR 0031).
   */
  act(action: BrokerAction, before?: ReadonlyMap<string, string | null>): Promise<BrokerResponse>;
  log(event: Record<string, unknown>): void;
}

/** One model call: kill switch, budget, the call, its cost, then the schema. */
async function ask<T>(
  d: RunDeps,
  step: 'lessons' | 'draft',
  system: string,
  user: string,
  parse: (text: string) => T,
): Promise<T> {
  await d.guard();
  if ((await d.spentToday()) >= USD_PER_DAY) throw new SelfImprovementError('budget');
  let res: MessagesResponse;
  try {
    res = await d.send(
      selfImprovementRequest(system, user, { agentId: d.agentId, runId: d.runId }),
    );
  } catch (err) {
    if (err instanceof ModelOutputError) {
      // An unusable answer is paid for too (ADR 0023).
      if (err.usage) await d.addSpend(costOf(err.model ?? SELF_IMPROVEMENT_MODEL, err.usage));
      throw new SelfImprovementError(`model_${err.reason}`);
    }
    throw err;
  }
  await d.addSpend(costOf(res.model, res.usage));
  const text = res.content
    .flatMap((b) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
    .join('');
  try {
    return parse(text);
  } catch {
    throw new SelfImprovementError(`model_output_${step}`);
  }
}

/** The anchor before the GitHub id at the end of a comment or review link (`#issuecomment-123`). */
const OWN_ANCHOR = /#(?:issuecomment|pullrequestreview|discussion_r)-/;

/**
 * Groups proposals by thread (newest thread first, each thread's proposals oldest first) and reads
 * each thread's opening post and timeline: what came before the first proposal is context, what
 * came after is the outcome. What a proposal itself made on GitHub (its own comment or review, by
 * link or id) and Custodes' control labels are neither.
 */
async function threadsOf(d: RunDeps, proposals: readonly Proposal[]): Promise<ThreadInput[]> {
  const byThread = new Map<string, Proposal[]>();
  for (const p of proposals) byThread.set(p.thread, [p, ...(byThread.get(p.thread) ?? [])]);
  const out: ThreadInput[] = [];
  for (const [thread, ps] of [...byThread].slice(0, MAX_THREADS)) {
    const first = ps[0];
    if (first === undefined) continue;
    const own = new Set<string>();
    for (const p of ps)
      if (p.githubUrl !== null) {
        own.add(p.githubUrl);
        const id = p.githubUrl.split(OWN_ANCHOR)[1];
        if (id !== undefined && /^\d{1,20}$/.test(id)) own.add(id);
      }
    const events = [
      ...(await d.timeline(first.repo, first.number)).filter(
        (e) => !own.has(e.id) && (e.url === null || !own.has(e.url)) && !isControlLabelEvent(e),
      ),
      // The operator's "Wrong verdict" rejections are outcomes too (ADR 0029 amendment).
      ...wrongVerdictEvents(ps),
    ];
    out.push({
      thread,
      issue: await d.issue(first.repo, first.number),
      before: priorEvents(events, first.at),
      proposals: ps,
      events: outcomeEvents(events, first.at),
    });
  }
  return out;
}

/**
 * The operator's backlog-review feedback notes for the verdicts checked: one jsonl file per review
 * day, named by date. The broker's `contents` read serves files only (no directory listing), so the
 * candidates are each verdict's day and the day after (the digest is reviewed the next morning),
 * newest first. shortcut: notes written later than that are missed; list the directory in the
 * broker if that loses lessons.
 * shortcut: remove after 2027-02-12 (no new feedback JSONL since ADR 0032), with FEEDBACK_DIR.
 */
async function feedbackOf(
  d: RunDeps,
  proposals: readonly Proposal[],
): Promise<{ name: string; text: string }[]> {
  const days = new Set<string>();
  for (const p of proposals) {
    if (p.source !== 'verdict') continue;
    const t = Date.parse(p.at);
    days.add(new Date(t).toISOString().slice(0, 10));
    days.add(new Date(t + 86_400_000).toISOString().slice(0, 10));
  }
  const out: { name: string; text: string }[] = [];
  for (const day of [...days].sort().reverse().slice(0, MAX_FEEDBACK_FILES)) {
    const name = `${day}.jsonl`;
    const text = await d.file(`${FEEDBACK_DIR}/${name}`);
    if (text !== null) out.push({ name, text });
  }
  return out;
}

/**
 * One weekly run of self-improvement (#133, ADR 0029):
 * 0. if an agent pull request is still open, stop: no model call (`open_pr`);
 * 1. proposals of the other agents from 7 to 60 days ago (broker history, backlog-review verdicts),
 *    minus those already cited in a cases-lessons.yaml;
 * 2. each thread's outcome (its timeline, comments included) and the operator's feedback notes;
 * 3. the lessons step, then the citation filter in code;
 * 4. if a lesson survives: the files it may change, the draft step, the draft checks in code, and
 *    one `pr.draft.create` through the broker.
 * Throws `SelfImprovementError` (a code) or the kill switch's `AgentHaltedError`.
 */
export async function runSelfImprovement(d: RunDeps): Promise<RunOutcome> {
  await d.guard();
  // The broker refuses a draft past the cap too; checked here first so no model call is paid for.
  if ((await d.openAgentPulls()) >= SELF_IMPROVEMENT_MAX_OPEN_PRS) return { kind: 'open_pr' };
  const w = d.window;
  const casesLessons = new Map<string, string | null>();
  for (const suite of SUITES) casesLessons.set(suite, await d.file(casesLessonsPath(suite)));
  const cited = citedProposalIds([...casesLessons.values()]);
  const entries: HistoryEntry[] = [];
  for (const agentId of Object.keys(SUITE_OF_AGENT)) {
    const got = await d.history(agentId, w.since, w.until);
    if (got === null)
      d.log({ event: 'self-improvement.history_not_granted', runId: d.runId, agentId });
    else entries.push(...got);
  }
  const all = [
    ...proposalsFromHistory(entries, w),
    ...proposalsFromVerdicts(await d.verdicts(w.since, w.until), w),
  ];
  const selected = selectProposals(all, cited);
  if (selected.length === 0) return { kind: 'no_lessons', proposals: 0 };

  const input = buildLessonsInput(w, await threadsOf(d, selected), await feedbackOf(d, selected));
  const checked = input.threads.reduce((n, t) => n + t.proposals.length, 0);
  const answer = await ask(d, 'lessons', LESSONS_PROMPT, input.message, (t) =>
    parseStructured(LessonsAnswer, t),
  );
  const { kept, dropped } = citedLessons(answer, input, cited);
  d.log({
    event: 'self-improvement.lessons',
    runId: d.runId,
    proposals: checked,
    threads: input.threads.length,
    claimed: answer.lessons.length,
    kept: kept.length,
    dropped,
    injectionDetected: answer.injectionDetected,
  });
  // A warning only (code-written line in the PR body and the e-mail); the citation filter and
  // the draft checks are the controls, not the model's own flag.
  let injection = answer.injectionDetected;
  const flag = () => (injection ? { injectionDetected: true as const } : {});
  if (kept.length === 0) return { kind: 'no_lessons', proposals: checked, ...flag() };

  const given: GivenFile[] = [];
  const suites = [...new Set(kept.map((l) => l.proposal.suite))];
  for (const suite of suites)
    for (const path of SUITE_FILES[suite] ?? []) {
      const content = await d.file(path);
      if (content !== null) given.push({ path, suite, content });
    }
  const lessonCases = new Map(suites.map((s) => [s, casesLessons.get(s) ?? null]));
  // Read before the paid draft call: an unreadable cases.yaml refuses every case anyway.
  const suiteCases = new Map<string, number>();
  for (const s of suites) {
    const text = await d.file(`evals/agents/${s}/cases.yaml`);
    if (text !== null) suiteCases.set(s, countTopLevelItems(text));
  }
  const draft = await ask(
    d,
    'draft',
    DRAFT_PROMPT,
    buildDraftMessage(kept, given, lessonCases),
    (t) => parseStructured(DraftAnswer, t),
  );
  injection ||= draft.injectionDetected;
  const built = buildDraft(draft, kept, given, lessonCases, d.runId, suiteCases);
  d.log({
    event: 'self-improvement.draft',
    runId: d.runId,
    ok: built.ok,
    ...(built.ok ? { files: built.files.length, cases: built.cases } : { code: built.code }),
    injectionDetected: draft.injectionDetected,
  });
  if (!built.ok) return { kind: 'failed', code: `draft_${built.code}`, ...flag() };

  const title = prTitle(kept.length, w);
  const body = prBody(kept, built.files, w, d.runId, injection);
  // The broker's comment rules again, before the call (no links, mentions or cross-references).
  if (
    [title, body].some(
      (t) => commentProblem(t, SELF_IMPROVEMENT_REPO) !== null || mentionsIn(t).length > 0,
    )
  )
    return { kind: 'failed', code: 'draft_body_rules', ...flag() };
  await d.guard();
  const action = {
    type: 'pr.draft.create' as const,
    repo: SELF_IMPROVEMENT_REPO,
    title,
    body,
    files: built.files,
  };
  // The supervisor judges what the draft changes against main: the files as the model was given
  // them, and each lesson suite's cases-lessons.yaml as read (null: new, as every fixture).
  const before = new Map<string, string | null>([
    ...given.map((g): [string, string] => [g.path, g.content]),
    ...[...lessonCases].map(([s, c]): [string, string | null] => [casesLessonsPath(s), c]),
  ]);
  const res = await d.act(action, before);
  if (!res.ok) return { kind: 'failed', code: `broker_${res.code}`, ...flag() };
  return {
    kind: 'pr',
    url: res.githubUrl ?? null,
    lessons: kept.length,
    proposals: checked,
    ...flag(),
  };
}
