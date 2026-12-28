import { SERVER_METRIC_RETENTION_DAYS, type Repo, type Server, type ServerAlertRule, type ServerAlertTransition, type ServerMetricPoint } from "@openuptime/repo";
import { serverUsageReading } from "@openuptime/kit/server-usage";
import { advanceThreshold } from "@openuptime/kit/threshold";
import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { type Db, assertion, batch, clearAssertion, decode, inArray, insertWhere, isConflict } from "./client";
import * as schema from "./schema";

type ServerMethods = Pick<Repo,
  | "serverAlertRules" | "replaceServerAlertRules" | "serverAgentKey" | "rotateServerAgentKey" | "serverAgentKeyOwner" | "serverByMachine" | "createServer" | "recordServerReport"
  | "listServers" | "serverCount" | "serverRank" | "serverMonitorIds" | "serverCpuSeries" | "server" | "updateServer" | "deleteServer" | "serverMetrics">;

const newKey = () => `oua_${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
const S = schema.server;
const M = schema.serverMetric;
const A = schema.serverAlertRule;
/** Reports and rule edits for one server rarely overlap; each lost race re-reads and evaluates again. */
const ATTEMPTS = 8;

/** Everything a rule evaluation reads, as one comparable value: a write commits only while it is unchanged. */
const evaluated = (serverId: string) => sql`(select json_array(s.last_seen_at, s.interval_sec, json_extract(s.snapshot, '$.reportId'),
  (select json_group_array(json_array(id, metric, mount, threshold, consecutive_reports, recovery_reports, above_streak, below_streak, active, active_since, last_report_id))
    from (select * from server_alert_rule where server_id = s.id order by id))) from server s where s.id = ${serverId})`;

/** Storage of agent-reported servers and their metrics. */
export function serverRepo(db: Db): ServerMethods {
  const mine = (orgId: string, projectId: string, id: string) => and(eq(S.id, id), eq(S.organizationId, orgId), eq(S.projectId, projectId));
  const one = async (orgId: string, projectId: string, id: string) => {
    const [row] = await db.select().from(S).where(mine(orgId, projectId, id));
    return (row as Server | undefined) ?? null;
  };
  return {
    async serverAgentKey(orgId, projectId) {
      const K = schema.serverAgentKey;
      const [have] = await db.select({ key: K.key }).from(K).where(and(eq(K.projectId, projectId), eq(K.organizationId, orgId)));
      if (have) return have.key;
      await db.insert(K).values({ projectId, organizationId: orgId, key: newKey() }).onConflictDoNothing({ target: K.projectId });
      const [row] = await db.select({ key: K.key }).from(K).where(and(eq(K.projectId, projectId), eq(K.organizationId, orgId)));
      return row.key;
    },
    async rotateServerAgentKey(orgId, projectId, key) {
      const K = schema.serverAgentKey;
      const [row] = await db.insert(K).values({ projectId, organizationId: orgId, key, rotatedAt: new Date() })
        .onConflictDoUpdate({ target: K.projectId, set: { key, rotatedAt: new Date() } }).returning({ key: K.key });
      return row.key;
    },
    async serverAgentKeyOwner(key) {
      const K = schema.serverAgentKey;
      const [row] = await db.select({ orgId: K.organizationId, projectId: K.projectId }).from(K).where(eq(K.key, key));
      return row ?? null;
    },
    async serverByMachine(projectId, machineId) {
      const [row] = await db.select().from(S).where(and(eq(S.projectId, projectId), eq(S.machineId, machineId)));
      return (row as Server | undefined) ?? null;
    },
    async createServer(orgId, projectId, s) {
      const [row] = await db.insert(S).values({ organizationId: orgId, projectId, machineId: s.machineId, name: s.name, tags: s.tags ?? [], intervalSec: s.intervalSec, monitorId: s.monitorId, ...s.host })
        .onConflictDoNothing({ target: [S.projectId, S.machineId] }).returning();
      if (row) return { server: row as Server, created: true };
      const [existing] = await db.select().from(S).where(and(eq(S.projectId, projectId), eq(S.machineId, s.machineId)));
      return { server: existing as Server, created: false };
    },
    async recordServerReport(serverId, host, snapshot, diskUsed, diskTotal, muted = false) {
      const m = snapshot.metrics; const at = new Date(snapshot.at); const reportId = snapshot.reportId ?? null;
      const replayed = reportId ? sql`exists (select 1 from server_metric where server_id = ${serverId} and report_id = ${reportId})` : sql`0`;
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const [servers, ruleRows, [seen]] = await batch(db, [
          db.select().from(S).where(eq(S.id, serverId)).getSQL(),
          db.select().from(A).where(eq(A.serverId, serverId)).orderBy(asc(A.createdAt), asc(A.id)).getSQL(),
          sql`select ${evaluated(serverId)} as fence, ${replayed} as replayed`,
        ]);
        const [current] = decode(S, servers);
        if (!current || seen.replayed || (reportId && current.snapshot?.reportId === reportId)) return { stored: false, transitions: [] };
        const transitions: ServerAlertTransition[] = []; const writes: SQL[] = [];
        if (muted) {
          // A warning already open stays open; only the streaks toward a change are dropped.
          writes.push(db.update(A).set({ aboveStreak: 0, belowStreak: 0 }).where(eq(A.serverId, serverId)).getSQL());
        } else {
          const previous = current.lastSeenAt?.getTime();
          const gap = previous !== undefined && (at.getTime() - previous > Math.max(1, current.intervalSec) * 3000 || at.getTime() < previous);
          for (const rule of decode(A, ruleRows) as ServerAlertRule[]) {
            if (reportId && rule.lastReportId === reportId) continue;
            const value = serverUsageReading(rule.metric, rule.mount, snapshot, host.memTotal);
            const next = advanceThreshold({ above: gap ? 0 : rule.aboveStreak, below: gap ? 0 : rule.belowStreak, active: rule.active }, value,
              { threshold: rule.threshold, consecutive: rule.consecutiveReports, recovery: rule.recoveryReports });
            const patch = { aboveStreak: next.state.above, belowStreak: next.state.below, active: next.state.active, lastReportId: reportId,
              activeSince: !rule.active && next.state.active ? at : rule.active && !next.state.active ? null : rule.activeSince };
            writes.push(db.update(A).set(patch).where(eq(A.id, rule.id)).getSQL());
            if (next.triggered || next.recovered) transitions.push({ rule: { ...rule, ...patch }, kind: next.triggered ? "triggered" : "recovered", value: value!, at });
          }
        }
        try {
          await batch(db, [
            assertion(sql`${evaluated(serverId)} is ${seen.fence} and not ${replayed}`),
            insertWhere(M, {
              serverId, reportId, ts: at, cpu: m.cpu, memUsed: m.memUsed, memCached: m.memCached, swapUsed: m.swapUsed, diskUsed, diskTotal,
              diskReadBps: m.diskReadBps, diskWriteBps: m.diskWriteBps, netRxBps: m.netRxBps, netTxBps: m.netTxBps, load1: m.load1, load5: m.load5, load15: m.load15,
            }),
            db.update(S).set({ ...host, snapshot, lastSeenAt: at }).where(eq(S.id, serverId)).getSQL(),
            ...writes, clearAssertion,
          ]);
          return { stored: true, transitions };
        } catch (error) { if (!isConflict(error)) throw error; }
      }
      throw new Error("Server changed concurrently; retry the report");
    },
    async serverAlertRules(serverId) {
      return await db.select().from(A).where(eq(A.serverId, serverId)).orderBy(asc(A.createdAt), asc(A.id)) as ServerAlertRule[];
    },
    async replaceServerAlertRules(orgId, projectId, serverId, rules) {
      const key = (r: { metric: string; mount: string }) => JSON.stringify([r.metric, r.mount]);
      const wanted = new Set(rules.map(key));
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const [servers, ruleRows, [seen]] = await batch(db, [
          db.select().from(S).where(mine(orgId, projectId, serverId)).getSQL(),
          db.select().from(A).where(eq(A.serverId, serverId)).getSQL(),
          sql`select ${evaluated(serverId)} as fence`,
        ]);
        if (!servers.length) return null;
        const current = decode(A, ruleRows); const byKey = new Map(current.map((r) => [key(r), r]));
        const removed = current.filter((r) => !wanted.has(key(r))).map((r) => r.id);
        const writes = rules.map((r) => {
          const old = byKey.get(key(r));
          if (!old) return insertWhere(A, { ...r, serverId });
          const same = old.threshold === r.threshold && old.consecutiveReports === r.consecutiveReports && old.recoveryReports === r.recoveryReports;
          return db.update(A).set({ threshold: r.threshold, consecutiveReports: r.consecutiveReports, recoveryReports: r.recoveryReports, channelIds: r.channelIds,
            // New numbers start counting afresh; an open warning stays open until reports clear it.
            ...(same ? {} : { aboveStreak: 0, belowStreak: 0, lastReportId: null }) }).where(eq(A.id, old.id)).getSQL();
        });
        try {
          const results = await batch(db, [
            assertion(sql`${evaluated(serverId)} is ${seen.fence}`),
            db.delete(A).where(inArray(A.id, removed)).getSQL(), ...writes, clearAssertion,
            db.select().from(A).where(eq(A.serverId, serverId)).orderBy(asc(A.createdAt), asc(A.id)).getSQL(),
          ]);
          return decode(A, results[results.length - 1]) as ServerAlertRule[];
        } catch (error) { if (!isConflict(error)) throw error; }
      }
      throw new Error("Server changed concurrently; retry the update");
    },
    async listServers(orgId, projectId) {
      const rows = await db.select().from(S).where(and(eq(S.organizationId, orgId), inArray(S.projectId, ([] as string[]).concat(projectId)))).orderBy(asc(S.name));
      return rows as Server[];
    },
    async serverCount(orgId) {
      const [r] = await db.select({ n: sql<number>`count(*)` }).from(S).where(eq(S.organizationId, orgId));
      return r?.n ?? 0;
    },
    async serverRank(orgId, serverId) {
      const [r] = await db.select({ n: sql<number>`count(*)` }).from(S).where(and(
        eq(S.organizationId, orgId),
        sql`(${S.createdAt}, ${S.id}) < (select created_at, id from server where id = ${serverId})`,
      ));
      return r?.n ?? 0;
    },
    async serverMonitorIds(orgId, monitorIds) {
      if (!monitorIds.length) return [];
      const rows = await db.select({ id: S.monitorId }).from(S).where(and(eq(S.organizationId, orgId), inArray(S.monitorId, monitorIds)));
      return rows.map((r) => r.id!);
    },
    async serverCpuSeries(serverIds, minutes) {
      if (!serverIds.length) return {};
      const rows = await db.select({ id: M.serverId, cpu: M.cpu }).from(M)
        .where(and(inArray(M.serverId, serverIds), sql`${M.ts} > (cast(unixepoch('subsec') * 1000 as integer)) - (${minutes} * 60000)`)).orderBy(asc(M.ts));
      const out: Record<string, number[]> = {};
      for (const r of rows) (out[r.id] ??= []).push(r.cpu);
      return out;
    },
    server: one,
    async updateServer(orgId, projectId, id, patch) {
      if (!Object.keys(patch).length) return one(orgId, projectId, id);
      const [row] = await db.update(S).set(patch).where(mine(orgId, projectId, id)).returning();
      return (row as Server | undefined) ?? null;
    },
    async deleteServer(orgId, projectId, id) {
      const [row] = await db.delete(S).where(mine(orgId, projectId, id)).returning();
      return (row as Server | undefined) ?? null;
    },
    async serverMetrics(serverId, from, stepSec) {
      const step = Math.max(1, Math.round(stepSec));
      const bucket = sql`(cast(${M.ts} / (${step} * 1000) as integer) * ${step} * 1000)`;
      const rows = await db.select({
        t: sql<number>`${bucket}`.as("t"),
        cpu: sql<number>`avg(${M.cpu})`,
        memUsed: sql<number>`avg(${M.memUsed})`,
        swapUsed: sql<number>`avg(${M.swapUsed})`,
        diskUsed: sql<number>`max(${M.diskUsed})`,
        diskTotal: sql<number>`max(${M.diskTotal})`,
        diskReadBps: sql<number>`avg(${M.diskReadBps})`,
        diskWriteBps: sql<number>`avg(${M.diskWriteBps})`,
        netRxBps: sql<number>`avg(${M.netRxBps})`,
        netTxBps: sql<number>`avg(${M.netTxBps})`,
        load1: sql<number>`avg(${M.load1})`,
      }).from(M).where(and(eq(M.serverId, serverId), sql`${M.ts} >= ${from.getTime()}`))
        .groupBy(sql`1`).orderBy(sql`1`);
      return rows.map((r): ServerMetricPoint => ({
        t: new Date(r.t), cpu: Number(r.cpu), memUsed: Number(r.memUsed), swapUsed: Number(r.swapUsed), diskUsed: Number(r.diskUsed), diskTotal: Number(r.diskTotal),
        diskReadBps: Number(r.diskReadBps), diskWriteBps: Number(r.diskWriteBps), netRxBps: Number(r.netRxBps), netTxBps: Number(r.netTxBps), load1: Number(r.load1),
      }));
    },
  };
}

/** Housekeeping: raw metric rows outlive their charts by nothing. */
export async function purgeServerMetrics(db: Db) {
  await db.run(sql`delete from server_metric where ts < (cast(unixepoch('subsec') * 1000 as integer)) - (${SERVER_METRIC_RETENTION_DAYS} * 86400000)`);
}
