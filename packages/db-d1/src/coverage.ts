import { and, desc, eq, sql } from "drizzle-orm";
import type { Monitor, Repo, Scope, TimeCoverage } from "@openuptime/repo";
import { type Db, inArray, batch, clock, insertWhere, assertion, clearAssertion, isConflict, decode } from "./client";
import * as s from "./schema";

export const recordObservation = async (db: Db, m: Monitor, result: Parameters<Repo["recordObservation"]>[1], options: Parameters<Repo["recordObservation"]>[2] = {}) =>
  !!(await append(db, m, result, options));
export const recordHeartbeatObservation = (db: Db, m: Monitor) => append(db, m, { ok: true }, { heartbeatPing: true });

async function append(db: Db, snapshot: Monitor, result: Parameters<Repo["recordObservation"]>[1], options: { generation?: number; heartbeatPing?: boolean }): Promise<Monitor | null> {
  const completedAt = Date.now();
  const [read] = await db.select({ m: s.monitor, version: sql<number>`coalesce((select revision from d1_monitor_revision where monitor_id = ${s.monitor.id}), 0)` }).from(s.monitor).where(eq(s.monitor.id, snapshot.id));
  const current = read?.m;
  if (!current || current.paused || (options.heartbeatPing ? current.type !== "heartbeat" : current.coverageRevision !== (snapshot.coverageRevision ?? 0))) return null;
  const generation = options.generation;
  if (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0 || generation > current.runGeneration || generation <= current.coverageGeneration)) return null;
  const [[{ at: databaseTime }], [last]] = await Promise.all([
    db.all<{ at: number }>(sql`select ${clock} as at`),
    db.select().from(s.monitorObservation).where(eq(s.monitorObservation.monitorId, current.id)).orderBy(desc(s.monitorObservation.observedAt), desc(s.monitorObservation.id)).limit(1),
  ]);
  const at = new Date(Math.max(Math.min(completedAt, databaseTime), Math.min(last?.observedAt.getTime() ?? 0, databaseTime)));
  if (current.type === "heartbeat" && !options.heartbeatPing) {
    if (current.coverageHeartbeatVersion !== (snapshot.coverageHeartbeatVersion ?? 0)) return null;
    if (!result.ok && last?.revision === current.coverageRevision && ["up", "degraded"].includes(last.state) && last.validUntil && last.validUntil > at) return null;
  }
  const windows = await db.all<{ end: number }>(sql`select max(ends_at) as end from maintenance_window
    where organization_id = ${current.organizationId} and (project_id is null or project_id = ${current.projectId})
      and starts_at <= ${+at} and ends_at > ${+at}
      and (json_array_length(monitor_ids) = 0 or exists (select 1 from json_each(monitor_ids) where value = ${current.id}))`);
  const maintenanceUntil = windows[0]?.end == null ? null : new Date(windows[0].end);
  const state = !result.ok ? "down" : result.degraded || (result.latencyMs != null && result.latencyMs > current.slowThresholdMs) ? "degraded" : "up";
  const duration = current.type === "heartbeat" ? (current.intervalSec + current.graceSec) * 1000 : current.intervalSec * 1000 + current.timeoutMs + 60_000;
  const validUntil = new Date(+at + duration);
  const merge = !!last && last.state === state && last.revision === current.coverageRevision && last.validUntil !== null && last.validUntil >= at
    && (last.maintenanceUntil?.getTime() ?? null) === (maintenanceUntil?.getTime() ?? null);
  // The fence covers the monitor and the last observation read. A competing write either wins completely or is discarded.
  const unchanged = sql`exists (select 1 from monitor where id = ${current.id} and not paused and coverage_revision = ${current.coverageRevision}
    and coalesce((select revision from d1_monitor_revision where monitor_id = ${current.id}), 0) = ${read.version}
    and coverage_generation = ${current.coverageGeneration} and run_generation = ${current.runGeneration} and coverage_heartbeat_version = ${current.coverageHeartbeatVersion})
    and (select id from monitor_observation where monitor_id = ${current.id} order by observed_at desc, id desc limit 1) is ${last?.id ?? null}`;
  const insert = insertWhere(s.monitorObservation, { monitorId: current.id, observedAt: at, state, validUntil, maintenanceUntil,
    revision: current.coverageRevision, generation, intervalSec: current.intervalSec, graceSec: current.graceSec, timeoutMs: current.timeoutMs });
  const monitorUpdate = options.heartbeatPing
    ? db.update(s.monitor).set({ coverageHeartbeatVersion: current.coverageHeartbeatVersion + 1,
      consecutiveSuccesses: sql`min(${s.monitor.consecutiveSuccesses} + 1, ${s.monitor.recoveryThreshold})`, consecutiveFailures: 0,
      lastCheckedAt: at, nextCheckAt: sql`${clock} + (${s.monitor.intervalSec} + ${s.monitor.graceSec}) * 1000`,
      status: current.status === "down" ? "down" : "up", ...(current.status !== "down" && current.status !== "up" ? { statusChangedAt: at } : {}) })
      .where(eq(s.monitor.id, current.id)).returning().getSQL()
    : db.update(s.monitor).set({ coverageGeneration: generation ?? current.coverageGeneration }).where(eq(s.monitor.id, current.id)).returning().getSQL();
  try {
    const queries = [assertion(unchanged),
      sql`update monitor_observation set valid_until = valid_until - (observed_at - ${databaseTime}), observed_at = ${databaseTime} where monitor_id = ${current.id} and observed_at > ${databaseTime}`,
      merge ? db.update(s.monitorObservation).set({ validUntil, generation: generation ?? last.generation }).where(eq(s.monitorObservation.id, last.id)).getSQL() : insert,
      monitorUpdate, clearAssertion];
    const results = await batch(db, queries);
    return decode(s.monitor, results[3])[0] ?? null;
  } catch (e) { if (isConflict(e)) return null; throw e; }
}

export async function timeCoverage(db: Db, orgId: string, monitorId: string, scope: Scope, days: 7 | 30, now = new Date()): Promise<TimeCoverage | null> {
  if (days !== 7 && days !== 30) throw new Error("Coverage window must be 7 or 30 days");
  const [owned] = await db.select({ id: s.monitor.id }).from(s.monitor).where(and(eq(s.monitor.id, monitorId), eq(s.monitor.organizationId, orgId), scope ? inArray(s.monitor.projectId, scope) : undefined));
  if (!owned) return null;
  const from = new Date(+now - days * 86400000);
  const rows = await db.all<{ state: string; ms: number; maintenance_ms: number }>(sql`with events as (
    select * from (select * from monitor_observation where monitor_id = ${monitorId} and observed_at < ${+from} order by observed_at desc, id desc limit 1)
    union all select * from monitor_observation where monitor_id = ${monitorId} and observed_at >= ${+from} and observed_at < ${+now}
  ), spans as (
    select state, maintenance_until, max(observed_at, ${+from}) as lo,
      min(lead(observed_at, 1, ${+now}) over (order by observed_at, id), coalesce(valid_until, ${+now}), ${+now}) as hi from events
  ) select state, sum(max(0, hi-lo)) as ms,
    sum(case when maintenance_until is not null then max(0, min(hi, maintenance_until)-lo) else 0 end) as maintenance_ms
    from spans group by state`);
  const states = { up: 0, down: 0, degraded: 0, paused: 0, unknown: 0 };
  let observedMaintenanceMs = 0;
  for (const row of rows) {
    if (row.state === "up" || row.state === "down" || row.state === "degraded" || row.state === "paused") states[row.state] = row.ms;
    observedMaintenanceMs += row.maintenance_ms;
  }
  const totalMs = +now - +from;
  states.unknown = Math.max(0, totalMs - states.up - states.down - states.degraded - states.paused);
  return { from: from.toISOString(), to: now.toISOString(), totalMs, states, observedMaintenanceMs, policy: "bounded-observation-v1" };
}
