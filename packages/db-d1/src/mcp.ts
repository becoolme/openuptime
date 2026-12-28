import { DEFAULT_CHECK_RETENTION_DAYS, type Repo, type NewMcpAlertTask, type NewFieldAlertTask, type NewMetricAlertTask, type DurableAlertTask, type McpHistory, type McpCheckDiagnostics } from "@openuptime/repo";
import { and, desc, eq, gt, gte, isNotNull, lt, sql, type SQL } from "drizzle-orm";
import { type Db, inArray, batch, clock, insertWhere, decode, assertion, clearAssertion, isConflict } from "./client";
import * as s from "./schema";
import { completeMcpDiscovery, mcpTaskId } from "./mcp-data";
import { resultWriter } from "./mcp-result";

export async function outboxQueries(db: Db, tasks: (NewMcpAlertTask | NewFieldAlertTask | NewMetricAlertTask)[]): Promise<SQL[]> {
  const ids = [...new Set(tasks.flatMap(t => t.channelId ? [t.channelId] : []))];
  const channels = ids.length ? await db.select().from(s.alertChannel).where(inArray(s.alertChannel.id, ids)) : [];
  const byId = new Map(channels.map(c => [c.id, c]));
  return (await Promise.all(tasks.map(async t => {
    const id = await mcpTaskId(t.eventKey, t.recipient); const found = t.channelId ? byId.get(t.channelId) : undefined;
    const channel = found?.organizationId === t.organizationId ? found : undefined;
    return [insertWhere(s.alertDelivery, { id, organizationId: t.organizationId, projectId: t.event.monitor.projectId, channelId: t.channelId,
      channelName: channel?.name ?? (t.channelId ? "Removed channel" : "Status page subscriber"), channelType: channel?.type ?? "email", kind: t.event.kind,
      incidentId: "incident" in t.event ? t.event.incident.id : null, monitorName: t.event.monitor.name, ok: false, status: "pending", attempts: 0 }, sql`1`, sql`on conflict do nothing`),
    insertWhere(s.mcpAlertOutbox, { ...t, id, deliveryId: id }, sql`1`, sql`on conflict do nothing`)];
  }))).flat();
}
export function mcpRepo(db: Db, repo: () => Repo): Pick<Repo,
  "withMonitorResult" | "withFieldResult" | "enqueueFieldAlerts" | "setFieldBaseline" | "withMcpOAuth" | "withMcpResult" | "acceptMcpObservation" | "acceptMcpBaseline" | "resetMcpBaseline" | "mcpHistory" | "metricHistory" | "enqueueMcpAlerts" | "claimMcpAlerts" | "finishMcpAlert"> {
  const commitResult = resultWriter(db, repo);
  return {
    async withMcpOAuth(snapshot, apply) {
      const token = crypto.randomUUID(); const t = s.mcpOAuthLease;
      const until = sql`${clock} + ${Math.ceil(Math.min(Math.max(snapshot.timeoutMs ?? 30000, 1000), 30000) / 1000) * 1000 + 60000}`;
      let taken;
      try { taken = await db.insert(t).values({ monitorId: snapshot.id, leaseToken: token, leaseUntil: until })
        .onConflictDoUpdate({ target: t.monitorId, set: { leaseToken: token, leaseUntil: until }, setWhere: sql`${t.leaseUntil} <= ${clock}` }).returning(); }
      catch (e) { if (String(e).includes("FOREIGN KEY constraint failed")) return null; throw e; }
      if (!taken.length) return null;
      try {
        const current = await repo().getMonitor(snapshot.organizationId, snapshot.id, null);
        if (!current || current.type !== "mcp" || current.coverageRevision !== (snapshot.coverageRevision ?? 0)) return null;
        return await apply(repo(), current);
      } finally { await db.delete(t).where(and(eq(t.monitorId, snapshot.id), eq(t.leaseToken, token))); }
    },
    withMonitorResult: (snapshot, apply) => commitResult(snapshot, apply, "monitor"),
    withFieldResult: (snapshot, apply) => commitResult(snapshot, apply, "fields"),
    async setFieldBaseline(id, values, generation) {
      await db.update(s.monitor).set({ changeBaseline: values, changeGeneration: generation + 1, changeHistorySince: sql`coalesce(${s.monitor.changeHistorySince}, ${clock})` })
        .where(and(eq(s.monitor.id, id), eq(s.monitor.changeGeneration, generation)));
    },
    async enqueueFieldAlerts(tasks) { await batch(db, await outboxQueries(db, tasks)); },
    withMcpResult: (snapshot, apply) => commitResult(snapshot, apply),
    async acceptMcpObservation(snapshot, observation, options = {}) {
      // The same staged path is used for standalone callers and scheduler transactions.
      return (await commitResult(snapshot, tx => tx.acceptMcpObservation(snapshot, observation, options))) ?? false;
    },
    async acceptMcpBaseline(orgId, id, scope, expected) {
      const current = await repo().getMonitor(orgId, id, scope);
      if (!current || current.type !== "mcp") return { status: "not_found" };
      const seen = current.mcpObservation;
      if (!expected || !seen?.id || seen.id !== expected.observationId || seen.schemaHash !== expected.schemaHash) return { status: "stale" };
      if (!completeMcpDiscovery(seen)) return { status: "incomplete" };
      const guard = sql`exists (select 1 from monitor where id = ${id} and organization_id = ${orgId}
        and coverage_revision = ${current.coverageRevision ?? 0} and json_extract(mcp_observation, '$.id') = ${expected.observationId}
        and json_extract(mcp_observation, '$.schemaHash') = ${expected.schemaHash})`;
      try {
        const [, rows] = await batch(db, [assertion(guard),
          db.update(s.monitor).set({ mcpBaseline: seen.tools, coverageRevision: sql`${s.monitor.coverageRevision} + 1`, nextCheckAt: clock }).where(eq(s.monitor.id, id)).returning().getSQL(),
          sql`update monitor_observation set valid_until = valid_until - (observed_at - ${clock}), observed_at = ${clock} where monitor_id = ${id} and observed_at > ${clock}`,
          insertWhere(s.monitorObservation, { monitorId: id, observedAt: clock, state: current.paused ? "paused" : "unknown", revision: (current.coverageRevision ?? 0) + 1 }), clearAssertion]);
        return { status: "accepted", monitor: decode(s.monitor, rows)[0] };
      } catch (error) { if (isConflict(error)) return { status: "stale" }; throw error; }

    },
    async resetMcpBaseline(orgId, id, scope, expected) { const result = await repo().acceptMcpBaseline(orgId, id, scope, expected); return result.status === "accepted" ? result.monitor : null; },
    async mcpHistory(orgId, id, scope, options = {}) {
      const owned = await repo().getMonitor(orgId, id, scope);
      if (!owned || owned.type !== "mcp") return null;
      const since = Date.now() - (options.days === 30 ? 30 : 7) * 86400000;
      const results = await db.select().from(s.checkResult).where(and(eq(s.checkResult.monitorId, id), isNotNull(s.checkResult.mcp), gte(s.checkResult.checkedAt, new Date(since)), options.before ? lt(s.checkResult.checkedAt, options.before) : undefined))
        .orderBy(desc(s.checkResult.checkedAt), desc(s.checkResult.id)).limit(Math.min(200, Math.max(1, options.limit ?? 50)));
      // Expand only this monitor's bounded history. Percentiles are exact linear interpolation, as in PostgreSQL.
      const metrics = await db.all<{ stage: string; samples: number; p50: number | null; p95: number | null }>(sql`with values_ as (
        select '__total' as stage, latency_ms as value from check_result where monitor_id = ${id} and mcp is not null and checked_at >= ${since} and latency_ms is not null
        union all select j.key, j.value from check_result r, json_each(r.mcp, '$.timings') j
          where r.monitor_id = ${id} and r.mcp is not null and r.checked_at >= ${since} and j.type in ('integer','real')
      ), ranked as (select stage, value, row_number() over (partition by stage order by value) - 1 as rn, count(*) over (partition by stage) as n from values_)
      select stage, max(n) as samples,
        min(value) filter (where rn >= cast((n-1)*0.5 as integer)) +
          (max(value) filter (where rn <= cast((n-1)*0.5 as integer)+1) - min(value) filter (where rn >= cast((n-1)*0.5 as integer))) * ((max(n)-1)*0.5-cast((max(n)-1)*0.5 as integer)) as p50,
        min(value) filter (where rn >= cast((n-1)*0.95 as integer)) +
          (max(value) filter (where rn <= cast((n-1)*0.95 as integer)+1) - min(value) filter (where rn >= cast((n-1)*0.95 as integer))) * ((max(n)-1)*0.95-cast((max(n)-1)*0.95 as integer)) as p95
      from ranked group by stage`);
      const changes = await db.all<{ id: string; checked_at: number; mcp: string }>(sql`with snapshots as (
        select id, checked_at, mcp, lag(json_array(json_extract(mcp, '$.changes'), json_extract(mcp, '$.drift'))) over (order by checked_at, id) as previous
        from check_result where monitor_id = ${id} and mcp is not null and checked_at >= ${since}
      ) select id, checked_at, mcp from snapshots where (json_array_length(coalesce(json_extract(mcp, '$.changes'), '[]')) > 0 or json_array_length(coalesce(json_extract(mcp, '$.drift'), '[]')) > 0)
        and json_array(json_extract(mcp, '$.changes'), json_extract(mcp, '$.drift')) is not previous order by checked_at desc, id desc limit 100`);
      const total = metrics.find(r => r.stage === "__total") ?? { samples: 0, p50: null, p95: null };
      return { results: results as McpHistory["results"], metrics: { samples: total.samples, p50: total.p50, p95: total.p95,
        stages: Object.fromEntries(metrics.filter(r => r.stage !== "__total").map(({ stage, ...value }) => [stage, value])) },
        changes: changes.map(row => { const mcp = JSON.parse(row.mcp) as McpCheckDiagnostics;
          return { id: row.id, checkedAt: new Date(row.checked_at), severity: mcp.changes.length || mcp.drift?.some(d => d.severity === "breaking") ? "breaking" : mcp.drift?.some(d => d.severity === "warning") ? "warning" : "info",
            changes: mcp.changes, drift: mcp.drift ?? [] }; }) };
    },
    async metricHistory(orgId, id, scope, options = {}) {
      const owned = await repo().getMonitor(orgId, id, scope);
      if (!owned || owned.type !== "http") return null;
      const days = options.days === 30 ? 30 : options.days === 7 ? 7 : 1;
      const [setting] = await db.select({ days: s.workspaceSetting.checkRetentionDays }).from(s.workspaceSetting)
        .where(eq(s.workspaceSetting.organizationId, orgId));
      const retentionDays = setting?.days ?? DEFAULT_CHECK_RETENTION_DAYS;
      const limit = Math.min(5000, Math.max(1, options.limit ?? 2000));
      const since = new Date(Date.now() - Math.min(days, retentionDays) * 86400000);
      const rows = await db.select({ region: s.checkResult.region, checkedAt: s.checkResult.checkedAt, ok: s.checkResult.ok, values: s.checkResult.metrics })
        .from(s.checkResult).where(and(eq(s.checkResult.monitorId, id), gte(s.checkResult.checkedAt, since), options.before ? lt(s.checkResult.checkedAt, options.before) : undefined))
        .orderBy(desc(s.checkResult.checkedAt), desc(s.checkResult.id)).limit(limit + 1);
      const truncated = rows.length > limit;
      return { points: rows.slice(0, limit).reverse().map(row => ({ region: row.region, checkedAt: row.checkedAt, ok: row.ok, values: row.values ?? null })), truncated };
    },
    async enqueueMcpAlerts(tasks) { await batch(db, await outboxQueries(db, tasks)); },
    async claimMcpAlerts(limit, monitorId, options) {
      const max = Math.max(1, options?.maxAttempts ?? 3); const token = crypto.randomUUID(); const scope = monitorId ? sql`and monitor_id = ${monitorId}` : sql``;
      const [,, rows] = await batch(db, [
        sql`update mcp_alert_outbox set status = 'skipped', error = 'skipped: incident changed before delivery', lease_token = null, lease_until = null
          where (status = 'pending' or (status = 'leased' and lease_until <= ${clock})) ${scope} and exists (
            select 1 from incident i where i.id = json_extract(mcp_alert_outbox.event, '$.incident.id')
              and ((json_extract(mcp_alert_outbox.event, '$.kind') = 'incident.opened' and i.resolved_at is not null)
                or (json_extract(mcp_alert_outbox.event, '$.kind') = 'incident.resolved' and i.resolved_at is null)))`,
        sql`update mcp_alert_outbox set status = 'failed', attempts = attempts + 1, error = 'MCP alert delivery unavailable', lease_token = null, lease_until = null
          where status = 'leased' and lease_until <= ${clock} and attempts + 1 >= ${max} ${scope}`,
        sql`update mcp_alert_outbox set status = 'leased', lease_token = ${token}, lease_until = ${clock} + 180000, attempts = case when status = 'leased' then attempts + 1 else attempts end
          where id in (select q.id from mcp_alert_outbox q where ((q.status = 'pending' and q.next_attempt_at <= ${clock}) or (q.status = 'leased' and q.lease_until <= ${clock}))
            ${monitorId ? sql`and q.monitor_id = ${monitorId}` : sql``}
            and not exists (select 1 from mcp_alert_outbox prior where prior.monitor_id = q.monitor_id and prior.recipient = q.recipient and prior.sequence < q.sequence and prior.status in ('pending','leased'))
            order by q.sequence limit ${Math.min(100, Math.max(1, limit))}) returning *`,
      ]);
      return decode(s.mcpAlertOutbox, rows) as DurableAlertTask[];
    },
    async finishMcpAlert(id, leaseToken, result) {
      const status = result.status === "retry" ? "pending" : result.status;
      const [rows] = await batch(db, [db.update(s.mcpAlertOutbox).set({ status, attempts: sql`${s.mcpAlertOutbox.attempts} + 1`, error: result.error ?? null,
        leaseToken: null, leaseUntil: null, nextAttemptAt: sql`${clock} + ${Math.min(3600, Math.max(1, result.retryInSec ?? 60)) * 1000}` })
        .where(and(eq(s.mcpAlertOutbox.id, id), eq(s.mcpAlertOutbox.status, "leased"), eq(s.mcpAlertOutbox.leaseToken, leaseToken), gt(s.mcpAlertOutbox.leaseUntil, clock))).returning().getSQL(),
      ]);
      return !!rows.length;
    },
  };
}
