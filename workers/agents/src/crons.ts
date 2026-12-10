/**
 * Must match `triggers.crons` in workers/triage/wrangler.jsonc and workers/pr-gate/wrangler.jsonc,
 * CRON_BACKLOG_REVIEW in workers/backlog-review/wrangler.jsonc (bindings.test) and
 * CRON_SELF_IMPROVEMENT in workers/self-improvement/wrangler.jsonc (self-improvement-worker.test).
 */
export const CRON_TRIAGE_POLL = '17 */4 * * *';
/** Daily, before the digest: fresh poll plus specialist reviews of everything the digest will show. */
export const CRON_TRIAGE_PREPARE = '30 5 * * *';
export const CRON_TRIAGE_DIGEST = '0 7 * * *';
/** backlog-review (#132 v1): hourly, code-only check; a model runs only when an issue is due. */
export const CRON_BACKLOG_REVIEW = '41 * * * *';
/**
 * backlog-review's summary e-mail (#132 cutover): 07:00 and 16:00 in Warsaw, at both UTC hours of
 * each (CET and CEST); the agent sends only when the Warsaw hour is 7 or 16 (`isSummaryHour`).
 */
export const CRON_BACKLOG_SUMMARY = '0 5,6,14,15 * * *';
/** self-improvement (#133, ADR 0029): weekly, Monday 06:00 UTC. */
export const CRON_SELF_IMPROVEMENT = '0 6 * * 1';
