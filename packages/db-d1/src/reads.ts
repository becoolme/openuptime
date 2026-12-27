import type { Repo } from "@openuptime/repo";
import { and, asc, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { type Db, inArray } from "./client";
import * as s from "./schema";
import { publicMonitorStatus } from "./public-monitor-status";

export function readRepo(db: Db): Pick<Repo, "listMonitors" | "monitorDetail" | "statusBoard"> {
  return {
    async listMonitors(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      const list = await db.select().from(s.monitor).where(and(eq(s.monitor.organizationId, orgId), inArray(s.monitor.projectId, ids))).orderBy(asc(s.monitor.name));
      if (!list.length) return [];
      // Separate index seeks stop at thirty samples per monitor; no window over a day's raw checks.
      const since = new Date(Date.now() - 86400000);
      const stats = await db.select({ id: s.checkRollup.monitorId, n: sql<number>`sum(${s.checkRollup.total})`, ok: sql<number>`sum(${s.checkRollup.ok})`,
        latency: sql<number>`sum(${s.checkRollup.latencySum})`, latencyN: sql<number>`sum(${s.checkRollup.latencyN})` }).from(s.checkRollup)
        .where(and(inArray(s.checkRollup.monitorId, db.select({ id: s.monitor.id }).from(s.monitor).where(and(eq(s.monitor.organizationId, orgId), inArray(s.monitor.projectId, ids)))), gte(s.checkRollup.bucket, since))).groupBy(s.checkRollup.monitorId);
      const series = await db.$client.batch<{ latency_ms: number | null }>(list.map(m => db.$client.prepare("select latency_ms from check_result where monitor_id = ? and checked_at >= ? order by checked_at desc, id desc limit 30").bind(m.id, +since)));
      const byId = new Map(stats.map(r => [r.id, r]));
      const hours = await db.select().from(s.checkRollup)
        .where(and(inArray(s.checkRollup.monitorId, list.map(m => m.id)), gte(s.checkRollup.bucket, since)));
      const thisHour = Math.floor(Date.now() / 36e5);
      const hourly = new Map<string, (number | null)[]>();
      for (const r of hours) {
        const slot = 23 - (thisHour - Math.floor(new Date(r.bucket).getTime() / 36e5));
        if (slot < 0 || slot > 23 || !r.total) continue;
        const row = hourly.get(r.monitorId) ?? hourly.set(r.monitorId, Array<number | null>(24).fill(null)).get(r.monitorId)!;
        row[slot] = r.ok / r.total;
      }
      return list.map((m, i) => {
        const st = byId.get(m.id);
        return { ...m, hourly: hourly.get(m.id) ?? Array<number | null>(24).fill(null), uptime24h: st?.n ? Math.round(st.ok / st.n * 10000) / 100 : null,
          avgLatency24h: st?.latencyN ? Math.round(st.latency / st.latencyN) : null,
          spark: series[i].results.map(row => row.latency_ms == null ? null : Number(row.latency_ms)).reverse() };
      });
    },
    async monitorDetail(orgId, monitorId, scope) {
      const [visible] = await db.select({ id: s.monitor.id }).from(s.monitor)
        .where(and(eq(s.monitor.id, monitorId), eq(s.monitor.organizationId, orgId), scope ? inArray(s.monitor.projectId, scope) : undefined));
      if (!visible) return null;
      const day = Date.now() - 86400000; const hourBoundary = Math.ceil(day / 3600000) * 3600000; const week = day - 6 * 86400000;
      const [results, [stats], [percentile], incidents, regions] = await Promise.all([
        db.select().from(s.checkResult).where(eq(s.checkResult.monitorId, monitorId)).orderBy(desc(s.checkResult.checkedAt), desc(s.checkResult.id)).limit(120),
        db.all<{ n24: number; ok24: number; n7: number; ok7: number; avg24: number | null }>(sql`select
          coalesce(sum(total) filter (where bucket >= ${day}), 0) as n24, coalesce(sum(ok) filter (where bucket >= ${day}), 0) as ok24,
          coalesce(sum(total), 0) as n7, coalesce(sum(ok), 0) as ok7,
          round(sum(latency_sum) filter (where bucket >= ${day}) * 1.0 / nullif(sum(latency_n) filter (where bucket >= ${day}), 0)) as avg24
          from check_rollup where monitor_id = ${monitorId} and bucket >= ${week}`),
        // Exact P95 retains the existing semantics; only this statistic needs the day's raw latency values.
        db.all<{ p95: number | null }>(sql`with samples as (
          select latency_ms, row_number() over (order by latency_ms) - 1 as rn, count(*) over () as n
          from check_result where monitor_id = ${monitorId} and checked_at >= ${day} and latency_ms is not null
        ) select round(min(latency_ms) + (max(latency_ms) - min(latency_ms)) * ((max(n) - 1) * 0.95 - cast((max(n) - 1) * 0.95 as integer))) as p95
          from samples where rn = cast((n-1)*0.95 as integer) or rn = cast((n-1)*0.95 as integer) + 1`),
        db.select().from(s.incident).where(eq(s.incident.monitorId, monitorId)).orderBy(desc(s.incident.startedAt)).limit(5),
        db.all<{ region: string; n: number; ok_n: number; avg: number | null }>(sql`with totals as (
          select region, total, ok, latency_sum, latency_n from check_region_rollup where monitor_id = ${monitorId} and bucket >= ${hourBoundary}
          union all select region, count(*), count(*) filter (where ok), coalesce(sum(latency_ms) filter (where ok), 0), count(latency_ms) filter (where ok)
            from check_result where monitor_id = ${monitorId} and checked_at >= ${day} and checked_at < ${hourBoundary} group by region
        ) select region, sum(total) as n, sum(ok) as ok_n, round(sum(latency_sum) * 1.0 / nullif(sum(latency_n), 0)) as avg from totals group by region order by region`),
      ]);
      const pct = (ok: number, n: number) => n ? Math.round(ok / n * 10000) / 100 : null;
      return { results, incidents, stats: { uptime24h: pct(stats.ok24, stats.n24), uptime7d: pct(stats.ok7, stats.n7), avg24h: stats.avg24, p95: percentile.p95 },
        regionStats: regions.map(r => { const last = results.find(x => x.region === r.region);
          return { region: r.region, checks24h: r.n, uptime24h: pct(r.ok_n, r.n), avgLatency24h: r.avg,
            last: last ? { ok: last.ok, statusCode: last.statusCode, latencyMs: last.latencyMs, error: last.error, checkedAt: last.checkedAt } : null }; }) };
    },
    async statusBoard(page) {
      const shown = db.select({ id: s.statusPageComponent.monitorId }).from(s.statusPageComponent)
        .where(and(eq(s.statusPageComponent.statusPageId, page.id), eq(s.statusPageComponent.visible, true)));
      const comps = await db.select({ c: s.statusPageComponent, m: s.monitor }).from(s.statusPageComponent).innerJoin(s.monitor, eq(s.monitor.id, s.statusPageComponent.monitorId))
        .where(and(eq(s.statusPageComponent.statusPageId, page.id), eq(s.statusPageComponent.visible, true))).orderBy(asc(s.statusPageComponent.position));
      const firstRows = comps.length ? await db.$client.batch<{ bucket: number }>(comps.map(({ m }) => db.$client.prepare("select bucket from check_rollup where monitor_id = ? order by bucket limit 1").bind(m.id))) : [];
      const starts = firstRows.flatMap(r => r.results.map(row => row.bucket));
      const first = starts.length ? Math.min(...starts) : null;
      const hourly = first == null || Date.now() - first < 4 * 86400000;
      const rollup = hourly ? s.checkRollup : s.checkDailyRollup;
      const days = await db.select({ monitorId: rollup.monitorId, day: sql<string>`strftime(${hourly ? "%Y-%m-%dT%H" : "%Y-%m-%d"}, ${rollup.bucket} / 1000, 'unixepoch')`, total: rollup.total, ok: rollup.ok })
        .from(rollup).where(and(inArray(rollup.monitorId, shown), gte(rollup.bucket, new Date(Date.now() - 90 * (hourly ? 3600000 : 86400000))))).orderBy(asc(rollup.bucket));
      const projectId = page.projectId;
      const incidents = await db.select().from(s.incident).where(and(eq(s.incident.organizationId, page.organizationId), isNull(s.incident.resolvedAt), isNull(s.incident.falseAlarmAt),
        sql`(${s.incident.monitorId} in (${shown}) or (${s.incident.monitorId} is null and not ${s.incident.auto} and ${s.incident.projectId} is ${projectId}))`)).orderBy(desc(s.incident.startedAt));
      const updates = incidents.length ? await db.select().from(s.incidentUpdate).where(and(inArray(s.incidentUpdate.incidentId, incidents.map(i => i.id)), eq(s.incidentUpdate.visibility, "public"))).orderBy(desc(s.incidentUpdate.createdAt)) : [];
      return { bucket: hourly ? "hour" : "day", components: comps.map(({ c, m }) => {
        const mine = days.filter(d => d.monitorId === m.id); const total = mine.reduce((n, d) => n + d.total, 0); const ok = mine.reduce((n, d) => n + d.ok, 0);
        const recent = (n: number) => { if (hourly || m.type === "domain") return null;
          const since = new Date(Date.now() - (n - 1) * 86400000).toISOString().slice(0, 10); const values = mine.filter(d => d.day >= since);
          const count = values.reduce((n, d) => n + d.total, 0); return count ? Math.round(values.reduce((n, d) => n + d.ok, 0) / count * 10000) / 100 : null; };
        return { id: m.id, name: m.name, group: c.groupName,
          status: publicMonitorStatus(m),
          uptime90d: m.type === "domain" || !total ? null : Math.round(ok / total * 10000) / 100,
          uptime7d: recent(7), uptime30d: recent(30), days: m.type === "domain" ? [] : mine.map(d => ({ day: d.day, uptime: d.total ? d.ok / d.total : 1 })) };
      }), incidents: incidents.map(i => ({ ...i, updates: updates.filter(u => u.incidentId === i.id) })) };
    },
  };
}
