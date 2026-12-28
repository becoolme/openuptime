import { pruneMetricStates, type Repo, type ImportResult, type Monitor, type MonitorPatch } from "@openuptime/repo";
import { and, asc, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { type Db, inArray, batch, clock, uuidFromHex, insertWhere, decode, assertion, clearAssertion, isConflict } from "./client";
import * as s from "./schema";
import { comparableMcpConfig } from "./mcp-data";

export async function ensureDefaultProject(db: Db, organizationId: string) {
  const [have] = await db.select({ id: s.project.id }).from(s.project).where(eq(s.project.organizationId, organizationId)).orderBy(asc(s.project.createdAt), asc(s.project.id)).limit(1);
  if (have) return have.id;
  await db.all(insertWhere(s.project, { organizationId, name: "Default" }, sql`not exists (select 1 from project where organization_id = ${organizationId})`));
  const [row] = await db.select({ id: s.project.id }).from(s.project).where(eq(s.project.organizationId, organizationId)).orderBy(asc(s.project.createdAt), asc(s.project.id)).limit(1);
  return row.id;
}
const comparable = (value: unknown) => JSON.stringify(value, (_key, part) => part && typeof part === "object" && !Array.isArray(part)
  ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a.localeCompare(b))) : part);

export const counted = (orgId: string) => sql`select count(*) as n from monitor where organization_id = ${orgId} and status <> 'paused'
  and id not in (select monitor_id from server where organization_id = ${orgId} and monitor_id is not null)`;

/** The statements that apply a patch to the monitor as it was read, and the condition under which they still hold. */
export function patchPlan(db: Db, orgId: string, current: typeof s.monitor.$inferSelect, patch: MonitorPatch) {
  const id = current.id;
  const effective = { ...patch };
  if (patch.mcpConfig && patch.mcpConfig.oauth === undefined) effective.mcpConfig = { ...patch.mcpConfig, oauth: current.mcpConfig?.oauth ?? null };
  else if (patch.mcpConfig?.oauth?.mode === "refresh_token" && !patch.mcpConfig.oauth.refreshToken) {
    const stored = current.mcpConfig?.oauth;
    effective.mcpConfig = { ...patch.mcpConfig, oauth: { ...patch.mcpConfig.oauth, ...(stored?.mode === "refresh_token" ? { refreshToken: stored.refreshToken } : {}) } };
  }
  const changedPause = patch.paused !== undefined && patch.paused !== current.paused;
  if (patch.paused !== undefined && !changedPause) { delete effective.status; delete effective.nextCheckAt; }
  const measured = ["paused", "target", "method", "expectedStatus", "acceptedStatuses", "intervalSec", "timeoutMs", "graceSec", "slowThresholdMs", "regions", "minRegionsFailing", "keyword", "keywordMode", "expectedLocation", "jsonAssertions", "changePaths", "metrics", "requestBody", "apiFlow", "headers", "wsMessage", "mcpConfig"];
  const normalize = (key: string, value: unknown) => comparable(key === "regions" && Array.isArray(value) ? [...value].sort() : key === "mcpConfig" ? comparableMcpConfig(value as Monitor["mcpConfig"]) : value);
  const changedKeys = Object.entries(effective).filter(([key, value]) => normalize(key, value) !== normalize(key, current[key as keyof typeof current])).map(([key]) => key);
  const changed = changedKeys.some(key => measured.includes(key));
  const resetFields = changedKeys.some(key => ["type", "target", "method", "requestBody", "headers", "apiFlow", "changePaths"].includes(key));
  const resetMetrics = changedKeys.some(key => ["type", "target", "method", "requestBody", "headers", "apiFlow"].includes(key));
  const metricStates = resetMetrics ? null : effective.metrics !== undefined || effective.regions !== undefined
    ? pruneMetricStates(current.metricStates, effective.metrics ?? current.metrics, effective.regions ?? current.regions) : undefined;
  const resetExpiry = changedKeys.some(key => ["target", "domainExpiryWarnDays"].includes(key));
  const resetBaseline = current.type === "mcp" && changedKeys.some(key => ["target", "headers"].includes(key));
  const resetObservation = resetBaseline || (current.type === "mcp" && changedKeys.includes("mcpConfig"));
  const update = db.update(s.monitor).set({ ...effective, ...(metricStates !== undefined ? { metricStates } : {}), ...(resetFields ? { changeBaseline: null, changeHistorySince: null } : {}), ...(resetBaseline ? { mcpBaseline: null } : {}), ...(resetObservation ? { mcpObservation: null } : {}), ...(resetExpiry ? { domainExpiry: null } : {}), ...(changedPause ? { consecutiveSuccesses: 0 } : {}), ...(changed ? { coverageRevision: current.coverageRevision + 1 } : {}) })
    .where(and(eq(s.monitor.id, id), eq(s.monitor.coverageRevision, current.coverageRevision), sql`${s.monitor.mcpConfig} is ${current.mcpConfig == null ? null : JSON.stringify(current.mcpConfig)}`)).returning();
  const guard = sql`exists (select 1 from monitor where id = ${id} and organization_id = ${orgId}
    and coverage_revision = ${current.coverageRevision} and mcp_config is ${current.mcpConfig == null ? null : JSON.stringify(current.mcpConfig)})`;
  const queries: SQL[] = [update.getSQL()];
  if (changed) queries.push(
    sql`update monitor_observation set valid_until = valid_until - (observed_at - ${clock}), observed_at = ${clock} where monitor_id = ${id} and observed_at > ${clock}`,
    insertWhere(s.monitorObservation, { monitorId: id, observedAt: clock, state: effective.paused ?? current.paused ? "paused" : "unknown", revision: current.coverageRevision + 1 }));
  return { guard, queries };
}

/** Deletes monitors: an outage of one that no longer exists can never recover, so its incidents are closed first. */
export function deleteMonitorQueries(owned: SQLWrapper): SQL[] {
  return [
    sql`insert into incident_update (id, incident_id, status, body) select ${uuidFromHex}, id, 'resolved', 'The monitor was deleted.' from (select hex(randomblob(16)) as h, id from incident where monitor_id in (${owned}) and resolved_at is null)`,
    sql`update incident set status = 'resolved', resolved_at = ${clock}, next_reminder_at = null, next_escalation_at = null where monitor_id in (${owned}) and resolved_at is null`,
    // A server is watched through its monitor; removing the monitor removes the server too, as on Postgres.
    sql`delete from server where monitor_id in (${owned})`,
    sql`delete from monitor where id in (${owned})`,
  ];
}

export function writeRepo(db: Db): Pick<Repo, "createMonitorWithinCap" | "updateMonitorWithinCap" | "importMonitors" | "updateMonitor" | "deleteMonitor" | "completeRecovery" | "cancelMaintenanceSeries"> {
  const update: Repo["updateMonitorWithinCap"] = async (orgId, id, scope, patch, maxActive) => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const [current] = await db.select().from(s.monitor).where(and(eq(s.monitor.id, id), eq(s.monitor.organizationId, orgId), scope ? inArray(s.monitor.projectId, scope) : undefined));
      if (!current) return null;
      const after = patch.status ?? (patch.paused === false ? "pending" : current.status);
      const checkCap = maxActive !== null && current.status === "paused" && after !== "paused";
      const room = checkCap ? sql`exists (select 1 from server where monitor_id = ${id} and organization_id = ${orgId}) or (${counted(orgId)}) < ${maxActive}` : sql`1`;
      const { guard, queries: changes } = patchPlan(db, orgId, current, patch);
      const queries = [assertion(sql`(${guard}) and (${room})`), ...changes, clearAssertion];
      try {
        const [, updated] = await batch(db, queries);
        if (updated.length) return decode(s.monitor, updated)[0];
      } catch (error) {
        if (!isConflict(error)) throw error;
        if (checkCap) {
          const [row] = await db.all<{ n: number }>(sql`select (${counted(orgId)}) as n where (${guard}) and not (${room})`);
          if (row) return { limit: { active: row.n, max: maxActive } };
        }
      }

    }
    throw new Error("Monitor changed concurrently; retry the update");
  };
  return {
    async createMonitorWithinCap(orgId, projectId, input, maxActive) {
      const condition = maxActive === null ? sql`1` : sql`(${counted(orgId)}) < ${maxActive}`;
      const [rows, count] = await batch(db, [insertWhere(s.monitor, { ...input, organizationId: orgId, projectId }, condition), counted(orgId)]);
      if (rows.length) return decode(s.monitor, rows)[0];
      if (maxActive === null) throw new Error("Monitor insert returned no rows");
      return { limit: { active: Number(count[0].n), max: maxActive } };
    },
    async importMonitors(orgId, projectId, inputs, options) {
      const existing = await db.select({ id: s.monitor.id, source: s.monitor.importSource, sourceId: s.monitor.importSourceId, name: s.monitor.name, target: s.monitor.target })
        .from(s.monitor).where(and(eq(s.monitor.organizationId, orgId), eq(s.monitor.projectId, projectId)));
      const key = (source: string, sourceId: string) => JSON.stringify([source, sourceId.trim()]);
      const known = new Map(existing.map(r => [key(r.source ?? "openuptime", r.sourceId ?? r.id), r]));
      const seen = new Set<string>();
      const rows: ImportResult[] = inputs.map(r => {
        const k = key(r.source, r.sourceId); const old = known.get(k); const duplicate = !!old || seen.has(k); seen.add(k);
        return { source: r.source, sourceId: r.sourceId, status: duplicate ? "duplicate" : "ready", monitorId: old?.id ?? null,
          ...(old ? { existing: { name: old.name, target: old.target } } : {}) };
      });
      const requested = rows.filter(r => r.status === "ready").length;
      const [{ n }] = await db.all<{ n: number }>(counted(orgId));
      const limit = options.maxActive !== null && requested > 0 && n + requested > options.maxActive ? { active: n, max: options.maxActive, requested } : null;
      // An inventory owns every monitor of its source; importing into it would be undone or duplicated by the next sync.
      const reserved = sql`exists (select 1 from monitor_inventory where organization_id = ${orgId} and project_id = ${projectId}
        and source in (select value from json_each(${JSON.stringify([...new Set(inputs.map(r => r.source))])})))`;
      const refused = async () => !!(await db.all<{ yes: number }>(sql`select ${reserved} as yes`))[0].yes;
      if (!options.preview && await refused()) return { rows: [], limit: null, reservedSource: true };
      if (options.preview || !requested) return { rows, limit };
      const queries = inputs.flatMap((r, i) => rows[i].status === "ready" ? [insertWhere(s.monitor,
        { ...r.input, organizationId: orgId, projectId, importSource: r.source, importSourceId: r.sourceId.trim() }, sql`1`, sql`on conflict do nothing`)] : []);
      const identities = JSON.stringify(inputs.filter((_, i) => rows[i].status === "ready").map(r => ({ source: r.source, sourceId: r.sourceId.trim() })));
      const newCount = sql`(select count(*) from json_each(${identities}) candidate where not exists (
        select 1 from monitor where organization_id = ${orgId} and project_id = ${projectId}
          and import_source = json_extract(candidate.value, '$.source') and import_source_id = json_extract(candidate.value, '$.sourceId')))`;
      try {
        const results = await batch(db, [assertion(sql`not ${reserved} and ${options.maxActive === null ? sql`1` : sql`(${newCount} = 0 or (${counted(orgId)}) + ${newCount} <= ${options.maxActive})`}`), ...queries, clearAssertion]);
        let j = 1;
        for (const r of rows) if (r.status === "ready") {
          const created = results[j++][0]; r.status = created ? "created" : "duplicate"; r.monitorId = created ? String(created.id) : null;
        }
        const ids = new Map<string, string>([...known.entries()].map(([k, r]) => [k, r.id]));
        for (const r of rows) if (r.status === "created" && r.monitorId) ids.set(key(r.source, r.sourceId), r.monitorId);
        const missing = rows.filter(r => !r.monitorId && !ids.has(key(r.source, r.sourceId)));
        if (missing.length) {
          const found = await db.$client.batch<{ id: string }>(missing.map(r => db.$client.prepare(
            "select id from monitor where organization_id = ? and project_id = ? and import_source = ? and import_source_id = ? limit 1"
          ).bind(orgId, projectId, r.source, r.sourceId.trim())));
          missing.forEach((r, i) => { const id = found[i].results[0]?.id; if (id) ids.set(key(r.source, r.sourceId), id); });
        }
        for (const r of rows) r.monitorId ??= ids.get(key(r.source, r.sourceId)) ?? null;
        return { rows, limit: null };
      } catch (e) {
        if (!isConflict(e)) throw e;
        if (await refused()) return { rows: [], limit: null, reservedSource: true };
        if (options.maxActive === null) throw e;
        const [{ n: active }] = await db.all<{ n: number }>(counted(orgId));
        return { rows, limit: { active, max: options.maxActive, requested } };
      }
    },
    async updateMonitor(orgId, id, scope, patch) {
      const result = await update(orgId, id, scope, patch, null);
      if (result && "limit" in result) throw new Error("Unexpected monitor limit");
      return result;
    },
    updateMonitorWithinCap: update,
    async deleteMonitor(orgId, id, scope) {
      const owned = db.select({ id: s.monitor.id }).from(s.monitor).where(and(eq(s.monitor.id, id), eq(s.monitor.organizationId, orgId), scope ? inArray(s.monitor.projectId, scope) : undefined));
      await batch(db, deleteMonitorQueries(owned));
    },
    async completeRecovery(m, status, consecutiveSlow) {
      const ready = sql`exists (select 1 from monitor where id = ${m.id} and not paused and status = 'down' and consecutive_successes >= recovery_threshold)`;
      const predicate = sql`monitor_id = ${m.id} and resolved_at is null and not (auto and severity = 'minor') and ${ready}`;
      const [_, resolved, updated] = await batch(db, [
        sql`insert into incident_update (id, incident_id, status, body) select ${uuidFromHex}, id, 'resolved', 'Checks are passing again.' from (select hex(randomblob(16)) as h, id from incident where ${predicate})`,
        sql`update incident set status = 'resolved', resolved_at = ${clock}, next_reminder_at = null, next_escalation_at = null where ${predicate} returning *`,
        sql`update monitor set status = ${status}, consecutive_slow = ${consecutiveSlow}, status_changed_at = ${clock} where id = ${m.id} and ${ready} returning id`,
      ]);
      return updated.length ? decode(s.incident, resolved) : null;
    },
    async cancelMaintenanceSeries(orgId, seriesId, scope) {
      const owned = and(eq(s.maintenanceWindow.organizationId, orgId), eq(s.maintenanceWindow.seriesId, seriesId), scope ? inArray(s.maintenanceWindow.projectId, scope) : undefined);
      await batch(db, [db.delete(s.maintenanceWindow).where(and(owned, sql`${s.maintenanceWindow.startsAt} >= ${clock}`)).getSQL(),
        db.update(s.maintenanceWindow).set({ endsAt: clock }).where(and(owned, sql`${s.maintenanceWindow.startsAt} < ${clock} and ${s.maintenanceWindow.endsAt} >= ${clock}`)).getSQL()]);
    },
  };
}
