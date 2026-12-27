import { SERVER_METRIC_RETENTION_DAYS, type Repo, type Server, type ServerAlertRule, type ServerAlertRuleInput, type ServerAlertTransition, type ServerMetricPoint, type ServerReportResult, type ServerSnapshot } from "@openuptime/repo";
import { advanceThreshold } from "@openuptime/kit/threshold";
import { serverUsageReading } from "@openuptime/kit/server-usage";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DbExecutor } from "./client";
import * as schema from "./schema";

type ServerMethods = Pick<Repo,
  | "serverAgentKey" | "rotateServerAgentKey" | "serverAgentKeyOwner" | "serverByMachine" | "createServer" | "recordServerReport"
  | "listServers" | "serverCount" | "serverRank" | "serverMonitorIds" | "serverCpuSeries" | "server" | "updateServer" | "deleteServer" | "serverMetrics"
  | "serverAlertRules" | "replaceServerAlertRules">;

const newKey = () => `oua_${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
const S = schema.server;
const M = schema.serverMetric;
const R = schema.serverAlertRule;

/** Storage of agent-reported servers and their metrics. */
export function serverRepo(db: DbExecutor): ServerMethods {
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
      const m = snapshot.metrics;
      const at = new Date(snapshot.at);
      return db.transaction(async (tx): Promise<ServerReportResult> => {
        // Lock the row: a duplicate report arriving at the same moment waits, then sees the stored reportId and stores nothing.
        const [current] = await tx.select().from(S).where(eq(S.id, serverId)).for("update");
        if (!current) return { stored: false, transitions: [] };
        const previous = current.snapshot as ServerSnapshot | null;
        if (snapshot.reportId && previous?.reportId === snapshot.reportId) return { stored: false, transitions: [] };
        const previousSeen = current.lastSeenAt;
        // A delayed retry may arrive after a newer sample. Claim the id before changing the snapshot or any streak.
        const [sample] = await tx.insert(M).values({
          serverId, reportId: snapshot.reportId, ts: at, cpu: m.cpu, memUsed: m.memUsed, memCached: m.memCached, swapUsed: m.swapUsed, diskUsed, diskTotal,
          diskReadBps: m.diskReadBps, diskWriteBps: m.diskWriteBps, netRxBps: m.netRxBps, netTxBps: m.netTxBps, load1: m.load1, load5: m.load5, load15: m.load15,
        }).onConflictDoNothing({ target: [M.serverId, M.reportId], where: sql`${M.reportId} is not null` }).returning({ id: M.id });
        if (!sample) return { stored: false, transitions: [] };
        await tx.update(S).set({ ...host, snapshot, lastSeenAt: at }).where(eq(S.id, serverId));
        if (muted) {
          // Preserve open warnings. Neither side of a maintenance window counts toward a single streak.
          await tx.update(R).set({ aboveStreak: 0, belowStreak: 0 })
            .where(and(eq(R.serverId, serverId), sql`(${R.aboveStreak} <> 0 or ${R.belowStreak} <> 0)`));
          return { stored: true, transitions: [] };
        }
        const rules = (await tx.select().from(R).where(eq(R.serverId, serverId)).for("update")) as ServerAlertRule[];
        if (!rules.length) return { stored: true, transitions: [] };
        const interval = Math.max(1, current.intervalSec);
        const gap = !!previousSeen && (at.getTime() - previousSeen.getTime() > interval * 3 * 1000 || at.getTime() < previousSeen.getTime());
        const transitions: ServerAlertTransition[] = [];
        for (const rule of rules) {
          // A replay of a report already counted by this rule must not advance its streak again.
          if (snapshot.reportId && rule.lastReportId === snapshot.reportId) continue;
          const value = serverUsageReading(rule.metric, rule.mount, snapshot, host.memTotal);
          const state = gap ? { above: 0, below: 0, active: rule.active } : { above: rule.aboveStreak, below: rule.belowStreak, active: rule.active };
          const next = advanceThreshold(state, value, { threshold: rule.threshold, consecutive: rule.consecutiveReports, recovery: rule.recoveryReports });
          const activeSince = !rule.active && next.state.active ? at : rule.active && !next.state.active ? null : rule.activeSince;
          const lastReportId = snapshot.reportId ?? null;
          const changed = next.state.above !== rule.aboveStreak || next.state.below !== rule.belowStreak || next.state.active !== rule.active || rule.lastReportId !== lastReportId || activeSince !== rule.activeSince;
          const updated: ServerAlertRule = { ...rule, aboveStreak: next.state.above, belowStreak: next.state.below, active: next.state.active, activeSince, lastReportId };
          if (changed) await tx.update(R).set({ aboveStreak: updated.aboveStreak, belowStreak: updated.belowStreak, active: updated.active, activeSince: updated.activeSince, lastReportId: updated.lastReportId }).where(eq(R.id, rule.id));
          if (next.triggered) transitions.push({ rule: updated, kind: "triggered", value: value!, at });
          else if (next.recovered) transitions.push({ rule: updated, kind: "recovered", value: value!, at });
        }
        return { stored: true, transitions };
      });
    },
    async serverAlertRules(serverId) {
      const rows = await db.select().from(R).where(eq(R.serverId, serverId)).orderBy(asc(R.createdAt), asc(R.id));
      return rows as ServerAlertRule[];
    },
    async replaceServerAlertRules(orgId, projectId, serverId, rules) {
      return db.transaction(async (tx) => {
        const [owned] = await tx.select({ id: S.id }).from(S).where(mine(orgId, projectId, serverId)).for("update");
        if (!owned) return null;
        const existing = (await tx.select().from(R).where(eq(R.serverId, serverId)).for("update")) as ServerAlertRule[];
        const key = (r: Pick<ServerAlertRuleInput, "metric" | "mount">) => `${r.metric}\u0000${r.mount}`;
        const byTarget = new Map(existing.map((r) => [key(r), r]));
        const wanted = new Set<string>();
        for (const input of rules) {
          const k = key(input);
          wanted.add(k);
          const previous = byTarget.get(k);
          if (previous) {
            const same = previous.threshold === input.threshold && previous.consecutiveReports === input.consecutiveReports && previous.recoveryReports === input.recoveryReports;
            await tx.update(R).set({
              threshold: input.threshold, consecutiveReports: input.consecutiveReports, recoveryReports: input.recoveryReports, channelIds: input.channelIds,
              ...(same ? {} : { aboveStreak: 0, belowStreak: 0, lastReportId: null }),
            }).where(eq(R.id, previous.id));
          } else {
            await tx.insert(R).values({ serverId, ...input });
          }
        }
        const remove = existing.filter((r) => !wanted.has(key(r))).map((r) => r.id);
        if (remove.length) await tx.delete(R).where(inArray(R.id, remove));
        const rows = await tx.select().from(R).where(eq(R.serverId, serverId)).orderBy(asc(R.createdAt), asc(R.id));
        return rows as ServerAlertRule[];
      });
    },
    async listServers(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      const rows = await db.select().from(S).where(and(eq(S.organizationId, orgId), inArray(S.projectId, ids))).orderBy(asc(S.name));
      return rows as Server[];
    },
    async serverCount(orgId) {
      const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(S).where(eq(S.organizationId, orgId));
      return r?.n ?? 0;
    },
    async serverRank(orgId, serverId) {
      const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(S).where(and(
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
        .where(and(inArray(M.serverId, serverIds), sql`${M.ts} > now() - make_interval(mins => ${minutes})`)).orderBy(asc(M.ts));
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
      const bucket = sql`to_timestamp(floor(extract(epoch from ${M.ts}) / ${step}) * ${step})`;
      const rows = await db.select({
        t: sql<string>`${bucket}`.as("t"),
        cpu: sql<number>`avg(${M.cpu})::float8`,
        memUsed: sql<number>`avg(${M.memUsed})::float8`,
        swapUsed: sql<number>`avg(${M.swapUsed})::float8`,
        diskUsed: sql<number>`max(${M.diskUsed})::float8`,
        diskTotal: sql<number>`max(${M.diskTotal})::float8`,
        diskReadBps: sql<number>`avg(${M.diskReadBps})::float8`,
        diskWriteBps: sql<number>`avg(${M.diskWriteBps})::float8`,
        netRxBps: sql<number>`avg(${M.netRxBps})::float8`,
        netTxBps: sql<number>`avg(${M.netTxBps})::float8`,
        load1: sql<number>`avg(${M.load1})::float8`,
      }).from(M).where(and(eq(M.serverId, serverId), sql`${M.ts} >= ${from.toISOString()}::timestamptz`))
        .groupBy(sql`1`).orderBy(sql`1`);
      return rows.map((r): ServerMetricPoint => ({
        t: new Date(r.t), cpu: Number(r.cpu), memUsed: Number(r.memUsed), swapUsed: Number(r.swapUsed), diskUsed: Number(r.diskUsed), diskTotal: Number(r.diskTotal),
        diskReadBps: Number(r.diskReadBps), diskWriteBps: Number(r.diskWriteBps), netRxBps: Number(r.netRxBps), netTxBps: Number(r.netTxBps), load1: Number(r.load1),
      }));
    },
  };
}

/** Housekeeping: raw metric rows outlive their charts by nothing. */
export async function purgeServerMetrics(db: DbExecutor) {
  await db.execute(sql`delete from server_metric where ts < now() - make_interval(days => ${SERVER_METRIC_RETENTION_DAYS})`);
}
