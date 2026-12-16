import { metrics, type MetricLabels } from "@openuptime/kit/metrics";

/**
 * API counters and gauges for the claim → queue → check → deliver funnel, on top of the shared in-memory registry
 * (see `@openuptime/kit/metrics`). Everything here is per-process: it resets on restart (and per isolate on
 * Workers), which the `/internal/metrics` documentation states.
 *
 * Series (label values come from bounded sets only — monitor type, outcome, region, delivery kind):
 * - `openuptime_checks_claimed_total` — monitors leased by a scheduler tick.
 * - `openuptime_checks_queued_total` — monitors handed to the check queue (queue mode; inline ticks count the
 *   same monitors as claimed and run them in the tick).
 * - `openuptime_check_outcomes_total{type,outcome}` — accepted checks by monitor type; outcome is `ok`, `failed`
 *   or `inconclusive` (the prober could not tell, so nothing was recorded).
 * - `openuptime_check_errors_total{type}` — checks that threw instead of producing an outcome.
 * - `openuptime_check_queue_depth` (gauge) — checks waiting or running in this process (Node server only; on
 *   Workers queue depth is Cloudflare's to report).
 * - `openuptime_delivery_retries_total{kind}` — failed deliveries claimed for retry by the retry sweep.
 * - `openuptime_delivery_exhausted_total{kind}` — deliveries given up on after their attempt budget.
 * - `openuptime_delivery_skipped_total{kind}` — deliveries deliberately not sent (allowance or policy said no).
 * - `openuptime_credit_denials_total` — checks skipped because the workspace's credit allowance was used up.
 * - `openuptime_email_denials_total{reason}` — emails not sent; reason is `quota` (allowance used up) or
 *   `policy` (the subscriber/routing policy refused).
 * - `openuptime_probe_unreachable_total{region}` — region runs a probe could not answer.
 * - `openuptime_probe_last_seen_timestamp_seconds{region}` (gauge) — when a probe last answered a check.
 * - `openuptime_scheduler_ticks_total{outcome}` — scheduler ticks by `ok`/`error`.
 * - `openuptime_scheduler_last_tick_timestamp_seconds` (gauge) — when the last tick completed.
 * - `openuptime_scheduler_tick_age_seconds` (gauge) — seconds since that tick, computed when metrics are rendered.
 */

export { metrics };

export const inc = (name: string, by = 1, labels?: MetricLabels) => metrics.inc(name, by, labels);
export const setGauge = (name: string, value: number, labels?: MetricLabels) => metrics.set(name, value, labels);

/** In-process check queue depth for the Node server (waiting + running checks). */
export const setCheckQueueDepth = (depth: number) => metrics.set("openuptime_check_queue_depth", depth);

/** A scheduler tick completed this long ago is stale: the Node loop ticks every 30 s, the Workers cron every minute. */
export const SCHEDULER_STALE_MS = 5 * 60_000;

let schedulerExpected = false;
let expectedSince = 0;
let lastTickStartedAt = 0;
let lastTickFinishedAt = 0;

/**
 * Mark that this process runs the scheduler loop itself (the Docker/Node server, the dev server). Only then does
 * readiness judge tick freshness: on Workers each isolate may serve HTTP without ever running the cron tick, so a
 * missing tick there says nothing about the deployment.
 */
export function expectSchedulerTicks(now = Date.now()) {
  if (!schedulerExpected) {
    schedulerExpected = true;
    expectedSince = now;
    if (!lastTickFinishedAt) lastTickFinishedAt = now;
  }
}

/** A tick started (success or failure is recorded when it finishes). */
export function noteSchedulerTickStarted(now = Date.now()) {
  lastTickStartedAt = now;
}

/** A tick finished; only a clean finish refreshes the freshness timestamp readiness and the gauges report. */
export function noteSchedulerTickFinished(ok: boolean, now = Date.now()) {
  if (ok) {
    lastTickFinishedAt = now;
    metrics.set("openuptime_scheduler_last_tick_timestamp_seconds", Math.floor(now / 1000));
  }
  metrics.inc("openuptime_scheduler_ticks_total", 1, { outcome: ok ? "ok" : "error" });
}

export interface SchedulerStatus {
  expected: boolean;
  lastTickAt: string | null;
  lastTickStartedAt: string | null;
  ageMs: number | null;
  stale: boolean;
}

/** Freshness of the in-process scheduler loop: `stale` only when the loop is expected here and overdue. */
export function schedulerStatus(now = Date.now()): SchedulerStatus {
  const ageMs = lastTickFinishedAt ? now - lastTickFinishedAt : null;
  const stale = schedulerExpected && (ageMs === null ? now - expectedSince > SCHEDULER_STALE_MS : ageMs > SCHEDULER_STALE_MS);
  return {
    expected: schedulerExpected,
    lastTickAt: lastTickFinishedAt ? new Date(lastTickFinishedAt).toISOString() : null,
    lastTickStartedAt: lastTickStartedAt ? new Date(lastTickStartedAt).toISOString() : null,
    ageMs,
    stale,
  };
}

/** Prometheus text for `GET /internal/metrics`, with the tick-age gauge computed at scrape time. */
export function renderMetrics(now = Date.now()): string {
  const age = lastTickFinishedAt ? (now - lastTickFinishedAt) / 1000 : null;
  const extra = [
    "# TYPE openuptime_scheduler_tick_age_seconds gauge",
    ...(age !== null ? [`openuptime_scheduler_tick_age_seconds ${age}`] : []),
    "# TYPE openuptime_scheduler_expected gauge",
    `openuptime_scheduler_expected ${schedulerExpected ? 1 : 0}`,
  ].join("\n");
  return `${metrics.render()}${extra}\n`;
}

/** A JSON-shaped copy of every series plus the scheduler state (used by tests and the readiness handler). */
export function metricsSnapshot(now = Date.now()) {
  return { ...metrics.snapshot(), scheduler: schedulerStatus(now) };
}

/** Forget every series and the scheduler state (tests). */
export function resetMetrics() {
  metrics.reset();
  schedulerExpected = false;
  expectedSince = 0;
  lastTickStartedAt = 0;
  lastTickFinishedAt = 0;
}
