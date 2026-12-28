import { FIELD_CHANGE_HISTORY_MAX_PER_MONITOR, FIELD_CHANGE_HISTORY_RETENTION_DAYS, type CheckResult, type FieldChangeEvent, type Repo } from "@openuptime/repo";
import { and, asc, eq, getTableColumns, gte, isNotNull, isNull, lte, ne, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { type Db, batch, clock, inArray, insertWhere } from "./client";
import * as schema from "./schema";

const E = schema.fieldChangeEvent;
const C = schema.checkResult;
const M = schema.monitor;

/** Sorts a bounded read by how close a row is to a moment, so a limit drops the rows furthest from it. */
const distance = (column: SQLWrapper, moment: Date) => sql`abs(${column} - ${moment.getTime()})`;
const oldestFirst = <T>(rows: T[], limit: number, at: (row: T) => Date) =>
  ({ items: rows.slice(0, limit).sort((a, b) => at(a).getTime() - at(b).getTime()), truncated: rows.length > limit });

/** Records one redacted change and keeps the monitor's history bounded; shared by direct writes and check results. */
export function fieldChangeQueries(...[organizationId, projectId, monitorId, changedAt, generation, changes]: Parameters<Repo["recordFieldChange"]>): SQL[] {
  if (!changes.length) return [];
  const side = (s: (typeof changes)[number]["current"]) => ({ found: s.found, ...(s.text !== undefined ? { text: s.text.slice(0, 300) } : {}) });
  const evicted = sql`select id from field_change_event where monitor_id = ${monitorId} order by changed_at desc, id desc limit -1 offset ${FIELD_CHANGE_HISTORY_MAX_PER_MONITOR}`;
  return [
    insertWhere(E, { organizationId, projectId, monitorId, changedAt, generation,
      changes: changes.slice(0, 10).map((c) => ({ path: c.path.slice(0, 256), previous: side(c.previous), current: side(c.current) })) },
    sql`1`, sql`on conflict (monitor_id, generation) do nothing`),
    sql`delete from field_change_event where monitor_id = ${monitorId} and changed_at < ${clock} - ${FIELD_CHANGE_HISTORY_RETENTION_DAYS * 86400000}`,
    // Complete history starts just past the newest evicted event, including ties at that timestamp.
    sql`update monitor set change_history_since = max(change_history_since, (select max(changed_at) + 1 from field_change_event where id in (${evicted})))
      where id = ${monitorId} and change_history_since is not null and exists (${evicted})`,
    sql`delete from field_change_event where id in (${evicted})`,
  ];
}

/** Evidence around an incident: field changes, checks, MCP contract changes, overlapping incidents and server readings. */
export function investigationRepo(db: Db): Pick<Repo, "fieldChangeHistory" | "recordFieldChange" | "windowChecks" | "mcpContractRows" | "incidentsOverlapping" | "serverMetricReadings"> {
  const checks = (orgId: string, projectId: string, monitorIds: string[], from: Date, to: Date) =>
    and(eq(M.organizationId, orgId), eq(M.projectId, projectId), inArray(C.monitorId, monitorIds), gte(C.checkedAt, from), lte(C.checkedAt, to));
  return {
    async fieldChangeHistory(orgId, projectId, monitorIds, from, to, anchor, limit) {
      if (!monitorIds.length) return { items: [], truncated: false };
      const rows = await db.select().from(E)
        .where(and(eq(E.organizationId, orgId), eq(E.projectId, projectId), inArray(E.monitorId, monitorIds), gte(E.changedAt, from), lte(E.changedAt, to)))
        .orderBy(distance(E.changedAt, anchor), asc(E.id)).limit(limit + 1);
      return oldestFirst(rows as FieldChangeEvent[], limit, (r) => r.changedAt);
    },
    async recordFieldChange(...args) { await batch(db, fieldChangeQueries(...args)); },
    async windowChecks(orgId, projectId, monitorIds, from, to, anchor, limit) {
      if (!monitorIds.length) return { items: [], truncated: false };
      const rows = await db.select({
        id: C.id, monitorId: C.monitorId, region: C.region, ok: C.ok, statusCode: C.statusCode, latencyMs: C.latencyMs, error: C.error, checkedAt: C.checkedAt,
      }).from(C).innerJoin(M, eq(M.id, C.monitorId)).where(checks(orgId, projectId, monitorIds, from, to))
        .orderBy(distance(C.checkedAt, anchor), asc(C.id)).limit(limit + 1);
      return oldestFirst(rows as CheckResult[], limit, (r) => r.checkedAt);
    },
    async mcpContractRows(orgId, projectId, monitorIds, from, to, anchor, limit) {
      if (!monitorIds.length) return { items: [], observed: false, truncated: false };
      const scope = and(checks(orgId, projectId, monitorIds, from, to), isNotNull(C.mcp));
      const seen = await db.select({ id: C.id }).from(C).innerJoin(M, eq(M.id, C.monitorId)).where(scope).limit(1);
      const rows = await db.select(getTableColumns(C)).from(C).innerJoin(M, eq(M.id, C.monitorId))
        .where(and(scope, sql`(coalesce(json_array_length(${C.mcp}, '$.changes'), 0) > 0 or coalesce(json_array_length(${C.mcp}, '$.drift'), 0) > 0)`))
        .orderBy(distance(C.checkedAt, anchor), asc(C.id)).limit(limit + 1);
      return { ...oldestFirst(rows as CheckResult[], limit, (r) => r.checkedAt), observed: seen.length > 0 };
    },
    async incidentsOverlapping(orgId, projectId, from, to, excludeId, limit) {
      const I = schema.incident;
      const rows = await db.select().from(I).where(and(eq(I.organizationId, orgId), eq(I.projectId, projectId), ne(I.id, excludeId),
        lte(I.startedAt, to), or(isNull(I.resolvedAt), gte(I.resolvedAt, from)))).orderBy(asc(I.startedAt), asc(I.id)).limit(limit + 1);
      return { items: rows.slice(0, limit), truncated: rows.length > limit };
    },
    async serverMetricReadings(orgId, projectId, serverIds, from, to, anchor, limit) {
      if (!serverIds.length) return { items: [], truncated: false };
      const S = schema.server; const R = schema.serverMetric;
      const rows = await db.select({
        serverId: R.serverId, t: R.ts, cpu: R.cpu, memUsed: R.memUsed, memCached: R.memCached, swapUsed: R.swapUsed, diskUsed: R.diskUsed, diskTotal: R.diskTotal,
        diskReadBps: R.diskReadBps, diskWriteBps: R.diskWriteBps, netRxBps: R.netRxBps, netTxBps: R.netTxBps, load1: R.load1, load5: R.load5, load15: R.load15,
      }).from(R).innerJoin(S, eq(S.id, R.serverId))
        .where(and(eq(S.organizationId, orgId), eq(S.projectId, projectId), inArray(R.serverId, serverIds), gte(R.ts, from), lte(R.ts, to)))
        .orderBy(distance(R.ts, anchor), asc(R.id)).limit(limit + 1);
      return oldestFirst(rows, limit, (r) => r.t);
    },
  };
}
