import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/backlog-review-worker.js';
import { CRON_BACKLOG_REVIEW, CRON_BACKLOG_SUMMARY } from '../src/crons.js';
import type { AgentsEnv } from '../src/env.js';
import { INSTANCES, OWASP_INSTANCE } from '../src/instances.js';
import { testKillSwitch } from './helpers/halt-state.js';

/**
 * The custodes-backlog-review entry point's cron (#132, switched on 2026-12-01). Runs against the
 * agents test env; its own Worker config, cron included, is pinned by bindings.test. The agent is
 * halted, so each run stops at guard() before any read or model call (no network).
 */
const testEnv = env as AgentsEnv;
const tick = (cron: string) =>
  worker.scheduled({ cron, scheduledTime: 0, noRetry: () => undefined }, testEnv);

/** The cron's per-instance run log lines (JSON only; other logs are skipped). */
const cronLines = (log: { mock: { calls: unknown[][] } }) =>
  log.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((l) => l['event'] === 'cron' && l['agent'] === 'backlog-review');

afterEach(async () => {
  vi.restoreAllMocks();
  await testKillSwitch().resume('backlog-review');
});

describe('custodes-backlog-review cron', () => {
  it('ignores unknown crons', async () => {
    const warn = vi.spyOn(console, 'warn');
    const log = vi.spyOn(console, 'log');
    await tick('* * * * *');
    expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'cron.unknown', cron: '* * * * *' }));
    expect(cronLines(log)).toEqual([]);
  });

  it('runs every real instance, never the sandbox, through the kill switch', async () => {
    await testKillSwitch().halt('backlog-review', 'test', 'tester');
    const log = vi.spyOn(console, 'log');
    await tick(CRON_BACKLOG_REVIEW);
    const runs = cronLines(log);
    const real = Object.entries(INSTANCES)
      .filter(([, i]) => !i.sandbox)
      .map(([name]) => name);
    expect(real).toEqual([OWASP_INSTANCE]);
    expect(runs.map((r) => r['instance'])).toEqual(real);
    // Halted: the run is refused by guard(), not run.
    for (const r of runs) expect(r).toMatchObject({ ok: false, detail: 'AgentHaltedError' });
  });

  it('sends the summary only at the Warsaw hour, and stops at the kill switch (#132 cutover)', async () => {
    await testKillSwitch().halt('backlog-review', 'test', 'tester');
    const log = vi.spyOn(console, 'log');
    const at = (iso: string) =>
      worker.scheduled(
        { cron: CRON_BACKLOG_SUMMARY, scheduledTime: Date.parse(iso), noRetry: () => undefined },
        testEnv,
      );
    // 05:00 UTC in January is 06:00 in Warsaw: not the hour, nothing read.
    await at('2026-01-15T05:00:00Z');
    // 06:00 UTC in January is 07:00: the summary runs, and the halt stops it before any read.
    await at('2026-01-15T06:00:00Z');
    expect(cronLines(log).map((r) => [r['instance'], r['detail']])).toEqual([
      [OWASP_INSTANCE, 'not the hour'],
      [OWASP_INSTANCE, 'AgentHaltedError'],
    ]);
  });
});
