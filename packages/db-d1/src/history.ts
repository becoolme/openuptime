import type { Repo } from "@openuptime/repo";
import { FIELD_CHANGE_HISTORY_RETENTION_DAYS, SERVER_METRIC_RETENTION_DAYS, DEFAULT_ALERT_LOG_DAYS, DEFAULT_CHECK_RETENTION_DAYS, PUSH_DEVICE_STALE_DAYS, ROLLUP_RETENTION_DAYS } from "@openuptime/repo";
import { sql } from "drizzle-orm";
import { type Db, batch, clock, insertWhere } from "./client";
import * as s from "./schema";

function rollup(table: typeof s.checkRollup | typeof s.checkDailyRollup, monitorId: string, ok: boolean, latency: number | null, bucket: number) {
  return sql`insert into ${table} (monitor_id, bucket, total, ok, latency_sum, latency_n) values (${monitorId}, ${bucket}, 1, ${ok ? 1 : 0}, ${latency ?? 0}, ${latency == null ? 0 : 1})
    on conflict (monitor_id, bucket) do update set total = total + 1, ok = ok + excluded.ok, latency_sum = latency_sum + excluded.latency_sum, latency_n = latency_n + excluded.latency_n`;
}
function region(monitorId: string, value: Parameters<Repo["recordRegionResults"]>[1][number], at: number) {
  return sql`insert into check_region_rollup (monitor_id, region, bucket, total, ok, latency_sum, latency_n)
    values (${monitorId}, ${value.region}, ${Math.floor(at / 3600000) * 3600000}, 1, ${value.ok ? 1 : 0}, ${value.ok ? value.latencyMs ?? 0 : 0}, ${value.ok && value.latencyMs != null ? 1 : 0})
    on conflict (monitor_id, bucket, region) do update set total = total + 1, ok = ok + excluded.ok,
      latency_sum = latency_sum + excluded.latency_sum, latency_n = latency_n + excluded.latency_n`;
}
export function checkQueries(r: Parameters<Repo["recordCheck"]>[0], at: number) {
  const latency = r.latencyMs ?? null;
  return [insertWhere(s.checkResult, { ...r, checkedAt: new Date(at) }),
    rollup(s.checkRollup, r.monitorId, r.ok, latency, Math.floor(at / 3600000) * 3600000),
    rollup(s.checkDailyRollup, r.monitorId, r.ok, latency, Math.floor(at / 86400000) * 86400000),
    region(r.monitorId, { ...r, region: r.region ?? "auto" }, at)];
}
const PURGE_BATCH = 10;

export function regionQueries(monitorId: string, results: Parameters<Repo["recordRegionResults"]>[1], summary: Parameters<Repo["recordRegionResults"]>[2], at: number) {
  return [...results.flatMap(r => {
    const { metricValues, ...check } = r;
    return [insertWhere(s.checkResult, { ...check, metrics: metricValues ?? null, monitorId, checkedAt: new Date(at) }), region(monitorId, r, at)];
  }),
    rollup(s.checkRollup, monitorId, summary.ok, summary.latencyMs ?? null, Math.floor(at / 3600000) * 3600000),
    rollup(s.checkDailyRollup, monitorId, summary.ok, summary.latencyMs ?? null, Math.floor(at / 86400000) * 86400000)];
}

export function historyRepo(db: Db): Pick<Repo, "recordCheck" | "recordRegionResults" | "purgeExpired" | "endStuckWork"> {
  return {
    async recordCheck(r) {
      // The Worker clock places the row and its rollup buckets; reading D1's clock first would cost a round trip per check.
      await batch(db, checkQueries(r, Date.now()));
    },
    async recordRegionResults(monitorId, results, summary) {
      if (!results.length) return;
      const at = Date.now();
      await batch(db, regionQueries(monitorId, results, summary, at));
    },
    async purgeExpired() {
      // Seek each monitor's expiry range; a workspace with long retention does not force a scan of all raw checks.
      const monitors = await db.all<{ id: string; days: number }>(sql`select m.id, coalesce(w.check_retention_days, ${DEFAULT_CHECK_RETENTION_DAYS}) as days
        from monitor m left join workspace_setting w on w.organization_id = m.organization_id`);
      // Each batch is one D1 transaction; small batches keep a large backlog within D1's per-request limits and let
      // earlier batches commit even if a later one fails.
      for (let offset = 0; offset < monitors.length; offset += PURGE_BATCH) {
        await batch(db, monitors.slice(offset, offset + PURGE_BATCH).flatMap(m => [
          sql`delete from check_result where id in (select id from check_result where monitor_id = ${m.id} and checked_at < ${clock} - ${m.days * 86400000} order by checked_at limit 10000)`,
          sql`delete from monitor_observation where id in (select id from monitor_observation where monitor_id = ${m.id} and observed_at < ${clock} - 3024000000
            and id <> (select id from monitor_observation where monitor_id = ${m.id} and observed_at < ${clock} - 3024000000 order by observed_at desc, id desc limit 1) order by observed_at limit 10000)`,
        ]));
      }
      const orgs = await db.all<{ id: string; days: number }>(sql`select o.id, coalesce(w.alert_log_retention_days, ${DEFAULT_ALERT_LOG_DAYS}) as days from organization o left join workspace_setting w on w.organization_id = o.id`);
      for (let offset = 0; offset < orgs.length; offset += PURGE_BATCH) await batch(db, orgs.slice(offset, offset + PURGE_BATCH).map(o =>
        sql`delete from alert_delivery where id in (select d.id from alert_delivery d where d.organization_id = ${o.id} and d.created_at < ${clock} - ${o.days * 86400000}
          and not exists (select 1 from mcp_alert_outbox q where q.delivery_id = d.id and q.status in ('pending', 'leased')) order by d.created_at limit 10000)`));
      for (const query of [
        sql`delete from check_rollup where rowid in (select rowid from check_rollup where bucket < ${clock} - ${ROLLUP_RETENTION_DAYS * 86400000} order by bucket limit 10000)`,
        sql`delete from check_daily_rollup where rowid in (select rowid from check_daily_rollup where bucket < ${clock} - ${ROLLUP_RETENTION_DAYS * 86400000} order by bucket limit 10000)`,
        sql`delete from check_region_rollup where rowid in (select rowid from check_region_rollup where bucket < ${clock} - ${ROLLUP_RETENTION_DAYS * 86400000} order by bucket limit 10000)`,
        sql`delete from idempotency_key where id in (select id from idempotency_key where created_at < ${clock} - 86400000 limit 10000)`,
        sql`delete from rate_limit where key in (select key from rate_limit where window_start < ${clock} - 86400000 limit 10000)`,
        sql`delete from rdap_cache where key in (select key from rdap_cache where expires_at < ${clock} - 604800000 limit 10000)`,
        sql`delete from push_device where id in (select id from push_device where last_seen_at < ${clock} - ${PUSH_DEVICE_STALE_DAYS * 86400000} limit 10000)`,
        sql`delete from server_metric where id in (select id from server_metric where ts < ${clock} - ${SERVER_METRIC_RETENTION_DAYS * 86400000} order by ts limit 10000)`,
        sql`delete from probe_job where id in (select id from probe_job where expires_at < ${clock} - 86400000 limit 10000)`,
        sql`delete from field_change_event where id in (select id from field_change_event where changed_at < ${clock} - ${FIELD_CHANGE_HISTORY_RETENTION_DAYS * 86400000} limit 10000)`,
      ]) await db.run(query);
    },
    async endStuckWork(o) {
      const [row] = await db.all<{ overdue: number }>(sql`select count(*) as overdue from monitor where not paused and next_check_at < ${clock} - ${o.overdueSec * 1000}`);
      return { ended: 0, overdue: row.overdue };
    },
  };
}
