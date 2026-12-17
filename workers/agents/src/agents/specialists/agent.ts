import { z } from 'zod';
import { invokeAgent, type Turn } from '@custodes/core';
import { AgentHaltedError, CustodesAgent } from '@custodes/core/agent';
import { AnthropicGateway } from '@custodes/llm';
import type { AgentsEnv } from '../../env.js';
import { instanceOf, noSuchAction } from '../../instances.js';
import { describeError, isInputSpecific } from '../triage/errors.js';
import { BrokerGitHubReader } from '../triage/github.js';
import { anthropicWithOutageFallback } from '../outage-fallback.js';
import { assessRequest, selectRequest } from './model.js';
import type { SpecialistDeps } from './run.js';

/** What triage hands a specialist: an issue number and the version it saw. No issue text. */
export const SpecialistJob = z
  .object({
    issue: z.number().int().positive().max(1_000_000),
    issueUpdatedAt: z.iso.datetime(),
  })
  .strict();
export type SpecialistJob = z.infer<typeof SpecialistJob>;

export const StoredResult = z.object({
  issue: z.number().int().positive().max(1_000_000),
  issueUpdatedAt: z.string().max(40),
  checkedAt: z.string().max(40),
  /** JSON, validated by the specialist before storage and again by triage on receipt. */
  result: z.string().max(100_000),
});
export type StoredResult = z.infer<typeof StoredResult>;

/** Triage parses what a specialist returns with this; RPC peers are still separate components. */
export const PendingResults = z.object({
  results: z.array(StoredResult).max(1000),
  errors: z.array(z.string().max(300)).max(20),
});
export type PendingResults = z.infer<typeof PendingResults>;

export interface SpecialistState {
  day: string | null;
  jobsToday: number;
  lastRunAt: string | null;
  lastErrors: string[];
  /** Set while a job runs, so a second alarm firing meanwhile does not take the same job. */
  workingSince?: string | null;
}

/**
 * Jobs (each one fast and one reasoning call, plus a Sol copy of each during an Anthropic outage)
 * per UTC day: bounds model spend.
 */
export const MAX_JOBS_PER_DAY = 10;
/**
 * The sandbox instance's daily jobs: higher, so several end-to-end runs in one day still reach the
 * specialists (operator, 2026-11-16). The sandbox repo is public, so anyone may file an issue there
 * (read as untrusted like any other), but its runs start only on demand (`/run` by an operator or
 * the CI service token); the cap bounds spend at 40 fast + 40 reasoning calls per specialist a day (doubled by the Sol
 * fallback during an Anthropic outage).
 */
export const MAX_JOBS_PER_DAY_SANDBOX = 40;
/**
 * A job whose model answer is unusable this many times is parked for PARK_MS. It is not deleted:
 * triage sends every pending issue again on each prepare, and a deleted job came back with
 * attempts 0, so giving up never held. A newer version of the issue resets the row and runs at once.
 */
export const MAX_ATTEMPTS = 4;
/**
 * Any other failure (gateway, GitHub, network) parks the job only after this many. The queue wakes
 * at triage's daily preparation, so that is about twelve days: an outage heals by itself, but an
 * issue whose text makes an
 * "infrastructure" failure every time (a guardrail block, a provider 400) cannot use up the daily
 * job budget for ever.
 */
export const MAX_FAILURES = 12;
/** `jobs.attempts` holds a weight: an unusable answer counts this much, any other failure 1. */
const UNUSABLE_WEIGHT = MAX_FAILURES / MAX_ATTEMPTS;
const PARK_MS = 30 * 86_400_000;
const MAX_ENQUEUE = 100;
/**
 * A failed job waits this long before it is tried again (it never retries in the same run, which
 * spent four reasoning calls in one minute on 2026-10-08). In practice: the next daily preparation.
 */
export const RETRY_AFTER_MS = 6 * 3_600_000;
/** A lock older than this is stale (the run crashed); longer than any single job. */
const WORK_LOCK_MS = 15 * 60_000;

/** True while another run holds the queue; a lock older than WORK_LOCK_MS is treated as stale. */
export function lockHeld(workingSince: string | null | undefined, now: number): boolean {
  const at = workingSince ? Date.parse(workingSince) : NaN;
  return !Number.isNaN(at) && now - at < WORK_LOCK_MS;
}

interface JobRow {
  issue: number;
  issue_updated_at: string;
  attempts: number;
}

interface ResultRow {
  issue: number;
  issue_updated_at: string;
  result: string;
  checked_at: string;
}

/** A stored result for the status view; one corrupt row must not take the whole view down. */
function parseStored(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return { unreadable: true };
  }
}

/**
 * A read-only agent that triage delegates single issues to. Jobs are queued in SQLite and worked
 * one per alarm, so a slow reasoning call never blocks triage and a crash loses nothing. Results
 * are kept until triage has put them in a digest.
 */
export abstract class SpecialistAgent extends CustodesAgent<AgentsEnv, SpecialistState> {
  override initialState: SpecialistState = {
    day: null,
    jobsToday: 0,
    lastRunAt: null,
    lastErrors: [],
  };

  /** Runs one job. Returns a validated result, or null when the issue no longer needs one. */
  protected abstract run(repo: string, issue: number, deps: SpecialistDeps): Promise<unknown>;

  /**
   * When a stored result asks to be reviewed again without any change to the issue (ADR 0019: the
   * end of the author's 2 days). The job is queued with that time as its "not before".
   */
  protected recheckAt(_result: unknown): string | null {
    return null;
  }

  /** True when a stored result still answers this job, so no model call is needed. */
  protected abstract isFresh(
    stored: { issueUpdatedAt: string; checkedAt: string },
    job: SpecialistJob,
    now: Date,
  ): boolean;

  private get repo(): string {
    return instanceOf(this.name).repo;
  }
  /** The daily job budget of this instance (higher on the sandbox). */
  protected jobsPerDay(): number {
    return instanceOf(this.name).sandbox ? MAX_JOBS_PER_DAY_SANDBOX : MAX_JOBS_PER_DAY;
  }

  private ensureSchema(): void {
    this.sql`CREATE TABLE IF NOT EXISTS jobs (
      issue            INTEGER PRIMARY KEY,
      issue_updated_at TEXT NOT NULL,
      enqueued_at      TEXT NOT NULL,
      attempts         INTEGER NOT NULL DEFAULT 0
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS results (
      issue            INTEGER PRIMARY KEY,
      issue_updated_at TEXT NOT NULL,
      result           TEXT NOT NULL,
      checked_at       TEXT NOT NULL,
      reported_at      TEXT
    )`;
  }

  /**
   * Called by triage over RPC at its daily preparation, with new jobs or an empty list: either way it wakes the
   * queue, so jobs left over (daily cap, infrastructure failure) resume without new work arriving.
   * Input is re-validated: an RPC caller is still another component.
   */
  async enqueue(jobs: unknown): Promise<{ queued: number }> {
    const parsed = z.array(SpecialistJob).max(MAX_ENQUEUE).safeParse(jobs);
    if (!parsed.success) return { queued: 0 };
    this.ensureSchema();
    const now = new Date();
    let queued = 0;
    for (const job of parsed.data) {
      const stored = this.sql<{ issue_updated_at: string; checked_at: string }>`
        SELECT issue_updated_at, checked_at FROM results WHERE issue = ${job.issue}`[0];
      if (
        stored &&
        this.isFresh(
          { issueUpdatedAt: stored.issue_updated_at, checkedAt: stored.checked_at },
          job,
          now,
        )
      )
        continue;
      this.sql`INSERT INTO jobs (issue, issue_updated_at, enqueued_at, attempts)
        VALUES (${job.issue}, ${job.issueUpdatedAt}, ${now.toISOString()}, 0)
        ON CONFLICT(issue) DO UPDATE SET
          attempts = CASE WHEN issue_updated_at = excluded.issue_updated_at THEN attempts ELSE 0 END,
          -- A newer issue version runs now, not at a recheck time or retry delay set for the old one.
          enqueued_at = CASE WHEN issue_updated_at = excluded.issue_updated_at THEN enqueued_at
            ELSE MIN(enqueued_at, excluded.enqueued_at) END,
          issue_updated_at = excluded.issue_updated_at`;
      queued++;
    }
    const pending = this.readyJobs(now);
    // Idempotent here: repeated wake-ups while a run is pending add no second alarm.
    if (pending > 0) await this.schedule(5, 'work', undefined, { idempotent: true });
    return { queued };
  }

  /** Alarm callback: works one job, then schedules the next while the daily budget lasts. */
  async work(): Promise<void> {
    const startedAt = Date.now();
    if (lockHeld(this.state.workingSince, startedAt)) return;
    this.setState({ ...this.state, workingSince: new Date(startedAt).toISOString() });
    let next: boolean;
    try {
      next = await this.workOne();
    } finally {
      this.setState({ ...this.state, workingSince: null });
    }
    // A plain schedule, not an idempotent one: that would match this run's own schedule row, return
    // it, and the chain would stop after one job (it did, 2026-10-01..06: one job per triage poll).
    if (next) await this.schedule(2, 'work');
  }

  /** Works the job at the head of the queue. Returns true when another job should follow. */
  private async workOne(): Promise<boolean> {
    try {
      await this.guard();
    } catch {
      return false; // halted: jobs stay queued
    }
    this.ensureSchema();
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const used = this.state.day === day ? this.state.jobsToday : 0;
    if (used >= this.jobsPerDay()) return false; // the first triage poll after midnight UTC resumes
    // enqueued_at doubles as "not before": a failed job is pushed into the future. Jobs that
    // never failed come first: an infrastructure failure ends the chain, so a failing job at the
    // head would stop the whole queue every day.
    const job = this.sql<JobRow>`SELECT issue, issue_updated_at, attempts FROM jobs
      WHERE enqueued_at <= ${now.toISOString()} ORDER BY attempts, enqueued_at, issue LIMIT 1`[0];
    if (!job) return false;
    const runId = crypto.randomUUID();
    this.setState({ ...this.state, day, jobsToday: used + 1, lastRunAt: now.toISOString() });
    let more = true;
    try {
      // Its own turn, in the same conversation as triage's (the issue): delegation is a queue.
      const turn = this.turn(this.repo, job.issue, runId);
      const result = await invokeAgent(turn, () =>
        this.run(this.repo, job.issue, this.deps(runId, turn)),
      );
      if (result === null) this.sql`DELETE FROM results WHERE issue = ${job.issue}`;
      else
        this.sql`INSERT INTO results (issue, issue_updated_at, result, checked_at, reported_at)
          VALUES (${job.issue}, ${job.issue_updated_at}, ${JSON.stringify(result)}, ${now.toISOString()}, NULL)
          ON CONFLICT(issue) DO UPDATE SET issue_updated_at = excluded.issue_updated_at,
            result = excluded.result, checked_at = excluded.checked_at, reported_at = NULL`;
      // Only this version's row: a newer version enqueued during the model call stays queued.
      this.sql`DELETE FROM jobs WHERE issue = ${job.issue}
        AND issue_updated_at = ${job.issue_updated_at}`;
      const recheck = result === null ? null : this.recheckAt(result);
      // Bounded: a recheck is at least a minute ahead and at most 30 days, whatever the result says.
      const at = recheck === null ? NaN : Date.parse(recheck);
      if (!Number.isNaN(at) && at > now.getTime() + 60_000 && at < now.getTime() + 30 * 86_400_000)
        this.sql`INSERT INTO jobs (issue, issue_updated_at, enqueued_at, attempts)
          VALUES (${job.issue}, ${job.issue_updated_at}, ${new Date(at).toISOString()}, 0)
          ON CONFLICT(issue) DO NOTHING`;
      console.log(
        JSON.stringify({
          event: `${this.manifest.id}.job`,
          runId,
          issue: job.issue,
          ok: true,
          skipped: result === null,
          ...(Number.isNaN(at) ? {} : { recheckAt: new Date(at).toISOString() }),
        }),
      );
    } catch (err) {
      if (err instanceof AgentHaltedError) return false;
      // Class, status and error type only: never model output or issue text.
      const what = describeError(err);
      // An unusable answer about this issue weighs UNUSABLE_WEIGHT, any other failure 1: four bad
      // answers park the job, an outage does not until it has failed MAX_FAILURES times.
      const attempts = job.attempts + (isInputSpecific(err) ? UNUSABLE_WEIGHT : 1);
      if (attempts >= MAX_FAILURES) {
        const parkedUntil = new Date(now.getTime() + PARK_MS).toISOString();
        this.sql`UPDATE jobs SET attempts = ${attempts}, enqueued_at = ${parkedUntil}
          WHERE issue = ${job.issue} AND issue_updated_at = ${job.issue_updated_at}`;
        this.recordError(`#${job.issue}: gave up for 30 days after repeated failures (${what})`);
      } else {
        // Not before RETRY_AFTER_MS, so one failing issue neither blocks the others nor burns
        // repeated model calls in the same run.
        const notBefore = new Date(now.getTime() + RETRY_AFTER_MS).toISOString();
        this.sql`UPDATE jobs SET attempts = ${attempts}, enqueued_at = ${notBefore}
          WHERE issue = ${job.issue} AND issue_updated_at = ${job.issue_updated_at}`;
        this.recordError(`#${job.issue}: ${what}`);
      }
      // Infrastructure failures stop the chain (the path is broken for every job); an unusable
      // answer about one issue does not.
      more = isInputSpecific(err);
      console.warn(
        JSON.stringify({
          event: `${this.manifest.id}.job`,
          runId,
          issue: job.issue,
          ok: false,
          what,
        }),
      );
    }
    return more && this.readyJobs(new Date()) > 0 && used + 1 < this.jobsPerDay();
  }

  private readyJobs(now: Date): number {
    return (
      this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM jobs
        WHERE enqueued_at <= ${now.toISOString()}`[0]?.n ?? 0
    );
  }

  /** Called by triage over RPC when it builds a digest. */
  pendingResults(): PendingResults {
    this.ensureSchema();
    const rows = this.sql<ResultRow>`SELECT issue, issue_updated_at, result, checked_at
      FROM results WHERE reported_at IS NULL ORDER BY issue`;
    return {
      results: rows.map((r) => ({
        issue: r.issue,
        issueUpdatedAt: r.issue_updated_at,
        checkedAt: r.checked_at,
        result: r.result,
      })),
      errors: this.state.lastErrors,
    };
  }

  /** Called by triage over RPC after the digest went out. */
  markReported(issues: unknown, stamp: unknown): void {
    const ok = z.array(z.number().int().positive()).max(1000).safeParse(issues);
    const at = z.iso.datetime().safeParse(stamp);
    if (!ok.success || !at.success) return;
    this.ensureSchema();
    for (const issue of ok.data)
      this.sql`UPDATE results SET reported_at = ${at.data} WHERE issue = ${issue}`;
    this.setState({ ...this.state, lastErrors: [] });
  }

  override async onRequest(request: Request): Promise<Response> {
    const refused = noSuchAction(request);
    if (refused) return refused;
    this.ensureSchema();
    const ready = this.readyJobs(new Date());
    return Response.json({
      manifest: this.manifest,
      state: this.state,
      killSwitch: await this.haltState(),
      // Jobs that can run now. Rechecks, retries and parked jobs wait for their time (`waiting`).
      queued: ready,
      waiting: (this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM jobs`[0]?.n ?? 0) - ready,
      // Validated, sanitised results (the digest shows the same); operators only, through Access.
      recent: this.sql<{ issue: number; checked_at: string; result: string }>`SELECT issue,
        checked_at, result FROM results ORDER BY checked_at DESC LIMIT 20`.map((r) => ({
        issue: r.issue,
        checkedAt: r.checked_at,
        result: parseStored(r.result),
      })),
    });
  }

  private recordError(e: string): void {
    this.setState({ ...this.state, lastErrors: [e, ...this.state.lastErrors].slice(0, 20) });
  }

  /** Set by tests only: the model calls' fetch. */
  private modelFetch: typeof fetch | undefined;

  private deps(runId: string, turn: Turn): SpecialistDeps {
    // Anthropic, with GPT-6.2 Sol when Anthropic has an outage (not on a 4xx, #168 M1).
    const cfg = {
      accountId: this.env.AI_GATEWAY_ACCOUNT_ID,
      gatewayId: this.env.AI_GATEWAY_ID,
      gatewayToken: this.env.AI_GATEWAY_TOKEN,
      ...(this.modelFetch ? { fetchImpl: this.modelFetch } : {}),
    };
    const guard = () => this.guard();
    const agentId = this.manifest.id;
    const fast = anthropicWithOutageFallback({ cfg, guard, agentId, reasoningEffort: 'low' });
    const reasoning = anthropicWithOutageFallback({ cfg, guard, agentId });
    const meta = (issue: number) => ({ agentId: this.manifest.id, runId, issue: String(issue) });
    return {
      reader: new BrokerGitHubReader(this.broker, this.manifest.id, runId, turn),
      select: async (system, user, issue) => {
        await this.guard();
        return AnthropicGateway.text(await fast(selectRequest(system, user, meta(issue)), turn));
      },
      assess: async (system, user, issue) => {
        await this.guard();
        return AnthropicGateway.text(
          await reasoning(assessRequest(system, user, meta(issue)), turn),
        );
      },
    };
  }
}
