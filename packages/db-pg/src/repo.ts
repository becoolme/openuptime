import { log } from "@openuptime/kit/logger";
import {
  DEFAULT_ALERT_LOG_DAYS,
  PUSH_DEVICE_STALE_DAYS,
  DEFAULT_CHECK_RETENTION_DAYS,
  FIELD_CHANGE_HISTORY_MAX_PER_MONITOR,
  FIELD_CHANGE_HISTORY_RETENTION_DAYS,
  MAX_REMINDERS,
  NO_FOLLOW_UPS,
  pruneMetricStates,
  type ProjectAlerting,
  type AlertGroup,
  type AlertGroupClaim,
  type AlertGroupEventInput,
  type AlertGroupEventResult,
  type AlertGroupFlushPlan,
  type AlertGroupMember,
  type AlertChannel,
  ROLLUP_RETENTION_DAYS,
  type AlertDelivery,
  type InboundAlertTransition,
  type InboundIntegrationPatch,
  type NewInboundIntegration,
  type NormalizedInboundAlert,
  type FalseAlarmResult,
  type DeliveryRetry,
  type EscalationDue,
  type ReminderDue,
  type IncidentWithUpdates,
  type PushDevice,
  type Repo,
  type ImportResult,
  type InventoryApplyResult,
  type Scope,
  type DurableAlertTask,
  type NewMcpAlertTask,
  type NewFieldAlertTask,
  type NewMetricAlertTask,
  type McpCheckHistory,
  type McpHistory,
  type McpObservation,
  type EnrolledProbe,
  type ProbeJob,
  type ProbeJobOutcome,
  type ProbeStatus,
  type FieldChangeEvent,
  type ServerMetricReading,
} from "@openuptime/repo";
import { and, asc, count, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbExecutor } from "./client";
import * as schema from "./schema";
import { coverageTime, recordHeartbeatObservation, recordObservation, timeCoverage } from "./coverage";
import { publicMonitorStatus } from "./public-monitor-status";
import { mcpSchemaHash, completeMcpDiscovery, comparableMcpConfig, mcpTaskId } from "./mcp-data";
import { purgeServerMetrics, serverRepo } from "./servers";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `col in (scope)` for a limited API key, nothing otherwise; spread into `and(...)`. */
type AlertingRow = {
  reminderIntervalMin: number | null; reminderEmail: boolean; escalation: { channelIds: string[]; escalateAfterMin: number }[];
  groupingMode: ProjectAlerting["groupingMode"]; groupingTag: string | null; groupingUpdateMin: number; groupingRepeatMin: number | null;
};
const pickAlerting = (r: AlertingRow): ProjectAlerting => ({
  reminderIntervalMin: r.reminderIntervalMin, reminderEmail: r.reminderEmail, escalation: r.escalation,
  groupingMode: r.groupingMode, groupingTag: r.groupingTag, groupingUpdateMin: r.groupingUpdateMin, groupingRepeatMin: r.groupingRepeatMin,
});
/** The repeat and escalation rules in force for a project: its own, or else the workspace default (no row = none). */
const alertingOf = (p: AlertingRow & { alertingCustom: boolean }, ws: AlertingRow | null | undefined): ProjectAlerting =>
  p.alertingCustom ? pickAlerting(p) : ws ? pickAlerting(ws) : NO_FOLLOW_UPS;

const inScope = (scope: Scope, col: Parameters<typeof inArray>[0]): SQL | undefined => (scope ? inArray(col, scope) : undefined);

/** The monitor named for an incident is not in that incident's workspace. */
class IncidentMonitorMissingError extends Error {
  constructor() {
    super("incident monitor missing");
  }
}

/** True when the last "resolved" update of the incident was written by a person (not by the checks); survives the account being deleted. */
const resolvedByPerson = (incidentId: Parameters<typeof inArray>[0]): SQL =>
  sql`coalesce((select u.by_person from incident_update u where u.incident_id = ${incidentId} and u.status = 'resolved' order by u.created_at desc limit 1), false)`;

/**
 * An alert_delivery row whose sending belongs to the MCP outbox. The generic sweep and retry worker must leave it alone,
 * or they resend through the old path. Outbox tasks share their delivery row's id (enqueueMcpAlerts), so this is a key lookup.
 */
const notMcpOutbox = sql`not exists (select 1 from mcp_alert_outbox q where q.id = ${schema.alertDelivery.id})`;

/** Seconds into its interval at which a monitor is checked: stable per monitor, spread evenly across monitors. */
const phaseSec = sql`mod(('x' || substr(md5(${schema.monitor.id}::text), 1, 8))::bit(32)::bigint, ${schema.monitor.intervalSec})`;

/** Legacy MCP and independent HTTP notifications share recipient leases, quotas and retry history. */
async function enqueueAlerts(db: DbExecutor, tasks: (NewMcpAlertTask | NewFieldAlertTask | NewMetricAlertTask)[]) {
  if (!tasks.length) return;
  // Deterministic IDs make retries idempotent without serializing thousands of subscriber inserts.
  const pending = await Promise.all(tasks.map(async task => ({ ...task, id: await mcpTaskId(task.eventKey, task.recipient) })));
  pending.sort((a, b) => a.id.localeCompare(b.id));
  const ids = [...new Set(tasks.flatMap(task => task.channelId ? [task.channelId] : []))];
  const channels = ids.length ? await db.select({ id: schema.alertChannel.id, orgId: schema.alertChannel.organizationId, name: schema.alertChannel.name, type: schema.alertChannel.type })
    .from(schema.alertChannel).where(inArray(schema.alertChannel.id, ids)) : [];
  const byId = new Map(channels.map(channel => [channel.id, channel]));
  await db.transaction(async tx => {
    for (let offset = 0; offset < pending.length; offset += 200) {
      const batch = pending.slice(offset, offset + 200);
      await tx.insert(schema.alertDelivery).values(batch.map(task => {
        const found = task.channelId ? byId.get(task.channelId) : undefined;
        const channel = found?.orgId === task.organizationId ? found : undefined;
        return { id: task.id, organizationId: task.organizationId, projectId: task.event.monitor.projectId, channelId: task.channelId,
          channelName: channel?.name ?? (task.channelId ? "Removed channel" : "Status page subscriber"), channelType: channel?.type ?? "email",
          kind: task.event.kind, incidentId: "incident" in task.event ? task.event.incident.id : null, monitorName: task.event.monitor.name, ok: false, status: "pending" as const, attempts: 0 };
      })).onConflictDoNothing({ target: schema.alertDelivery.id });
      await tx.insert(schema.mcpAlertOutbox).values(batch.map(task => ({ ...task, deliveryId: task.id })))
        .onConflictDoNothing({ target: [schema.mcpAlertOutbox.eventKey, schema.mcpAlertOutbox.recipient] });
    }
  });
}

class InventoryApplyAbort extends Error {
  constructor(readonly result: InventoryApplyResult) {
    super("inventory apply aborted");
  }
}
const enrolledProbeOf = (row: typeof schema.enrolledProbe.$inferSelect): EnrolledProbe => {
  const { tokenHash: _tokenHash, ...probe } = row;
  return probe;
};
const probeJobOf = (row: typeof schema.probeJob.$inferSelect): ProbeJob => ({
  ...row,
  result: (row.result ?? null) as ProbeJobOutcome | null,
});
/** Sorts a bounded read by how close a row is to a moment, so a limit drops the rows furthest from it. */
const distanceFrom = (column: SQLWrapper, moment: Date) => sql`abs(extract(epoch from (${column} - ${moment.toISOString()}::timestamptz)))`;
const oldestFirst = <T>(rows: T[], at: (row: T) => Date): T[] => rows.sort((a, b) => at(a).getTime() - at(b).getTime());

/** Rows one statement removes, small enough to stay far below a hosted database's statement timeout. */
const CHECK_PURGE_BATCH = 5000;
/** How long one purge spends on raw checks; a backlog left over is picked up by the next one. */
const CHECK_PURGE_BUDGET_MS = 20_000;

/**
 * Deletes raw checks past their workspace's retention. It seeks each monitor's expired range in the
 * (monitor_id, checked_at) index: one delete over the whole table scans every row, and once that takes longer than the
 * statement timeout nothing is ever removed again. Every batch commits on its own, so an interrupted purge keeps its progress.
 */
export async function purgeCheckResults(db: DbExecutor, { batch = CHECK_PURGE_BATCH, budgetMs = CHECK_PURGE_BUDGET_MS } = {}): Promise<void> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const removed = await db.execute(sql`with expired as (
        select x.id from monitor m
        left join workspace_setting s on s.organization_id = m.organization_id
        cross join lateral (
          select r.id from check_result r
          where r.monitor_id = m.id
            and r.checked_at < now() - make_interval(days => coalesce(s.check_retention_days, ${DEFAULT_CHECK_RETENTION_DAYS}))
          order by r.checked_at limit ${batch}
        ) x limit ${batch}
      ), gone as (delete from check_result where id in (select id from expired) returning 1)
      select count(*)::int as n from gone`);
    if (Number((removed[0] as { n: number }).n) < batch || Date.now() >= deadline) return;
  }
}

/** Postgres implementation of the storage contract, on drizzle + postgres.js. */
export function createRepo(db: DbExecutor): Repo {
  const rows = async <T>(q: PromiseLike<unknown>) => (await q) as unknown as T[];

  async function ensureDefaultProject(orgId: string) {
    return db.transaction(async (tx) => {
      // serialise first-use creation so parallel first requests end up with exactly one project
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"project:" + orgId}))`);
      const [first] = await tx.select({ id: schema.project.id }).from(schema.project).where(eq(schema.project.organizationId, orgId)).orderBy(asc(schema.project.createdAt)).limit(1);
      if (first) return first.id;
      const [created] = await tx.insert(schema.project).values({ organizationId: orgId, name: "Default" }).returning({ id: schema.project.id });
      return created.id;
    });
  }

  async function pageMonitorIds(pageId: string) {
    const r = await db
      .select({ id: schema.statusPageComponent.monitorId })
      .from(schema.statusPageComponent)
      .where(and(eq(schema.statusPageComponent.statusPageId, pageId), eq(schema.statusPageComponent.visible, true)));
    return r.map((x) => x.id);
  }

  /** Incidents shown on a page: those of its own monitors, plus manual ones (no monitor) of the page's own project. */
  function pageScope(orgId: string, projectId: string, monitorIds: string[] | SQLWrapper) {
    // declared by hand for the whole project; an automatic incident whose monitor was deleted is not one
    const manual = and(isNull(schema.incident.monitorId), eq(schema.incident.auto, false), eq(schema.incident.projectId, projectId));
    const own = Array.isArray(monitorIds) ? (monitorIds.length ? inArray(schema.incident.monitorId, monitorIds) : undefined) : inArray(schema.incident.monitorId, monitorIds);
    return and(eq(schema.incident.organizationId, orgId), own ? or(manual, own) : manual);
  }

  async function withUpdates(list: (typeof schema.incident.$inferSelect)[]): Promise<IncidentWithUpdates[]> {
    const ids = list.map((i) => i.id);
    const updates = ids.length
      ? await db
          .select()
          .from(schema.incidentUpdate)
          // withUpdates feeds public pages, feeds and subscriber mail only: internal updates never go through here
          .where(and(inArray(schema.incidentUpdate.incidentId, ids), eq(schema.incidentUpdate.visibility, "public")))
          .orderBy(desc(schema.incidentUpdate.createdAt))
      : [];
    return list.map((i) => ({ ...i, updates: updates.filter((u) => u.incidentId === i.id) }));
  }

  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

  /**
   * An alert group holds a member whose incident has moved on without an event reaching the group: resolved by hand,
   * superseded, recovered while muted or while the channel was off, deleted, or reopened without a new alert.
   */
  const groupOutOfStep = sql`exists (
    select 1 from alert_group_member gm left join incident gi on gi.id = gm.incident_id
    where gm.group_id = alert_group.id and gm.cycle = alert_group.cycle
      and ((gm.active and (gi.id is null or gi.resolved_at is not null))
        or (not gm.active and gm.notified_active and (gi.id is null or gi.resolved_at is null))))`;

  /** The group lists an external alert and its project is under maintenance: its summaries wait for the window to end. */
  const groupHeldByMaintenance = sql`(exists (
    select 1 from maintenance_window hw where hw.organization_id = alert_group.organization_id and hw.project_id = alert_group.project_id
      and hw.starts_at <= now() and hw.ends_at >= now() and cardinality(hw.monitor_ids) = 0)
    and exists (
      select 1 from alert_group_member hm join incident hi on hi.id = hm.incident_id
      where hm.group_id = alert_group.id and hm.cycle = alert_group.cycle and hi.evaluation_note like 'inbound:%'))`;

  /** A source that can no longer report a recovery must not leave its incidents open, or its alerts in a group's summaries. */
  async function closeInboundAlerts(tx: Tx, integrationId: string, body: string) {
    const now = new Date();
    const a = schema.inboundAlert;
    const g = schema.alertGroup;
    const m = schema.alertGroupMember;
    const incidents = (await tx.select({ id: a.incidentId }).from(a).where(eq(a.integrationId, integrationId)))
      .flatMap((r) => (r.id ? [r.id] : []));
    await tx.update(a).set({ state: "resolved", endsAt: now, openingSuppressed: false, updatedAt: now })
      .where(and(eq(a.integrationId, integrationId), eq(a.state, "firing")));
    if (!incidents.length) return;
    // the group first, as everything else that changes members does; its next flush closes it when nothing is left
    const members = await tx.select({ id: m.id, groupId: m.groupId }).from(m).where(inArray(m.incidentId, incidents));
    if (members.length) {
      await tx.update(g).set({ nextUpdateAt: sql`coalesce(${g.nextUpdateAt}, now())`, updatedAt: now })
        .where(and(inArray(g.id, [...new Set(members.map((r) => r.groupId))]), eq(g.status, "active")));
      await tx.update(m).set({ active: false, notifiedActive: false, updatedAt: now }).where(inArray(m.id, members.map((r) => r.id)));
    }
    const closed = await tx.update(schema.incident)
      .set({ status: "resolved", resolvedAt: now, nextReminderAt: null, nextEscalationAt: null })
      .where(and(inArray(schema.incident.id, incidents), isNull(schema.incident.resolvedAt)))
      .returning({ id: schema.incident.id });
    if (closed.length) {
      await tx.insert(schema.incidentUpdate).values(closed.map((i) => ({
        incidentId: i.id, status: "resolved" as const, body, visibility: "internal" as const, byPerson: false,
      })));
    }
  }

  /** A disabled or replaced rule must release its pending updates and repeat clocks, including inherited ones. */
  async function retireAlertGroups(tx: Tx, orgId: string, settings: ProjectAlerting, projectId?: string) {
    const g = schema.alertGroup;
    const key = settings.groupingMode === "project" ? "project"
      : settings.groupingMode === "tag" ? `tag:${settings.groupingTag?.trim()}` : null;
    const scope = projectId ? eq(g.projectId, projectId) : inArray(g.projectId,
      tx.select({ id: schema.project.id }).from(schema.project)
        .where(and(eq(schema.project.organizationId, orgId), eq(schema.project.alertingCustom, false))));
    const now = new Date();
    await tx.update(g).set({ status: "resolved", closedAt: now, updatedAt: now, nextUpdateAt: null, nextRepeatAt: null })
      .where(and(eq(g.organizationId, orgId), eq(g.status, "active"), scope, key ? ne(g.groupKey, key) : undefined));
  }

  /**
   * Hands out the next incident number of the incident's project. The counter row is bumped with one UPDATE inside the
   * caller's transaction, so concurrent creators queue on the row lock and never see the same number; a rolled-back
   * insert rolls the counter back with it.
   */
  async function allocateNumber(tx: Tx, inc: { organizationId: string; monitorId?: string | null; projectId?: string | null }) {
    let projectId = inc.projectId ?? null;
    if (inc.monitorId) {
      const [m] = await tx
        .select({ projectId: schema.monitor.projectId })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.id, inc.monitorId), eq(schema.monitor.organizationId, inc.organizationId)));
      if (!m) throw new IncidentMonitorMissingError();
      projectId = m.projectId;
    }
    if (projectId) {
      const [owned] = await tx
        .select({ id: schema.project.id })
        .from(schema.project)
        .where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, inc.organizationId)));
      if (!owned) throw new Error("incident project missing");
      projectId = owned.id;
    }
    if (!projectId) {
      const oldest = () => tx.select({ id: schema.project.id }).from(schema.project).where(eq(schema.project.organizationId, inc.organizationId)).orderBy(asc(schema.project.createdAt), asc(schema.project.id)).limit(1);
      [projectId] = await oldest().then((r) => r.map((x) => x.id));
      if (!projectId) {
        // Every workspace normally has its first project already; create it inside this transaction when an old or manually
        // assembled workspace does not, rather than writing an incident no project can own.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"project:" + inc.organizationId}))`);
        [projectId] = await oldest().then((r) => r.map((x) => x.id));
        if (!projectId) {
          const [created] = await tx.insert(schema.project).values({ organizationId: inc.organizationId, name: "Default" }).returning({ id: schema.project.id });
          projectId = created.id;
        }
      }
    }
    const [p] = await tx
      .update(schema.project)
      .set({ incidentSeq: sql`${schema.project.incidentSeq} + 1` })
      .where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, inc.organizationId)))
      .returning({ n: schema.project.incidentSeq });
    if (!p) throw new Error("incident project missing");
    return { projectId, number: p.n };
  }

  /** Count one run in the monitor's hourly rollup. */
  async function foldIntoRollup(monitorId: string, ok: boolean, latencyMs: number | null) {
    await db
      .insert(schema.checkRollup)
      .values({
        monitorId,
        bucket: sql`date_trunc('hour', now())`,
        total: 1,
        ok: ok ? 1 : 0,
        latencySum: latencyMs ?? 0,
        latencyN: latencyMs == null ? 0 : 1,
      })
      .onConflictDoUpdate({
        target: [schema.checkRollup.monitorId, schema.checkRollup.bucket],
        set: {
          total: sql`${schema.checkRollup.total} + 1`,
          ok: sql`${schema.checkRollup.ok} + ${ok ? 1 : 0}`,
          latencySum: sql`${schema.checkRollup.latencySum} + ${latencyMs ?? 0}`,
          latencyN: sql`${schema.checkRollup.latencyN} + ${latencyMs == null ? 0 : 1}`,
        },
      });
  }

  /**
   * The lock every path that can raise a workspace's active-monitor count takes (create, import, resume), so the
   * count it checks and the writes that follow stay atomic against each other.
   */
  const monitorCapLock = async (tx: Tx, orgId: string) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"monitor-cap:" + orgId}))`);
  };

  /** Active monitors as the plan cap counts them: not paused, and not a server's own monitor. Callers hold `monitorCapLock`. */
  async function countedMonitors(tx: Tx, orgId: string) {
    const [{ n }] = await tx
      .select({ n: count() })
      .from(schema.monitor)
      .where(and(eq(schema.monitor.organizationId, orgId), sql`${schema.monitor.status} <> 'paused'`, sql`${schema.monitor.id} not in (select monitor_id from server where organization_id = ${orgId} and monitor_id is not null)`));
    return n;
  }

  /**
   * The body of `updateMonitor`, on a caller's transaction so the cap check can share it. With `maxActive` set, a
   * patch that would start counting a monitor that does not count yet is refused under the row lock, before any write.
   */
  async function applyMonitorPatch(tx: Tx, orgId: string, id: string, scope: Scope, patch: Parameters<Repo["updateMonitor"]>[3], maxActive?: number | null) {
    const [current] = await tx.select().from(schema.monitor)
      .where(and(eq(schema.monitor.id, id), eq(schema.monitor.organizationId, orgId), inScope(scope, schema.monitor.projectId))).for("update");
    if (!current) return null;
    if (maxActive !== undefined && maxActive !== null) {
      const [server] = await tx.select({ id: schema.server.id }).from(schema.server).where(and(eq(schema.server.monitorId, id), eq(schema.server.organizationId, orgId)));
      const before = current.status !== "paused" && !server;
      const afterStatus = patch.status ?? (patch.paused === true ? "paused" : patch.paused === false && current.status === "paused" ? "pending" : current.status);
      if (!before && afterStatus !== "paused" && !server) {
        const active = await countedMonitors(tx, orgId);
        if (active + 1 > maxActive) return { limit: { active, max: maxActive } };
      }
    }
    // Only actual changes to measurement or freshness invalidate observation coverage.
    const changedPause = patch.paused !== undefined && patch.paused !== current.paused;
    const effective = { ...patch };
    if (patch.mcpConfig && patch.mcpConfig.oauth === undefined) {
      // Retain the locked current token: the form may predate an OAuth refresh rotation.
      effective.mcpConfig = { ...patch.mcpConfig, oauth: current.mcpConfig?.oauth ?? null };
    } else if (patch.mcpConfig?.oauth?.mode === "refresh_token" && !patch.mcpConfig.oauth.refreshToken) {
      // Clients never echo the rotating token back (a copy is stale after the next check): an omitted one means
      // "keep the stored token", read here under the row lock so a concurrent rotation is never overwritten.
      const stored = current.mcpConfig?.oauth;
      const { refreshToken: _omitted, ...oauth } = patch.mcpConfig.oauth;
      effective.mcpConfig = { ...patch.mcpConfig, oauth: stored?.mode === "refresh_token" && stored.refreshToken ? { ...oauth, refreshToken: stored.refreshToken } : oauth };
    }
    if (patch.paused !== undefined && !changedPause) {
      // The route derives these controls from paused; repeating the current value is not a resume.
      delete effective.status;
      delete effective.nextCheckAt;
    }
    const measured = ["paused", "target", "method", "expectedStatus", "acceptedStatuses", "intervalSec", "timeoutMs", "graceSec", "slowThresholdMs", "regions", "minRegionsFailing", "keyword", "keywordMode", "expectedLocation", "jsonAssertions", "changePaths", "metrics", "requestBody", "apiFlow", "headers", "wsMessage", "mcpConfig"];
    const comparable = (key: string, value: unknown) => JSON.stringify(
      key === "regions" && Array.isArray(value) ? [...value].sort()
        : key === "mcpConfig" ? comparableMcpConfig(value as import("@openuptime/repo").McpConfig | null | undefined) : value,
      (_name, part) => part && typeof part === "object" && !Array.isArray(part)
        ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a.localeCompare(b))) : part,
    );
    const changed = Object.entries(effective).some(([key, value]) => measured.includes(key)
      && comparable(key, value) !== comparable(key, current[key as keyof typeof current]));
    const resetExpiry = (effective.target !== undefined && effective.target !== current.target) || (effective.domainExpiryWarnDays !== undefined && effective.domainExpiryWarnDays !== current.domainExpiryWarnDays);
    // The baseline is approval of this server's contract, not of a probe's arguments or assertions.
    // Editing a check (including switching schema checks off/on) must not silently approve a changed schema.
    const resetMcpBaseline = current.type === "mcp" && Object.entries(effective).some(([key, value]) => ["target", "headers"].includes(key)
      && comparable(key, value) !== comparable(key, current[key as keyof typeof current]));
    const resetMcpObservation = resetMcpBaseline || (current.type === "mcp" && effective.mcpConfig !== undefined
      && comparable("mcpConfig", effective.mcpConfig) !== comparable("mcpConfig", current.mcpConfig));
    // Field values depend on what is requested, not on when or where: pausing, the interval or regions keep the
    // baseline, so a change made while paused is still reported on the first check after resuming.
    const resetFieldBaseline = Object.entries(effective).some(([key, value]) => ["type", "target", "method", "requestBody", "headers", "apiFlow", "changePaths"].includes(key)
      && comparable(key, value) !== comparable(key, current[key as keyof typeof current]));
    const resetMetricStates = Object.entries(effective).some(([key, value]) => ["type", "target", "method", "requestBody", "headers", "apiFlow"].includes(key)
      && comparable(key, value) !== comparable(key, current[key as keyof typeof current]));
    const metricStates = resetMetricStates ? null : effective.metrics !== undefined || effective.regions !== undefined
      ? pruneMetricStates(current.metricStates, effective.metrics ?? current.metrics, effective.regions ?? current.regions) : undefined;
    const [row] = await tx.update(schema.monitor).set({ ...effective, ...(metricStates !== undefined ? { metricStates } : {}), ...(resetMcpBaseline ? { mcpBaseline: null } : {}), ...(resetMcpObservation ? { mcpObservation: null } : {}), ...(resetExpiry ? { domainExpiry: null } : {}), ...(resetFieldBaseline ? { changeBaseline: null, changeHistorySince: null } : {}), ...(changedPause ? { consecutiveSuccesses: 0 } : {}), ...(changed ? { coverageRevision: current.coverageRevision + 1 } : {}) })
      .where(eq(schema.monitor.id, id)).returning();
    if (changed) {
      const at = await coverageTime(tx, id);
      await tx.insert(schema.monitorObservation).values({
        monitorId: id, observedAt: at,
        state: row.paused ? "paused" : "unknown", revision: row.coverageRevision,
      });
    }
    return row;
  }

  const repo: Repo = {
    ...serverRepo(db),
    // ── workspaces, users, projects ────────────────────────────────────────────
    async isMember(userId, orgId) {
      const [ok] = await db
        .select({ id: schema.member.id })
        .from(schema.member)
        .where(and(eq(schema.member.userId, userId), eq(schema.member.organizationId, orgId)))
        .limit(1);
      return !!ok;
    },
    async hasPendingInvitation(email) {
      const [row] = await db
        .select({ id: schema.invitation.id })
        .from(schema.invitation)
        .where(and(sql`lower(${schema.invitation.email}) = ${email.trim().toLowerCase()}`, eq(schema.invitation.status, "pending"), gte(schema.invitation.expiresAt, new Date())))
        .limit(1);
      return !!row;
    },
    async memberRole(userId, orgId) {
      const [m] = await db
        .select({ role: schema.member.role })
        .from(schema.member)
        .where(and(eq(schema.member.userId, userId), eq(schema.member.organizationId, orgId)))
        .limit(1);
      return m?.role ?? null;
    },
    async anyWorkspaceOf(userId) {
      // Without an active workspace, creating another one must not change the scope of a retry.
      const [m] = await db.select({ id: schema.member.organizationId }).from(schema.member)
        .where(eq(schema.member.userId, userId))
        .orderBy(asc(schema.member.createdAt), asc(schema.member.organizationId)).limit(1);
      return m?.id ?? null;
    },
    async hasOAuthConsent(userId, clientId) {
      const [row] = await db
        .select({ id: schema.oauthConsent.id })
        .from(schema.oauthConsent)
        .where(and(eq(schema.oauthConsent.userId, userId), eq(schema.oauthConsent.clientId, clientId)))
        .limit(1);
      return !!row;
    },
    async ensureOAuthResource(identifier, name, scopes) {
      const now = new Date();
      await db
        .insert(schema.oauthResource)
        .values({ id: crypto.randomUUID(), identifier, name, allowedScopes: scopes, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: schema.oauthResource.identifier, set: { allowedScopes: scopes, updatedAt: now }, setWhere: sql`${schema.oauthResource.allowedScopes} is distinct from ${sql.param(scopes, schema.oauthResource.allowedScopes)}::text[]` });
    },
    async workspacesOf(userId) {
      return db
        .select({ id: schema.organization.id, name: schema.organization.name })
        .from(schema.member)
        .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
        .where(eq(schema.member.userId, userId));
    },
    async organization(orgId) {
      const [o] = await db.select().from(schema.organization).where(eq(schema.organization.id, orgId));
      return o ?? null;
    },
    async userProfile(userId) {
      const [u] = await db
        .select({ name: schema.user.name, email: schema.user.email, locale: schema.user.locale, emailVerified: schema.user.emailVerified, twoFactorEnabled: schema.user.twoFactorEnabled })
        .from(schema.user)
        .where(eq(schema.user.id, userId));
      return u ?? null;
    },
    async setUserLocale(userId, locale) {
      await db.update(schema.user).set({ locale }).where(eq(schema.user.id, userId));
    },
    async localeByEmail(email) {
      const [u] = await db.select({ locale: schema.user.locale }).from(schema.user).where(eq(schema.user.email, email.toLowerCase())).limit(1);
      return u?.locale ?? null;
    },
    async ownerLocale(orgId) {
      const [r] = await db
        .select({ locale: schema.user.locale })
        .from(schema.member)
        .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.role, "owner")))
        .limit(1);
      return r?.locale ?? null;
    },
    async exportAccount(uid) {
      const [u] = await db.select().from(schema.user).where(eq(schema.user.id, uid));
      const memberships = await db
        .select({ organizationId: schema.member.organizationId, role: schema.member.role, joinedAt: schema.member.createdAt, name: schema.organization.name })
        .from(schema.member)
        .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
        .where(eq(schema.member.userId, uid));
      const admin = memberships.filter((m) => m.role === "owner" || m.role === "admin").map((m) => m.organizationId);
      const q = <T>(s: SQL) => rows<T>(db.execute(s));
      const workspaces: unknown[] = [];
      for (const m of memberships) {
        const base = { id: m.organizationId, name: m.name, role: m.role, joinedAt: m.joinedAt };
        if (!admin.includes(m.organizationId)) { workspaces.push(base); continue; }
        const id = m.organizationId;
        workspaces.push({
          ...base,
          projects: await q(sql`select id, name, created_at from project where organization_id = ${id}`),
          monitors: await q(sql`select id, project_id, name, type, target, method, expected_status, accepted_statuses, interval_sec, timeout_ms, failure_threshold, keyword, keyword_mode, expected_location, headers, request_body, ws_message, tags, slow_threshold_ms, slow_alert_after, created_at from monitor where organization_id = ${id}`),
          channels: await q(sql`select id, project_id, name, type, config, enabled, created_at from alert_channel where organization_id = ${id}`),
          incidents: await q(sql`select id, monitor_id, title, status, severity, auto, started_at, resolved_at from incident where organization_id = ${id}`),
          statusPages: await q(sql`select id, project_id, slug, title, theme, created_at from status_page where organization_id = ${id}`),
          maintenanceWindows: await q(sql`select id, name, starts_at, ends_at from maintenance_window where organization_id = ${id}`),
          members: await q(sql`select u.name, u.email, m.role, m.created_at from member m join "user" u on u.id = m.user_id where m.organization_id = ${id}`),
        });
      }
      const sessions = await q(sql`select ip_address, user_agent, created_at, expires_at from session where user_id = ${uid}`);
      return {
        user: u ? { id: u.id, name: u.name, email: u.email, emailVerified: u.emailVerified, locale: u.locale, twoFactorEnabled: u.twoFactorEnabled, createdAt: u.createdAt } : null,
        sessions,
        workspaces,
      };
    },
    async counts(o, p) {
      const r = await rows<Record<string, number>>(db.execute(sql`select
        (select count(*)::int from monitor where organization_id = ${o} and project_id = ${p}) as monitors,
        (select count(*)::int from incident i
           where i.organization_id = ${o} and i.status <> 'resolved' and i.project_id = ${p}) as incidents,
        (select count(*)::int from status_page where organization_id = ${o} and project_id = ${p}) as "status-pages",
        (select count(*)::int from alert_channel where organization_id = ${o} and (project_id = ${p} or project_id is null)) as alerting`));
      return r[0] as never;
    },

    async cachedRdap(key, load, refreshAheadMs = 0) {
      return db.transaction(async (tx) => {
        // Bound lock waits; a busy registry lookup must not hold another check indefinitely.
        await tx.execute(sql`set local lock_timeout = '3000ms'`);
        // Serialize cache fills across processes; store data only, never request-bound promises.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"rdap:" + key}))`);
        const [hit] = await tx.select().from(schema.rdapCache).where(eq(schema.rdapCache.key, key));
        if (hit && hit.expiresAt.getTime() > Date.now() + ((hit.value as { error?: unknown })?.error ? 0 : refreshAheadMs)) return hit;
        const fresh = await load();
        await tx.insert(schema.rdapCache).values({ key, ...fresh }).onConflictDoUpdate({ target: schema.rdapCache.key, set: fresh });
        return fresh;
      });
    },
    async activeMonitorCount(o) {
      const r = await rows<{ n: number }>(db.execute(sql`select count(*)::int as n from monitor where organization_id = ${o} and status <> 'paused'
        and id not in (select monitor_id from server where organization_id = ${o} and monitor_id is not null)`));
      return r[0]?.n ?? 0;
    },

    async ownedWorkspaces(userId) {
      const owned = await db
        .select({ id: schema.organization.id, name: schema.organization.name })
        .from(schema.member)
        .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
        .where(and(eq(schema.member.userId, userId), eq(schema.member.role, "owner")));
      const out = [];
      for (const o of owned) {
        const [n] = await db.select({ n: count() }).from(schema.member).where(eq(schema.member.organizationId, o.id));
        out.push({ ...o, members: n.n });
      }
      return out;
    },
    async deleteWorkspaces(ids) {
      for (const id of ids) await db.delete(schema.organization).where(eq(schema.organization.id, id));
    },
    async createPersonalWorkspace(w) {
      await db.transaction(async (tx) => {
        const at = new Date();
        await tx.insert(schema.organization).values({ id: w.id, name: w.name, slug: w.slug, createdAt: at });
        await tx.insert(schema.member).values({ id: crypto.randomUUID(), organizationId: w.id, userId: w.ownerId, role: "owner", createdAt: at });
        await tx.insert(schema.project).values({ organizationId: w.id, name: "Default" });
      });
      // alerts need somewhere to go from the first monitor on: the owner's own address, when it is verified
      await repo.addDefaultEmailChannels({ orgId: w.id }).catch((e) => log.error("default email channel failed", e));
    },
    async preferredWorkspace(userId) {
      const mine = await db
        .select({ organizationId: schema.member.organizationId })
        .from(schema.member)
        .where(eq(schema.member.userId, userId))
        .orderBy(desc(schema.member.createdAt));
      const [last] = await db
        .select({ organizationId: schema.session.activeOrganizationId })
        .from(schema.session)
        .where(eq(schema.session.userId, userId))
        .orderBy(desc(schema.session.createdAt))
        .limit(1);
      return (mine.find((x) => x.organizationId === last?.organizationId) ?? mine[0])?.organizationId ?? null;
    },

    listProjects: (orgId, scope) =>
      db
        .select({ id: schema.project.id, name: schema.project.name, createdAt: schema.project.createdAt })
        .from(schema.project)
        .where(and(eq(schema.project.organizationId, orgId), inScope(scope, schema.project.id)))
        .orderBy(asc(schema.project.createdAt)),
    async countProjects(orgId) {
      const [n] = await db.select({ n: count() }).from(schema.project).where(eq(schema.project.organizationId, orgId));
      return n.n;
    },
    async projectOverview(orgId, scope) {
      const list = await db
        .select({ id: schema.project.id, name: schema.project.name })
        .from(schema.project)
        .where(and(eq(schema.project.organizationId, orgId), inScope(scope, schema.project.id)))
        .orderBy(asc(schema.project.createdAt));
      if (!list.length) return [];
      const ids = sql.join(list.map((p) => sql`${p.id}::uuid`), sql`, `);
      const [mon, inc] = await Promise.all([
        rows<{ project_id: string; monitors: number; down: number }>(
          db.execute(sql`select project_id, count(*)::int as monitors, (count(*) filter (where status = 'down'))::int as down
            from monitor where organization_id = ${orgId} and project_id in (${ids}) group by project_id`),
        ),
        rows<{ project_id: string; n: number }>(
          db.execute(sql`select i.project_id, count(*)::int as n
            from incident i
            where i.organization_id = ${orgId} and i.status <> 'resolved' and i.project_id in (${ids}) group by 1`),
        ),
      ]);
      return list.map((p) => {
        const m = mon.find((x) => x.project_id === p.id);
        return { id: p.id, name: p.name, monitors: m?.monitors ?? 0, down: m?.down ?? 0, openIncidents: inc.find((x) => x.project_id === p.id)?.n ?? 0 };
      });
    },
    async createProject(orgId, name) {
      const [row] = await db.insert(schema.project).values({ organizationId: orgId, name }).returning();
      return row;
    },
    async renameProject(orgId, id, name) {
      const [row] = await db
        .update(schema.project)
        .set({ name })
        .where(and(eq(schema.project.id, id), eq(schema.project.organizationId, orgId)))
        .returning();
      return row ?? null;
    },
    async deleteProject(orgId, id) {
      await db.delete(schema.project).where(and(eq(schema.project.id, id), eq(schema.project.organizationId, orgId)));
    },
    async resolveProject(orgId, wanted) {
      if (wanted && UUID.test(wanted)) {
        const [p] = await db
          .select({ id: schema.project.id })
          .from(schema.project)
          .where(and(eq(schema.project.id, wanted), eq(schema.project.organizationId, orgId)));
        if (p) return p.id;
      }
      const [first] = await db.select({ id: schema.project.id }).from(schema.project).where(eq(schema.project.organizationId, orgId)).orderBy(asc(schema.project.createdAt)).limit(1);
      return first ? first.id : ensureDefaultProject(orgId);
    },

    // ── monitors ───────────────────────────────────────────────────────────────
    async listMonitors(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      const since = new Date(Date.now() - 864e5);
      const firstHour = new Date((Math.floor(Date.now() / 36e5) - 23) * 36e5);
      const [list, series, hours] = await Promise.all([
        db
          .select({
            m: schema.monitor,
            total: sql<number>`coalesce(sum(${schema.checkRollup.total}), 0)::int`,
            okCount: sql<number>`coalesce(sum(${schema.checkRollup.ok}), 0)::int`,
            avgLatency: sql<number | null>`round(sum(${schema.checkRollup.latencySum})::numeric / nullif(sum(${schema.checkRollup.latencyN}), 0))::int`,
          })
          .from(schema.monitor)
          .leftJoin(schema.checkRollup, and(eq(schema.checkRollup.monitorId, schema.monitor.id), gte(schema.checkRollup.bucket, since)))
          .where(and(eq(schema.monitor.organizationId, orgId), inArray(schema.monitor.projectId, ids)))
          .groupBy(schema.monitor.id)
          .orderBy(schema.monitor.name),
        // last 30 latency samples per monitor, for the list sparkline
        rows<{ monitor_id: string; latency_ms: number | null }>(
          db.execute(sql`
            select monitor_id, latency_ms from (
              select r.monitor_id, r.latency_ms, row_number() over (partition by r.monitor_id order by r.checked_at desc) rn
              from check_result r join monitor m on m.id = r.monitor_id
              where m.organization_id = ${orgId} and m.project_id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}) and r.checked_at >= ${since.toISOString()}::timestamptz
            ) x where rn <= 30 order by monitor_id, rn desc`),
        ),
        // the same rollups per hour, for the 24-hour uptime bars
        db
          .select({ monitorId: schema.checkRollup.monitorId, bucket: schema.checkRollup.bucket, total: schema.checkRollup.total, ok: schema.checkRollup.ok })
          .from(schema.checkRollup)
          .innerJoin(schema.monitor, eq(schema.monitor.id, schema.checkRollup.monitorId))
          .where(and(eq(schema.monitor.organizationId, orgId), inArray(schema.monitor.projectId, ids), gte(schema.checkRollup.bucket, firstHour))),
      ]);
      const spark = new Map<string, (number | null)[]>();
      for (const r of series) (spark.get(r.monitor_id) ?? spark.set(r.monitor_id, []).get(r.monitor_id)!).push(r.latency_ms);
      // 24 hourly slots, oldest first, the current hour last: the share of checks that passed, null for an hour without checks
      const thisHour = Math.floor(Date.now() / 36e5);
      const hourly = new Map<string, (number | null)[]>();
      for (const r of hours) {
        const slot = 23 - (thisHour - Math.floor(new Date(r.bucket).getTime() / 36e5));
        if (slot < 0 || slot > 23 || !r.total) continue;
        const row = hourly.get(r.monitorId) ?? hourly.set(r.monitorId, Array<number | null>(24).fill(null)).get(r.monitorId)!;
        row[slot] = r.ok / r.total;
      }
      return list.map(({ m, total, okCount, avgLatency }) => ({
        ...m,
        uptime24h: total ? Math.round((okCount / total) * 10000) / 100 : null,
        avgLatency24h: avgLatency,
        spark: spark.get(m.id) ?? [],
        hourly: hourly.get(m.id) ?? Array<number | null>(24).fill(null),
      }));
    },
    exportMonitors: (orgId, projectId) =>
      db
        .select()
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId)))
        .orderBy(schema.monitor.name),
    async getMonitor(orgId, id, scope) {
      const [m] = await db
        .select()
        .from(schema.monitor)
        .where(and(eq(schema.monitor.id, id), eq(schema.monitor.organizationId, orgId), inScope(scope, schema.monitor.projectId)));
      return m ?? null;
    },
    async monitorDetail(orgId, monitorId, scope) {
      const [owned] = await db
        .select({ id: schema.monitor.id })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.id, monitorId), eq(schema.monitor.organizationId, orgId), inScope(scope, schema.monitor.projectId)));
      if (!owned) return null;
      const day = new Date(Date.now() - 864e5).toISOString();
      const week = new Date(Date.now() - 7 * 864e5).toISOString();
      const [results, statRows, p95Rows, incidents, regionRows] = await Promise.all([
        db.select().from(schema.checkResult).where(eq(schema.checkResult.monitorId, monitorId)).orderBy(desc(schema.checkResult.checkedAt)).limit(120),
        // uptime and averages come from the hourly rollup; only the p95 needs the raw rows of the last day
        rows<Record<string, number | null>>(
          db.execute(sql`select
            coalesce(sum(total) filter (where bucket >= ${day}::timestamptz), 0)::int as n24,
            coalesce(sum(ok) filter (where bucket >= ${day}::timestamptz), 0)::int as ok24,
            coalesce(sum(total), 0)::int as n7,
            coalesce(sum(ok), 0)::int as ok7,
            round(sum(latency_sum) filter (where bucket >= ${day}::timestamptz)::numeric / nullif(sum(latency_n) filter (where bucket >= ${day}::timestamptz), 0))::int as avg24
            from check_rollup where monitor_id = ${monitorId} and bucket >= ${week}::timestamptz`),
        ),
        rows<Record<string, number | null>>(
          db.execute(sql`select round((percentile_cont(0.95) within group (order by latency_ms))::numeric)::int as p95
            from check_result where monitor_id = ${monitorId} and checked_at >= ${day}::timestamptz`),
        ),
        db.select().from(schema.incident).where(eq(schema.incident.monitorId, monitorId)).orderBy(desc(schema.incident.startedAt)).limit(5),
        rows<{ region: string; n: number; ok_n: number; avg: number | null }>(
          db.execute(sql`select region, count(*)::int as n, count(*) filter (where ok)::int as ok_n,
            round(avg(latency_ms) filter (where ok))::int as avg
            from check_result where monitor_id = ${monitorId} and checked_at >= ${day}::timestamptz group by region order by region`),
        ),
      ]);
      const st = { ...statRows[0], ...p95Rows[0] };
      const pct = (ok: number | null, n: number | null) => (n ? Math.round(((ok ?? 0) / n) * 10000) / 100 : null);
      return {
        results,
        incidents,
        stats: { uptime24h: pct(st.ok24, st.n24), uptime7d: pct(st.ok7, st.n7), avg24h: st.avg24 ?? null, p95: st.p95 ?? null },
        regionStats: regionRows.map((r) => {
          // `results` is newest first, so the first row of a region is its latest
          const last = results.find((x) => x.region === r.region);
          return {
            region: r.region,
            checks24h: r.n,
            uptime24h: pct(r.ok_n, r.n),
            avgLatency24h: r.avg ?? null,
            last: last ? { ok: last.ok, statusCode: last.statusCode, latencyMs: last.latencyMs, error: last.error, checkedAt: last.checkedAt } : null,
          };
        }),
      };
    },
    async createMonitor(orgId, projectId, input) {
      const [row] = await db.insert(schema.monitor).values({ ...input, organizationId: orgId, projectId }).returning();
      return row;
    },
    async createMonitorWithinCap(orgId, projectId, input, maxActive) {
      if (maxActive === null) {
        const [row] = await db.insert(schema.monitor).values({ ...input, organizationId: orgId, projectId }).returning();
        return row;
      }
      return db.transaction(async (tx) => {
        await monitorCapLock(tx, orgId);
        const active = await countedMonitors(tx, orgId);
        if (active + 1 > maxActive) return { limit: { active, max: maxActive } };
        const [row] = await tx.insert(schema.monitor).values({ ...input, organizationId: orgId, projectId }).returning();
        return row;
      });
    },
    async importMonitors(orgId, projectId, inputs, options) {
      return db.transaction(async (tx) => {
        // A read-only preview never writes or reserves ids. Executions take the same per-workspace cap lock as
        // single creates and resumes, so no path can raise the count past the cap under another; the unique index
        // remains a second safeguard against duplicate source identities.
        if (!options.preview) {
          await monitorCapLock(tx, orgId);
          const sources = [...new Set(inputs.map((r) => r.source))];
          const [reserved] = await tx.select({ id: schema.monitorInventory.id }).from(schema.monitorInventory)
            .where(and(eq(schema.monitorInventory.organizationId, orgId), eq(schema.monitorInventory.projectId, projectId), inArray(schema.monitorInventory.source, sources))).limit(1);
          if (reserved) return { reservedSource: true, rows: [], limit: null };
        }
        const existing = await tx.select({ id: schema.monitor.id, source: schema.monitor.importSource, sourceId: schema.monitor.importSourceId, name: schema.monitor.name, target: schema.monitor.target })
          .from(schema.monitor).where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId)));
        const seen = new Map(existing.map((r) => [r.id as string, { name: r.name, target: r.target }]));
        // Normalize legacy rows too, so pre-fix padded identities remain deduplicated.
        const key = (source: string, sourceId: string) => JSON.stringify([source, sourceId.trim()]);
        const known = new Map(existing.map((r) => [key(r.source ?? "openuptime", r.sourceId ?? r.id), r.id as string | null]));
        const results: ImportResult[] = inputs.map((r) => {
          const k = key(r.source, r.sourceId);
          if (known.has(k)) return { source: r.source, sourceId: r.sourceId, status: "duplicate", monitorId: known.get(k)!, existing: seen.get(known.get(k)!) };
          known.set(k, null);
          return { source: r.source, sourceId: r.sourceId, status: "ready", monitorId: null };
        });
        const requested = results.filter((r) => r.status === "ready").length;
        if (options.maxActive !== null) {
          const n = await countedMonitors(tx, orgId);
          if (requested && n + requested > options.maxActive) return { rows: results, limit: { active: n, max: options.maxActive, requested } };
        }
        if (!options.preview && requested) {
          const pending = inputs.flatMap((r, i) => results[i].status === "ready" ? [{ ...r.input, organizationId: orgId, projectId, importSource: r.source, importSourceId: r.sourceId }] : []);
          const inserted = await tx.insert(schema.monitor).values(pending)
            .onConflictDoNothing({ target: [schema.monitor.organizationId, schema.monitor.projectId, schema.monitor.importSource, schema.monitor.importSourceId] })
            .returning({ id: schema.monitor.id, source: schema.monitor.importSource, sourceId: schema.monitor.importSourceId });
          const created = new Map(inserted.map((r) => [key(r.source!, r.sourceId!), r.id]));
          for (const [k, id] of created) known.set(k, id);
          if (inserted.length !== pending.length) {
            // A writer not taking the import lock may have won the unique-index race.
            const current = await tx.select({ id: schema.monitor.id, source: schema.monitor.importSource, sourceId: schema.monitor.importSourceId })
              .from(schema.monitor).where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId), isNotNull(schema.monitor.importSource)));
            for (const r of current) known.set(key(r.source!, r.sourceId!), r.id);
          }
          for (const r of results) {
            const k = key(r.source, r.sourceId);
            if (r.status === "ready") r.status = created.has(k) ? "created" : "duplicate";
            r.monitorId = known.get(k) ?? null;
          }
        }
        return { rows: results, limit: null };
      });
    },

    // ── JSON inventories ────────────────────────────────────────────────────────
    async listInventories(orgId, projectId, scope) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      return db
        .select()
        .from(schema.monitorInventory)
        .where(and(eq(schema.monitorInventory.organizationId, orgId), inArray(schema.monitorInventory.projectId, ids), inScope(scope, schema.monitorInventory.projectId)))
        .orderBy(asc(schema.monitorInventory.name), asc(schema.monitorInventory.createdAt));
    },
    async getInventory(orgId, id, scope) {
      const [row] = await db
        .select()
        .from(schema.monitorInventory)
        .where(and(eq(schema.monitorInventory.id, id), eq(schema.monitorInventory.organizationId, orgId), inScope(scope, schema.monitorInventory.projectId)));
      return row ?? null;
    },
    async inventoryBySource(orgId, projectId, source) {
      const [row] = await db
        .select()
        .from(schema.monitorInventory)
        .where(and(eq(schema.monitorInventory.organizationId, orgId), eq(schema.monitorInventory.projectId, projectId), eq(schema.monitorInventory.source, source)));
      return row ?? null;
    },
    async monitorSourceExists(orgId, projectId, source) {
      const [row] = await db
        .select({ id: schema.monitor.id })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId), eq(schema.monitor.importSource, source)))
        .limit(1);
      return Boolean(row);
    },
    async reservedInventorySources(orgId, projectId) {
      const [inventories, monitors] = await Promise.all([
        db.select({ source: schema.monitorInventory.source }).from(schema.monitorInventory)
          .where(and(eq(schema.monitorInventory.organizationId, orgId), eq(schema.monitorInventory.projectId, projectId))),
        db.select({ source: schema.monitor.importSource }).from(schema.monitor)
          .where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId), isNotNull(schema.monitor.importSource))),
      ]);
      return [...new Set([...inventories.map((r) => r.source), ...monitors.map((r) => r.source!).filter(Boolean)])];
    },
    async inventorySources(orgId, projectId) {
      const rows = await db.select({ source: schema.monitorInventory.source }).from(schema.monitorInventory)
        .where(and(eq(schema.monitorInventory.organizationId, orgId), eq(schema.monitorInventory.projectId, projectId)));
      return rows.map((r) => r.source);
    },
    async createInventory(orgId, projectId, input, maxPerWorkspace) {
      return db.transaction(async (tx) => {
        // Imports and inventory creation must reserve a source under the same lock.
        await monitorCapLock(tx, orgId);
        const [used] = await tx.select({ id: schema.monitor.id }).from(schema.monitor)
          .where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId), eq(schema.monitor.importSource, input.source))).limit(1);
        if (used) return null;
        const existing = await tx.$count(schema.monitorInventory, eq(schema.monitorInventory.organizationId, orgId));
        if (existing >= maxPerWorkspace) return { limit: maxPerWorkspace };
        const [row] = await tx.insert(schema.monitorInventory)
          .values({ ...input, organizationId: orgId, projectId })
          .onConflictDoNothing({ target: [schema.monitorInventory.organizationId, schema.monitorInventory.projectId, schema.monitorInventory.source] })
          .returning();
        return row ?? null;
      });
    },
    async updateInventory(orgId, id, scope, patch, expectedUpdatedAt) {
      const t = schema.monitorInventory;
      const [row] = await db.update(t)
        .set({ ...patch, updatedAt: new Date(Math.max(Date.now(), expectedUpdatedAt.getTime() + 1)) })
        .where(and(eq(t.id, id), eq(t.organizationId, orgId), inScope(scope, t.projectId),
          sql`date_trunc('milliseconds', ${t.updatedAt}) = ${expectedUpdatedAt.toISOString()}::timestamptz`))
        .returning();
      return row ?? null;
    },
    async deleteInventory(orgId, id, scope) {
      const rows = await db
        .delete(schema.monitorInventory)
        .where(and(eq(schema.monitorInventory.id, id), eq(schema.monitorInventory.organizationId, orgId), inScope(scope, schema.monitorInventory.projectId)))
        .returning({ id: schema.monitorInventory.id });
      return rows.length > 0;
    },
    async recordInventoryAttempt(orgId, id, attempt) {
      const set: Partial<typeof schema.monitorInventory.$inferInsert> = { lastAttemptAt: attempt.at };
      if (attempt.fetched) set.lastFetchedAt = attempt.at;
      if (attempt.synced) set.lastSyncedAt = attempt.at;
      if (attempt.error !== undefined) {
        if (attempt.error) {
          set.lastError = attempt.error.slice(0, 500);
          set.lastErrorAt = attempt.at;
        } else {
          set.lastError = null;
          set.lastErrorAt = null;
        }
      }
      const [row] = await db
        .update(schema.monitorInventory)
        .set(set)
        .where(and(eq(schema.monitorInventory.id, id), eq(schema.monitorInventory.organizationId, orgId),
          sql`date_trunc('milliseconds', ${schema.monitorInventory.updatedAt}) = ${attempt.expectedUpdatedAt.toISOString()}::timestamptz`,
          or(isNull(schema.monitorInventory.lastAttemptAt), lte(schema.monitorInventory.lastAttemptAt, attempt.at))))
        .returning();
      return row ?? null;
    },
    async claimDueInventories(limit) {
      const t = schema.monitorInventory;
      return db
        .update(t)
        .set({ nextRefreshAt: sql`now() + make_interval(secs => ${t.refreshIntervalSec})` })
        .where(inArray(t.id, sql`(select id from monitor_inventory where refresh_enabled = true and (next_refresh_at is null or next_refresh_at <= now()) order by next_refresh_at nulls first limit ${limit} for update skip locked)`))
        .returning();
    },
    async applyInventory(orgId, projectId, inventoryId, input) {
      try {
        return await db.transaction(async (tx) => {
          // Every path that can raise the workspace active-monitor count shares this lock.
          await monitorCapLock(tx, orgId);
          const [inventory] = await tx.select().from(schema.monitorInventory)
            .where(and(eq(schema.monitorInventory.id, inventoryId), eq(schema.monitorInventory.organizationId, orgId), eq(schema.monitorInventory.projectId, projectId)))
            .for("update");
          if (!inventory) return { status: "not_found" } as InventoryApplyResult;
          // Serialize overlapping syncs of this inventory's source namespace before comparing state.
          const current = await tx.select().from(schema.monitor)
            .where(and(eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId), eq(schema.monitor.importSource, input.source)))
            .for("update");
          const actualState = await input.stateHash(current);
          const claim = input.refreshClaim;
          if (inventory.source !== input.source || inventory.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
            || (claim && (!inventory.refreshEnabled || inventory.nextRefreshAt?.getTime() !== claim.nextRefreshAt?.getTime()
              || inventory.lastSyncedAt?.getTime() !== claim.lastSyncedAt?.getTime()))
            || actualState !== input.expectedStateHash) return { status: "stale", stateHash: actualState } as InventoryApplyResult;
          const bySourceId = new Map(current.map((m) => [(m.importSourceId ?? "").trim(), m] as const));
          const byId = new Map(current.map((m) => [m.id, m] as const));
          for (const u of input.update) {
            const hit = bySourceId.get(u.sourceId.trim());
            if (!hit || hit.id !== u.id) throw new InventoryApplyAbort({ status: "stale", stateHash: actualState });
          }
          for (const r of input.remove) {
            const hit = byId.get(r.id);
            if (!hit || (hit.importSourceId ?? "").trim() !== r.sourceId.trim()) throw new InventoryApplyAbort({ status: "stale", stateHash: actualState });
          }
          for (const c of input.create) {
            if (bySourceId.has(c.sourceId.trim())) throw new InventoryApplyAbort({ status: "conflict", sourceId: c.sourceId });
          }
          if (input.maxActive !== null && input.create.length) {
            const active = await countedMonitors(tx, orgId);
            const removalIds = input.remove.map((r) => r.id);
            const servers = removalIds.length
              ? await tx.select({ monitorId: schema.server.monitorId }).from(schema.server)
                .where(and(eq(schema.server.organizationId, orgId), inArray(schema.server.monitorId, removalIds)))
              : [];
            const serverIds = new Set(servers.map((r) => r.monitorId));
            const removedActive = input.remove.filter((r) => {
              const m = byId.get(r.id);
              return m && m.status !== "paused" && !serverIds.has(m.id);
            }).length;
            if (active - removedActive + input.create.length > input.maxActive) {
              return { status: "limit", limit: { active, max: input.maxActive }, requested: input.create.length } as InventoryApplyResult;
            }
          }
          const at = new Date();
          for (const r of input.remove) {
            const closed = await tx.update(schema.incident).set({ status: "resolved", resolvedAt: at })
              .where(and(eq(schema.incident.monitorId, r.id), isNull(schema.incident.resolvedAt)))
              .returning({ id: schema.incident.id });
            if (closed.length) await tx.insert(schema.incidentUpdate).values(closed.map((inc) => ({ incidentId: inc.id, status: "resolved" as const, body: "The monitor was deleted." })));
            await tx.delete(schema.server).where(eq(schema.server.monitorId, r.id));
            await tx.delete(schema.monitor).where(eq(schema.monitor.id, r.id));
          }
          for (const u of input.update) {
            const updated = await applyMonitorPatch(tx, orgId, u.id, null, u.patch);
            if (!updated) throw new InventoryApplyAbort({ status: "stale", stateHash: actualState });
          }
          if (input.create.length) {
            const inserted = await tx.insert(schema.monitor)
              .values(input.create.map((c) => ({ ...c.input, organizationId: orgId, projectId, importSource: input.source, importSourceId: c.sourceId })))
              .onConflictDoNothing({ target: [schema.monitor.organizationId, schema.monitor.projectId, schema.monitor.importSource, schema.monitor.importSourceId] })
              .returning({ id: schema.monitor.id, sourceId: schema.monitor.importSourceId });
            if (inserted.length !== input.create.length) {
              const made = new Set(inserted.map((r) => (r.sourceId ?? "").trim()));
              const missing = input.create.find((c) => !made.has(c.sourceId.trim()));
              throw new InventoryApplyAbort({ status: "conflict", sourceId: missing?.sourceId ?? input.create[0].sourceId });
            }
          }
          await tx.update(schema.monitorInventory).set({
            lastAttemptAt: at, lastFetchedAt: at, lastSyncedAt: at, lastError: null, lastErrorAt: null,
          }).where(eq(schema.monitorInventory.id, inventoryId));
          return { status: "applied", created: input.create.length, updated: input.update.length, removed: input.remove.length } as InventoryApplyResult;
        });
      } catch (e) {
        if (e instanceof InventoryApplyAbort) return e.result;
        throw e;
      }
    },
    async updateMonitor(orgId, id, scope, patch) {
      const row = await db.transaction(async (tx) => applyMonitorPatch(tx, orgId, id, scope, patch));
      return row && "limit" in row ? null : row; // no cap was passed, so a limit cannot occur
    },
    async updateMonitorWithinCap(orgId, id, scope, patch, maxActive) {
      if (maxActive === null) return db.transaction(async (tx) => applyMonitorPatch(tx, orgId, id, scope, patch));
      return db.transaction(async (tx) => {
        await monitorCapLock(tx, orgId);
        return applyMonitorPatch(tx, orgId, id, scope, patch, maxActive);
      });
    },
    async deleteMonitor(orgId, id, scope) {
      const mine = and(eq(schema.monitor.id, id), eq(schema.monitor.organizationId, orgId), inScope(scope, schema.monitor.projectId));
      await db.transaction(async (tx) => {
        // Lock the monitor before its incidents, the same order a check result takes, so deletion cannot deadlock with one.
        const [owned] = await tx.select({ id: schema.monitor.id }).from(schema.monitor).where(mine).for("update");
        if (!owned) return;
        // an outage of a monitor that no longer exists can never recover, so it is closed here rather than left open
        const closed = await tx.update(schema.incident).set({ status: "resolved", resolvedAt: new Date() }).where(and(eq(schema.incident.monitorId, owned.id), isNull(schema.incident.resolvedAt))).returning({ id: schema.incident.id });
        // the timeline says why it ended, as it does when checks pass again
        if (closed.length) await tx.insert(schema.incidentUpdate).values(closed.map((inc) => ({ incidentId: inc.id, status: "resolved" as const, body: "The monitor was deleted." })));
        // a server's monitor is the server's offline alert: deleting it deletes the server too, never leaves it unwatched
        await tx.delete(schema.server).where(eq(schema.server.monitorId, owned.id));
        await tx.delete(schema.monitor).where(eq(schema.monitor.id, owned.id));
      });
    },
    async ownedMonitorIds(orgId, ids, scope) {
      if (!ids.length) return [];
      const r = await db
        .select({ id: schema.monitor.id })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), inArray(schema.monitor.id, ids), inScope(scope, schema.monitor.projectId)));
      return r.map((m) => m.id);
    },
    async monitorByHeartbeatToken(token) {
      const [m] = await db.select().from(schema.monitor).where(eq(schema.monitor.heartbeatToken, token));
      return m ?? null;
    },

    async recordRecoveryProgress(m, ok) {
      // Write only when something changes: a failure clears a non-zero streak, a success counts while the outage lasts.
      // A healthy monitor's checks (nearly all of them) then cost a read instead of a row update.
      const [row] = await db.update(schema.monitor).set({
        consecutiveSuccesses: ok ? sql`least(${schema.monitor.consecutiveSuccesses} + 1, ${schema.monitor.recoveryThreshold})` : 0,
      }).where(and(eq(schema.monitor.id, m.id), eq(schema.monitor.paused, false), ok ? eq(schema.monitor.status, "down") : ne(schema.monitor.consecutiveSuccesses, 0)))
        .returning({ successes: schema.monitor.consecutiveSuccesses, threshold: schema.monitor.recoveryThreshold });
      if (row) return { successes: row.successes, ready: row.successes >= row.threshold };
      const [cur] = await db.select({ paused: schema.monitor.paused, successes: schema.monitor.consecutiveSuccesses, threshold: schema.monitor.recoveryThreshold })
        .from(schema.monitor).where(eq(schema.monitor.id, m.id));
      return !cur || cur.paused ? null : { successes: cur.successes, ready: cur.successes >= cur.threshold };
    },

    async completeRecovery(m, status, consecutiveSlow) {
      return db.transaction(async (tx) => {
        const [current] = await tx.select().from(schema.monitor).where(eq(schema.monitor.id, m.id)).for("update");
        if (!current || current.paused || current.status !== "down" || current.consecutiveSuccesses < current.recoveryThreshold) return null;
        const at = new Date();
        const resolved = await tx.update(schema.incident)
          .set({ status: "resolved", resolvedAt: at, nextReminderAt: null, nextEscalationAt: null })
          .where(and(eq(schema.incident.monitorId, m.id), isNull(schema.incident.resolvedAt), sql`not (${schema.incident.auto} and ${schema.incident.severity} = 'minor')`))
          .returning();
        if (resolved.length) await tx.insert(schema.incidentUpdate).values(resolved.map((inc) => ({ incidentId: inc.id, status: "resolved" as const, body: "Checks are passing again." })));
        await tx.update(schema.monitor).set({ status, consecutiveSlow, statusChangedAt: at }).where(eq(schema.monitor.id, m.id));
        return resolved;
      });
    },

    // ── checking ───────────────────────────────────────────────────────────────
    claimDue: (limit) =>
      db
        .update(schema.monitor)
        // advance from the scheduled time, so finishing a check late never pushes the next one past a whole cron tick;
        // a monitor that is far behind (paused, outage of the scheduler) restarts from now instead of catching up in a burst.
        // Intervals longer than a cron tick are anchored to a fixed offset derived from the monitor id, so monitors created
        // together do not all come due in the same tick; one that is out of phase moves into it with one shorter interval.
        .set({
          runGeneration: sql`${schema.monitor.runGeneration} + 1`,
          nextCheckAt: sql`case
            when ${schema.monitor.type} <> 'heartbeat' and ${schema.monitor.intervalSec} > 60
              then to_timestamp((floor((extract(epoch from now()) - ${phaseSec}) / ${schema.monitor.intervalSec}) + 1) * ${schema.monitor.intervalSec} + ${phaseSec})
            when ${schema.monitor.nextCheckAt} + make_interval(secs => ${schema.monitor.intervalSec}) > now()
              then ${schema.monitor.nextCheckAt} + make_interval(secs => ${schema.monitor.intervalSec})
            else now() + make_interval(secs => ${schema.monitor.intervalSec}) end`,
        })
        .where(
          inArray(
            schema.monitor.id,
            // SKIP LOCKED: overlapping cron runs (or several workers) never pick up the same monitor
            sql`(select id from monitor where paused = false and next_check_at <= now() order by next_check_at limit ${limit} for update skip locked)`,
          ),
        )
        .returning(),
    async monitorsByIds(ids) {
      return ids.length ? db.select().from(schema.monitor).where(inArray(schema.monitor.id, ids)) : [];
    },
    async beginRuns(runs) {
      // The row lock serializes duplicate starts. Generations never move backwards when an interval is shortened.
      const started = await Promise.all(
        runs.map(async ({ id, token, generation }) => {
          if (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0)) throw new Error("Invalid run generation");
          const newer = generation === undefined
            // Legacy messages can finish until this monitor starts using generation-based claims.
            ? and(eq(schema.monitor.lastRunGeneration, 0), or(isNull(schema.monitor.lastRunToken), sql`${schema.monitor.lastRunToken} < ${token.toISOString()}::timestamptz`))
            : sql`${schema.monitor.lastRunGeneration} < ${generation} and ${schema.monitor.runGeneration} >= ${generation}`;
          const won = await db
            .update(schema.monitor)
            .set({ lastRunToken: token, ...(generation !== undefined ? { lastRunGeneration: generation } : {}) })
            .where(and(eq(schema.monitor.id, id), newer))
            .returning({ id: schema.monitor.id });
          return won.length ? id : null;
        }),
      );
      return started.filter((id): id is string => id !== null);
    },
    async releaseClaims(runs) {
      await Promise.all(
        runs.map(({ id, token }) =>
          db
            .update(schema.monitor)
            .set({ nextCheckAt: sql`now()` })
            // the stored time has microseconds, the token (a JS date) milliseconds
            .where(and(eq(schema.monitor.id, id), sql`date_trunc('milliseconds', ${schema.monitor.nextCheckAt}) = ${token.toISOString()}::timestamptz`)),
        ),
      );
    },
    recordObservation: (m, result, options) => recordObservation(db, m, result, options),
    recordHeartbeatObservation: (m) => recordHeartbeatObservation(db, m),
    timeCoverage: (orgId, monitorId, scope, days, now) => timeCoverage(db, orgId, monitorId, scope, days, now),
    async recordCheck(r) {
      // the raw result and its hourly rollup in one round trip
      const latency = r.latencyMs ?? null;
      await db.execute(sql`
        with result as (
          insert into check_result (monitor_id, region, ok, status_code, latency_ms, error, mcp, metrics)
          values (${r.monitorId}, ${r.region ?? "auto"}, ${r.ok}, ${r.statusCode ?? null}, ${latency}, ${r.error ?? null}, ${r.mcp == null ? null : JSON.stringify(r.mcp)}::jsonb, ${r.metrics == null ? null : JSON.stringify(r.metrics)}::jsonb)
        )
        insert into check_rollup (monitor_id, bucket, total, ok, latency_sum, latency_n)
        values (${r.monitorId}, date_trunc('hour', now()), 1, ${r.ok ? 1 : 0}, ${latency ?? 0}, ${latency == null ? 0 : 1})
        on conflict (monitor_id, bucket) do update set
          total = check_rollup.total + 1,
          ok = check_rollup.ok + excluded.ok,
          latency_sum = check_rollup.latency_sum + excluded.latency_sum,
          latency_n = check_rollup.latency_n + excluded.latency_n`);
    },
    async recordProbeStatus(u) {
      const hasInfo = u.info !== undefined;
      await db.insert(schema.probeStatus).values({
        region: u.region,
        instance: u.instance,
        lastAttemptAt: u.attemptedAt ?? null,
        lastSuccessAt: u.succeededAt ?? null,
        lastFailureAt: u.failedAt ?? null,
        lastFailureReason: u.failedAt ? (u.failureReason ?? null) : null,
        version: hasInfo ? u.info!.version : null,
        capabilities: hasInfo ? u.info!.capabilities : null,
        infoObservedAt: hasInfo ? u.info!.observedAt : null,
        updatedAt: new Date(),
      }).onConflictDoUpdate({
        target: [schema.probeStatus.region, schema.probeStatus.instance],
        set: {
          // PostgreSQL GREATEST ignores nulls, so an absent field never erases a known one.
          lastAttemptAt: sql`greatest(${schema.probeStatus.lastAttemptAt}, excluded.last_attempt_at)`,
          lastSuccessAt: sql`greatest(${schema.probeStatus.lastSuccessAt}, excluded.last_success_at)`,
          lastFailureAt: sql`greatest(${schema.probeStatus.lastFailureAt}, excluded.last_failure_at)`,
          lastFailureReason: sql`case when excluded.last_failure_at is not null and (${schema.probeStatus.lastFailureAt} is null or excluded.last_failure_at >= ${schema.probeStatus.lastFailureAt}) then excluded.last_failure_reason else ${schema.probeStatus.lastFailureReason} end`,
          ...(hasInfo ? {
            version: sql`case when ${schema.probeStatus.infoObservedAt} is null or excluded.info_observed_at >= ${schema.probeStatus.infoObservedAt} then excluded.version else ${schema.probeStatus.version} end`,
            capabilities: sql`case when ${schema.probeStatus.infoObservedAt} is null or excluded.info_observed_at >= ${schema.probeStatus.infoObservedAt} then excluded.capabilities else ${schema.probeStatus.capabilities} end`,
            infoObservedAt: sql`greatest(${schema.probeStatus.infoObservedAt}, excluded.info_observed_at)`,
          } : {}),
          updatedAt: sql`now()`,
        },
      });
    },
    async listProbeStatus(regions) {
      if (!regions.length) return [];
      const rows = await db.select().from(schema.probeStatus).where(inArray(schema.probeStatus.region, regions));
      return rows as unknown as ProbeStatus[];
    },
    async regionWorkload(orgId, projectId, since) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      const rows = await db.select({
        region: schema.checkResult.region,
        checks: sql<number>`count(*)::int`,
        failed: sql<number>`count(*) filter (where not ${schema.checkResult.ok})::int`,
        lastCheckAt: sql<Date | string | null>`max(${schema.checkResult.checkedAt})`,
      }).from(schema.checkResult)
        .innerJoin(schema.monitor, eq(schema.monitor.id, schema.checkResult.monitorId))
        .where(and(
          eq(schema.monitor.organizationId, orgId),
          inArray(schema.monitor.projectId, ids),
          gte(schema.checkResult.checkedAt, since),
          ne(schema.checkResult.region, "auto"),
        ))
        .groupBy(schema.checkResult.region);
      return rows.map((r) => ({
        region: r.region,
        checks: Number(r.checks),
        failed: Number(r.failed),
        lastCheckAt: r.lastCheckAt ? new Date(r.lastCheckAt) : null,
      }));
    },
    async recordRegionResults(monitorId, results, summary) {
      if (!results.length) return;
      await db.insert(schema.checkResult).values(
        results.map((r) => ({ monitorId, region: r.region, ok: r.ok, statusCode: r.statusCode, latencyMs: r.latencyMs, error: r.error, metrics: r.metricValues ?? null })),
      );
      await foldIntoRollup(monitorId, summary.ok, summary.latencyMs ?? null);
    },
    async acceptDomainExpiry(snapshot, expiry) {
      // Conditional UPDATE is atomic with target/threshold edits and their metadata invalidation.
      const rows = await db.update(schema.monitor).set({ domainExpiry: expiry }).where(and(
        eq(schema.monitor.id, snapshot.id), eq(schema.monitor.type, "domain"), eq(schema.monitor.paused, false),
        eq(schema.monitor.target, snapshot.target), eq(schema.monitor.domainExpiryWarnDays, snapshot.domainExpiryWarnDays ?? 30),
      )).returning({ id: schema.monitor.id });
      return rows.length === 1;
    },
    async withMcpOAuth(snapshot, apply) {
      // Serialize refreshes with a lease row instead of a transaction, advisory lock or row lock: the token request
      // may take the whole check timeout (up to 30 s), and holding a pooled connection for it would let a few slow
      // issuers exhaust the pool. Each statement here is a single short autocommit query.
      //
      // Guarantees: while a lease is live, no other check refreshes this monitor (it gets null and reports the check
      // as inconclusive), so two checks never present the same refresh token. The holder reads the monitor only after
      // taking the lease, so it sees the token its predecessor rotated before releasing. Rotation is still a
      // compare-and-swap on the old token and coverage revision, so a rotation is never lost or applied to an edited
      // configuration.
      // Trade-off: if a holder dies, the monitor cannot refresh until the lease expires. The lease outlives the bounded
      // token request (timeoutMs) by a minute; only a holder stalled past that could overlap with the next one, and
      // even then the compare-and-swap lets just one rotation win.
      const leaseToken = crypto.randomUUID();
      const leaseSec = Math.ceil(Math.min(Math.max(snapshot.timeoutMs ?? 30_000, 1_000), 30_000) / 1000) + 60;
      const t = schema.mcpOAuthLease;
      const until = sql`now() + make_interval(secs => ${leaseSec})`;
      let taken: { monitorId: string }[];
      try {
        taken = await db.insert(t).values({ monitorId: snapshot.id, leaseToken, leaseUntil: until })
          .onConflictDoUpdate({ target: t.monitorId, set: { leaseToken, leaseUntil: until }, setWhere: sql`${t.leaseUntil} <= now()` })
          .returning({ monitorId: t.monitorId });
      } catch (error) {
        // The monitor was deleted meanwhile (foreign key violation): nothing to refresh.
        const cause = error && typeof error === "object" && "cause" in error ? error.cause : error;
        if (cause && typeof cause === "object" && "code" in cause && cause.code === "23503") return null;
        throw error;
      }
      if (!taken.length) return null;
      try {
        const [current] = await db.select().from(schema.monitor).where(and(eq(schema.monitor.id, snapshot.id),
          eq(schema.monitor.organizationId, snapshot.organizationId)));
        if (!current || current.type !== "mcp" || current.coverageRevision !== (snapshot.coverageRevision ?? 0)) return null;
        return await apply(createRepo(db), current);
      } finally {
        await db.delete(t).where(and(eq(t.monitorId, snapshot.id), eq(t.leaseToken, leaseToken)));
      }
    },
    async withMonitorResult(snapshot, apply) {
      return db.transaction(async (tx) => {
        const [current] = await tx.select().from(schema.monitor).where(and(eq(schema.monitor.id, snapshot.id),
          eq(schema.monitor.organizationId, snapshot.organizationId))).for("update");
        if (!current) return null;
        // Every result/state/incident write in apply uses this same transaction and row lock.
        // The caller performs external notifications only after this promise commits.
        return apply(createRepo(tx), current);
      });
    },
    async withFieldResult(snapshot, apply) {
      return db.transaction(async tx => {
        const [current] = await tx.select().from(schema.monitor).where(and(eq(schema.monitor.id, snapshot.id),
          eq(schema.monitor.organizationId, snapshot.organizationId))).for("update");
        if (!current || current.type !== "http" || current.paused || current.coverageRevision !== (snapshot.coverageRevision ?? 0)
          || current.runGeneration !== (snapshot.runGeneration ?? 0)
          || current.changeGeneration !== (snapshot.changeGeneration ?? 0)) return null;
        return apply(createRepo(tx), current);
      });
    },
    async setFieldBaseline(id, values, generation) {
      await db.update(schema.monitor).set({
        changeBaseline: values,
        changeGeneration: generation + 1,
        changeHistorySince: sql`coalesce(${schema.monitor.changeHistorySince}, now())`,
      }).where(eq(schema.monitor.id, id));
    },
    async withMcpResult(snapshot, apply) {
      return db.transaction(async (tx) => {
        const [current] = await tx.select().from(schema.monitor).where(and(eq(schema.monitor.id, snapshot.id),
          eq(schema.monitor.organizationId, snapshot.organizationId))).for("update");
        if (!current || current.type !== "mcp" || current.paused || current.coverageRevision !== (snapshot.coverageRevision ?? 0)
          || current.runGeneration !== (snapshot.runGeneration ?? 0)) return null;
        const comparable = (value: unknown) => JSON.stringify(value, (_key, part) => part && typeof part === "object" && !Array.isArray(part)
          ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a.localeCompare(b))) : part);
        if (comparable(current.mcpBaseline) !== comparable(snapshot.mcpBaseline ?? null)) return null;
        // Every result/state/incident write in apply uses this same transaction and row lock.
        // The caller performs external notifications only after this promise commits.
        return apply(createRepo(tx), current);
      });
    },
    async acceptMcpObservation(snapshot, observation, options = {}) {
      return db.transaction(async (tx) => {
        const [current] = await tx.select().from(schema.monitor).where(eq(schema.monitor.id, snapshot.id)).for("update");
        if (!current || current.type !== "mcp" || current.paused || current.coverageRevision !== (snapshot.coverageRevision ?? 0)) return false;
        const generation = options.generation;
        if (generation !== undefined) {
          if (!Number.isSafeInteger(generation) || generation <= 0 || generation > current.runGeneration || generation <= current.mcpGeneration) return false;
        } else if (current.runGeneration !== (snapshot.runGeneration ?? 0) || current.mcpGeneration !== (snapshot.mcpGeneration ?? 0)) {
          // A manual check may not replace a scheduled result claimed/completed after it began.
          return false;
        }
        // A concurrent discovery must not evaluate against an absent or replaced baseline.
        const comparable = (value: unknown) => JSON.stringify(value, (_key, part) => part && typeof part === "object" && !Array.isArray(part)
          ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a.localeCompare(b))) : part);
        if (comparable(current.mcpBaseline) !== comparable(snapshot.mcpBaseline ?? null)) return false;
        if (generation === undefined && comparable(current.mcpObservation) !== comparable(snapshot.mcpObservation ?? null)) return false;
        const canBaseline = options.ok === true && completeMcpDiscovery(observation) && current.mcpConfig?.schemaCheck && current.mcpBaseline === null
          && ["schema", "tools/call", "assertions", "complete"].includes(observation.stage);
        const saved: McpObservation = { ...observation, id: crypto.randomUUID(), schemaHash: await mcpSchemaHash(observation.tools), checkedAt: new Date().toISOString() };
        await tx.update(schema.monitor).set({
          mcpObservation: saved,
          ...(canBaseline ? { mcpBaseline: observation.tools } : {}),
          ...(generation !== undefined ? { mcpGeneration: generation } : {}),
        }).where(eq(schema.monitor.id, current.id));
        return true;
      });
    },
    async acceptMcpBaseline(orgId, id, scope, expected) {
      return db.transaction(async (tx) => {
        const [current] = await tx.select().from(schema.monitor).where(and(eq(schema.monitor.id, id), eq(schema.monitor.organizationId, orgId),
          eq(schema.monitor.type, "mcp"), inScope(scope, schema.monitor.projectId))).for("update");
        if (!current) return { status: "not_found" as const };
        const seen = current.mcpObservation;
        if (!expected || !seen?.id || seen.id !== expected.observationId || seen.schemaHash !== expected.schemaHash) return { status: "stale" as const };
        if (!completeMcpDiscovery(seen)) return { status: "incomplete" as const };
        const [row] = await tx.update(schema.monitor).set({ mcpBaseline: seen.tools,
          coverageRevision: current.coverageRevision + 1, nextCheckAt: sql`now()` }).where(eq(schema.monitor.id, id)).returning();
        const at = await coverageTime(tx, id);
        await tx.insert(schema.monitorObservation).values({ monitorId: id, observedAt: at,
          state: row.paused ? "paused" : "unknown", revision: row.coverageRevision });
        return { status: "accepted" as const, monitor: row };
      });
    },
    async resetMcpBaseline(orgId, id, scope, expected) {
      const result = await createRepo(db).acceptMcpBaseline(orgId, id, scope, expected);
      return result.status === "accepted" ? result.monitor : null;
    },
    async rotateMcpRefreshToken(snapshot, oldToken, newToken) {
      if (!newToken || newToken.length > 16384) return false;
      const rows = await db.update(schema.monitor).set({
        mcpConfig: sql`jsonb_set(${schema.monitor.mcpConfig}, '{oauth,refreshToken}', to_jsonb(${newToken}::text), false)`,
      }).where(and(eq(schema.monitor.id, snapshot.id), eq(schema.monitor.type, "mcp"),
        eq(schema.monitor.coverageRevision, snapshot.coverageRevision ?? 0),
        sql`${schema.monitor.mcpConfig}->'oauth'->>'refreshToken' = ${oldToken}`)).returning({ id: schema.monitor.id });
      return rows.length === 1;
    },
    async mcpHistory(orgId, id, scope, options = {}) {
      const [owned] = await db.select({ id: schema.monitor.id }).from(schema.monitor).where(and(eq(schema.monitor.id, id),
        eq(schema.monitor.organizationId, orgId), eq(schema.monitor.type, "mcp"), inScope(scope, schema.monitor.projectId)));
      if (!owned) return null;
      const days = options.days === 30 ? 30 : 7;
      const limit = Math.min(200, Math.max(1, options.limit ?? 50));
      const since = sql`now() - make_interval(days => ${days})`;
      const results = await db.select().from(schema.checkResult).where(and(eq(schema.checkResult.monitorId, id),
        isNotNull(schema.checkResult.mcp), gte(schema.checkResult.checkedAt, since),
        options.before ? lt(schema.checkResult.checkedAt, options.before) : undefined))
        .orderBy(desc(schema.checkResult.checkedAt), desc(schema.checkResult.id)).limit(limit);
      const totals = await db.execute<{ samples: number; p50: number | null; p95: number | null }>(sql`
        select count(latency_ms)::int as samples, percentile_cont(0.5) within group (order by latency_ms) as p50,
          percentile_cont(0.95) within group (order by latency_ms) as p95
        from check_result where monitor_id = ${id} and mcp is not null and checked_at >= ${since}`);
      const stages = await db.execute<{ stage: string; samples: number; p50: number | null; p95: number | null }>(sql`
        select timing.key as stage, count(*)::int as samples,
          percentile_cont(0.5) within group (order by (timing.value #>> '{}')::double precision) as p50,
          percentile_cont(0.95) within group (order by (timing.value #>> '{}')::double precision) as p95
        from check_result cross join lateral jsonb_each(mcp->'timings') as timing
        where monitor_id = ${id} and mcp is not null and checked_at >= ${since} and jsonb_typeof(timing.value) = 'number'
        group by timing.key`);
      const changed = await db.execute<{ id: string; checkedAt: Date; mcp: import("@openuptime/repo").McpCheckDiagnostics }>(sql`
        with snapshots as (
          select id, checked_at, mcp,
            lag(jsonb_build_array(mcp->'changes', mcp->'drift')) over (order by checked_at, id) as previous
          from check_result where monitor_id = ${id} and mcp is not null and checked_at >= ${since}
        )
        select id, checked_at as "checkedAt", mcp from snapshots
        where (jsonb_array_length(coalesce(mcp->'changes', '[]'::jsonb)) > 0 or jsonb_array_length(coalesce(mcp->'drift', '[]'::jsonb)) > 0)
          and jsonb_build_array(mcp->'changes', mcp->'drift') is distinct from previous
        order by checked_at desc, id desc limit 100`);
      const metrics = { ...totals[0], stages: Object.fromEntries(stages.map(({ stage, ...values }) => [stage, values])) };
      return { results: results as McpCheckHistory[], metrics, changes: changed.map(row => ({ id: row.id, checkedAt: row.checkedAt,
        severity: row.mcp?.changes.length || row.mcp?.drift?.some(d => d.severity === "breaking") ? "breaking" : row.mcp?.drift?.some(d => d.severity === "warning") ? "warning" : "info",
        changes: row.mcp?.changes ?? [], drift: row.mcp?.drift ?? [] })) } satisfies McpHistory;
    },
    async metricHistory(orgId, id, scope, options = {}) {
      const [owned] = await db.select({ id: schema.monitor.id, type: schema.monitor.type }).from(schema.monitor).where(and(eq(schema.monitor.id, id),
        eq(schema.monitor.organizationId, orgId), inScope(scope, schema.monitor.projectId)));
      if (!owned || owned.type !== "http") return null;
      const days = options.days === 30 ? 30 : options.days === 7 ? 7 : 1;
      const [setting] = await db.select({ days: schema.workspaceSetting.checkRetentionDays }).from(schema.workspaceSetting)
        .where(eq(schema.workspaceSetting.organizationId, orgId));
      const retentionDays = setting?.days ?? DEFAULT_CHECK_RETENTION_DAYS;
      const limit = Math.min(5000, Math.max(1, options.limit ?? 2000));
      const since = new Date(Date.now() - Math.min(days, retentionDays) * 86400000);
      const rows = await db.select({ region: schema.checkResult.region, checkedAt: schema.checkResult.checkedAt, ok: schema.checkResult.ok, values: schema.checkResult.metrics })
        .from(schema.checkResult).where(and(eq(schema.checkResult.monitorId, id), gte(schema.checkResult.checkedAt, since),
          options.before ? lt(schema.checkResult.checkedAt, options.before) : undefined))
        .orderBy(desc(schema.checkResult.checkedAt), desc(schema.checkResult.id)).limit(limit + 1);
      const truncated = rows.length > limit;
      return { points: rows.slice(0, limit).reverse().map(row => ({ region: row.region, checkedAt: row.checkedAt, ok: row.ok, values: row.values ?? null })), truncated };
    },
    enqueueMcpAlerts: tasks => enqueueAlerts(db, tasks),
    enqueueFieldAlerts: tasks => enqueueAlerts(db, tasks),
    async claimMcpAlerts(limit, monitorId, options) {
      const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
      return db.transaction(async tx => {
        const token = crypto.randomUUID();
        const t = schema.mcpAlertOutbox;
        const scope = monitorId ? eq(t.monitorId, monitorId) : undefined;
        const expired = sql`(${t.status} = 'leased' and ${t.leaseUntil} <= now())`;
        // Compare as uuid so the incident primary key is used; a malformed id matches nothing instead of failing the claim.
        const incidentId = sql`case when ${t.event}->'incident'->>'id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (${t.event}->'incident'->>'id')::uuid end`;
        // A delayed retry of an obsolete "down" must not block the newer recovery for an hour.
        // Active leases retain ordering; expired leases can be revoked safely via their token fence.
        const obsolete = await tx.update(t).set({ status: "skipped", error: "skipped: incident changed before delivery", leaseToken: null, leaseUntil: null })
          .where(and(scope, sql`(${t.status} = 'pending' or ${expired})`,
            sql`exists (select 1 from incident i where i.id = ${incidentId}
              and ((${t.event}->>'kind' = 'incident.opened' and i.resolved_at is not null)
                or (${t.event}->>'kind' = 'incident.resolved' and i.resolved_at is null)))`))
          .returning({ deliveryId: t.deliveryId });
        if (obsolete.length) await tx.update(schema.alertDelivery).set({ status: "skipped", ok: false,
          error: "skipped: incident changed before delivery", statusMessage: "skipped: incident changed before delivery" })
          .where(inArray(schema.alertDelivery.id, obsolete.map(row => row.deliveryId)));
        // An expired lease is an attempt whose worker died. Once that spends the budget the task fails for good,
        // so it neither retries forever nor blocks later alerts to the same recipient.
        const exhausted = await tx.update(t).set({ status: "failed", attempts: sql`${t.attempts} + 1`, error: "MCP alert delivery unavailable", leaseToken: null, leaseUntil: null })
          .where(and(scope, expired, sql`${t.attempts} + 1 >= ${maxAttempts}`))
          .returning({ deliveryId: t.deliveryId, attempts: t.attempts });
        for (const row of exhausted) await tx.update(schema.alertDelivery).set({ status: "failed", ok: false, error: "MCP alert delivery unavailable",
          statusMessage: `failed: gave up after ${row.attempts} attempts`, attempts: row.attempts }).where(eq(schema.alertDelivery.id, row.deliveryId));
        return await tx.update(t).set({ status: "leased", leaseToken: token, leaseUntil: sql`now() + interval '3 minutes'`,
          attempts: sql`case when ${t.status} = 'leased' then ${t.attempts} + 1 else ${t.attempts} end` })
          .where(inArray(t.id, sql`(select q.id from mcp_alert_outbox q
            where ((q.status = 'pending' and q.next_attempt_at <= now()) or (q.status = 'leased' and q.lease_until <= now()))
              ${monitorId ? sql`and q.monitor_id = ${monitorId}` : sql``}
              and not exists (select 1 from mcp_alert_outbox prior where prior.monitor_id = q.monitor_id and prior.recipient = q.recipient
                and prior.sequence < q.sequence and prior.status in ('pending','leased'))
            order by q.sequence limit ${Math.min(100, Math.max(1, limit))} for update of q skip locked)`)).returning() as DurableAlertTask[];
      });
    },
    async finishMcpAlert(id, leaseToken, result) {
      return db.transaction(async tx => {
        const t = schema.mcpAlertOutbox;
        const status = result.status === "retry" ? "pending" : result.status;
        const [row] = await tx.update(t).set({ status,
          attempts: sql`${t.attempts} + 1`, error: result.error ?? null, leaseToken: null, leaseUntil: null,
          nextAttemptAt: sql`now() + make_interval(secs => ${Math.min(3600, Math.max(1, result.retryInSec ?? 60))})` })
          .where(and(eq(t.id, id), eq(t.status, "leased"), eq(t.leaseToken, leaseToken), gt(t.leaseUntil, sql`now()`))).returning();
        if (!row) return false;
        // The outbox owns this log row: it stays "pending" without next_attempt_at, which the generic retry worker skips.
        await tx.update(schema.alertDelivery).set({ status,
          ok: result.status === "sent", error: result.error ?? null,
          statusMessage: result.status === "retry" ? "failed: queued for retry" : result.status === "failed" ? `failed: gave up after ${row.attempts} attempts` : result.error ?? null,
          attempts: row.attempts }).where(eq(schema.alertDelivery.id, row.deliveryId));
        return true;
      });
    },
    async renewMcpAlertLease(id, leaseToken) {
      const rows = await db.update(schema.mcpAlertOutbox).set({ leaseUntil: sql`now() + interval '3 minutes'` }).where(and(eq(schema.mcpAlertOutbox.id, id),
        eq(schema.mcpAlertOutbox.status, "leased"), eq(schema.mcpAlertOutbox.leaseToken, leaseToken), gt(schema.mcpAlertOutbox.leaseUntil, sql`now()`))).returning({ id: schema.mcpAlertOutbox.id });
      return rows.length === 1;
    },
    async settleMcpAlertQuota(id, leaseToken, decision) {
      const rows = await db.update(schema.mcpAlertOutbox).set({ quotaDecision: decision }).where(and(eq(schema.mcpAlertOutbox.id, id),
        eq(schema.mcpAlertOutbox.status, "leased"), eq(schema.mcpAlertOutbox.leaseToken, leaseToken),
        gt(schema.mcpAlertOutbox.leaseUntil, sql`now()`), isNull(schema.mcpAlertOutbox.quotaDecision))).returning({ id: schema.mcpAlertOutbox.id });
      return rows.length === 1;
    },
    async markMcpAlertQuota(id, leaseToken) {
      const rows = await db.update(schema.mcpAlertOutbox).set({ quotaAttempted: true }).where(and(eq(schema.mcpAlertOutbox.id, id),
        eq(schema.mcpAlertOutbox.status, "leased"), eq(schema.mcpAlertOutbox.leaseToken, leaseToken), gt(schema.mcpAlertOutbox.leaseUntil, sql`now()`))).returning({ id: schema.mcpAlertOutbox.id });
      return rows.length === 1;
    },
    async setMonitorState(id, state) {
      // a changed status starts a new streak
      const changed = state.status ? { statusChangedAt: sql`case when ${schema.monitor.status} is distinct from ${state.status} then now() else ${schema.monitor.statusChangedAt} end` } : {};
      await db.update(schema.monitor).set({ ...state, ...changed }).where(eq(schema.monitor.id, id));
    },
    async underMaintenance(m) {
      const now = new Date();
      const [w] = await db
        .select({ id: schema.maintenanceWindow.id })
        .from(schema.maintenanceWindow)
        .where(
          and(
            eq(schema.maintenanceWindow.organizationId, m.organizationId),
            // a window belongs to one project and never reaches another project's monitors
            eq(schema.maintenanceWindow.projectId, m.projectId),
            lte(schema.maintenanceWindow.startsAt, now),
            gte(schema.maintenanceWindow.endsAt, now),
            or(sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`, sql`${m.id} = any(${schema.maintenanceWindow.monitorIds})`),
          ),
        )
        .limit(1);
      return !!w;
    },
    // ── outbound probes ────────────────────────────────────────────────────────
    async listEnrolledProbes(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      const found = await db.select().from(schema.enrolledProbe)
        .where(and(eq(schema.enrolledProbe.organizationId, orgId), inArray(schema.enrolledProbe.projectId, ids)))
        .orderBy(desc(schema.enrolledProbe.createdAt));
      return found.map(enrolledProbeOf);
    },
    async createEnrolledProbe(input) {
      const [row] = await db.insert(schema.enrolledProbe).values(input).onConflictDoNothing().returning();
      return row ? enrolledProbeOf(row) : null;
    },
    async enrolledProbe(orgId, id, scope) {
      const [row] = await db.select().from(schema.enrolledProbe)
        .where(and(eq(schema.enrolledProbe.organizationId, orgId), eq(schema.enrolledProbe.id, id), inScope(scope, schema.enrolledProbe.projectId)));
      return row ? enrolledProbeOf(row) : null;
    },
    async enrolledProbeByRegion(orgId, projectId, region, options = {}) {
      // PostgreSQL sorts nulls first for DESC: prefer an active row, then the latest revocation.
      const [row] = await db.select().from(schema.enrolledProbe)
        .where(and(
          eq(schema.enrolledProbe.organizationId, orgId), eq(schema.enrolledProbe.projectId, projectId),
          eq(schema.enrolledProbe.region, region), options.includeRevoked ? undefined : isNull(schema.enrolledProbe.revokedAt),
        ))
        .orderBy(desc(schema.enrolledProbe.revokedAt)).limit(1);
      return row ? enrolledProbeOf(row) : null;
    },
    async enrolledProbeByTokenHash(tokenHash) {
      const [row] = await db.select().from(schema.enrolledProbe)
        .where(and(eq(schema.enrolledProbe.tokenHash, tokenHash), isNull(schema.enrolledProbe.revokedAt)));
      return row ? enrolledProbeOf(row) : null;
    },
    async revokeEnrolledProbe(orgId, id, scope, now = new Date()) {
      return db.transaction(async (tx) => {
        const [row] = await tx.update(schema.enrolledProbe).set({ revokedAt: now })
          .where(and(eq(schema.enrolledProbe.organizationId, orgId), eq(schema.enrolledProbe.id, id), inScope(scope, schema.enrolledProbe.projectId), isNull(schema.enrolledProbe.revokedAt)))
          .returning();
        if (row) {
          // Revocation ends any pending or leased work and drops its payload (which may hold monitor credentials).
          await tx.update(schema.probeJob).set({ state: "expired", payload: {}, leaseToken: null, leaseUntil: null })
            .where(and(eq(schema.probeJob.probeId, row.id), inArray(schema.probeJob.state, ["pending", "leased"])));
          return enrolledProbeOf(row);
        }
        const [existing] = await tx.select().from(schema.enrolledProbe)
          .where(and(eq(schema.enrolledProbe.organizationId, orgId), eq(schema.enrolledProbe.id, id), inScope(scope, schema.enrolledProbe.projectId)));
        return existing ? enrolledProbeOf(existing) : null;
      });
    },
    async rotateEnrolledProbeToken(orgId, id, scope, tokenHash, tokenHint, now = new Date()) {
      const [row] = await db.update(schema.enrolledProbe).set({ tokenHash, tokenHint, rotatedAt: now })
        .where(and(eq(schema.enrolledProbe.organizationId, orgId), eq(schema.enrolledProbe.id, id), inScope(scope, schema.enrolledProbe.projectId), isNull(schema.enrolledProbe.revokedAt)))
        .returning();
      return row ? enrolledProbeOf(row) : null;
    },
    async touchEnrolledProbe(probeId, info) {
      const updated = await db.update(schema.enrolledProbe).set({
        lastSeenAt: info.at, capabilities: info.capabilities, version: info.version,
        ...(info.claimed ? { lastClaimAt: info.at } : {}),
      }).where(and(eq(schema.enrolledProbe.id, probeId), isNull(schema.enrolledProbe.revokedAt))).returning({ id: schema.enrolledProbe.id });
      return updated.length > 0;
    },
    async recordEnrolledProbeResult(probeId, info) {
      await db.update(schema.enrolledProbe).set({ lastResultAt: info.at, lastError: info.error ?? null }).where(eq(schema.enrolledProbe.id, probeId));
    },
    async createProbeJob(input) {
      const [row] = await db.insert(schema.probeJob).values(input).returning();
      return probeJobOf(row);
    },
    async claimProbeJobs(probeId, limit, leaseSec, now = new Date(), runGraceMs) {
      const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit) || 1));
      const lease = Math.max(1, Math.min(300, Math.trunc(leaseSec) || 30));
      return db.transaction(async (tx) => {
        // Serialize with a concurrent revocation: a revoked probe must not be handed another job.
        const [probe] = await tx.select({ revokedAt: schema.enrolledProbe.revokedAt }).from(schema.enrolledProbe).where(eq(schema.enrolledProbe.id, probeId)).for("share");
        if (!probe || probe.revokedAt) return [];
        // Expired jobs are closed here so their payloads (and credentials) do not linger.
        await tx.update(schema.probeJob).set({ state: "expired", payload: {}, leaseToken: null, leaseUntil: null })
          .where(and(eq(schema.probeJob.probeId, probeId), inArray(schema.probeJob.state, ["pending", "leased"]), lte(schema.probeJob.expiresAt, now)));
        const due = await tx.select().from(schema.probeJob)
          .where(and(eq(schema.probeJob.probeId, probeId), gt(schema.probeJob.expiresAt, now), or(eq(schema.probeJob.state, "pending"), and(eq(schema.probeJob.state, "leased"), lte(schema.probeJob.leaseUntil, now)))))
          .orderBy(asc(schema.probeJob.createdAt)).limit(safeLimit).for("update", { skipLocked: true });
        const out: ProbeJob[] = [];
        for (const job of due) {
          const leaseToken = crypto.randomUUID();
          // The first claim ends the wait for a slot and starts the time the check itself has; claiming again never extends it.
          const timeoutMs = Number((job.payload as { timeoutMs?: unknown } | null)?.timeoutMs) || 10_000;
          const expiresAt = runGraceMs !== undefined && job.state === "pending" ? new Date(now.getTime() + timeoutMs + runGraceMs) : job.expiresAt;
          const [updated] = await tx.update(schema.probeJob).set({
            state: "leased", leaseToken, leaseUntil: new Date(now.getTime() + lease * 1000), attempts: job.attempts + 1, expiresAt,
          }).where(eq(schema.probeJob.id, job.id)).returning();
          if (updated) out.push(probeJobOf(updated));
        }
        return out;
      });
    },
    async completeProbeJob(input) {
      const now = input.now ?? new Date();
      return db.transaction(async (tx) => {
        // Share-lock the probe row so a concurrent revocation either finishes first (refused below) or waits for this result.
        const [probe] = await tx.select({ revokedAt: schema.enrolledProbe.revokedAt }).from(schema.enrolledProbe).where(eq(schema.enrolledProbe.id, input.probeId)).for("share");
        if (!probe) return "not_found";
        if (probe.revokedAt) return "revoked";
        const [job] = await tx.select().from(schema.probeJob)
          .where(and(eq(schema.probeJob.id, input.jobId), eq(schema.probeJob.probeId, input.probeId))).for("update");
        if (!job) return "not_found";
        if (job.state === "completed") return "duplicate";
        if (job.state === "expired" || job.state === "cancelled" || job.expiresAt <= now) {
          if (job.state === "pending" || job.state === "leased") {
            await tx.update(schema.probeJob).set({ state: "expired", payload: {}, leaseToken: null, leaseUntil: null }).where(eq(schema.probeJob.id, job.id));
          }
          return "expired";
        }
        if (job.state !== "leased" || !job.leaseToken || job.leaseToken !== input.leaseToken || !job.leaseUntil || job.leaseUntil <= now) return "stale";
        const updated = await tx.update(schema.probeJob).set({
          state: "completed", result: input.result as Record<string, unknown>, completedAt: now, payload: {}, leaseToken: null, leaseUntil: null,
        }).where(and(eq(schema.probeJob.id, input.jobId), eq(schema.probeJob.probeId, input.probeId), eq(schema.probeJob.state, "leased"), eq(schema.probeJob.leaseToken, input.leaseToken))).returning({ id: schema.probeJob.id });
        return updated.length ? "accepted" : "stale";
      });
    },
    async probeJob(jobId) {
      const [row] = await db.select({
        id: schema.probeJob.id, probeId: schema.probeJob.probeId, state: schema.probeJob.state,
        result: schema.probeJob.result, expiresAt: schema.probeJob.expiresAt, leaseUntil: schema.probeJob.leaseUntil,
      }).from(schema.probeJob).where(eq(schema.probeJob.id, jobId));
      return row ? { ...row, result: (row.result ?? null) as ProbeJobOutcome | null } : null;
    },
    async expireProbeJob(jobId, now = new Date()) {
      await db.update(schema.probeJob).set({ state: "expired", payload: {}, leaseToken: null, leaseUntil: null })
        .where(and(eq(schema.probeJob.id, jobId), inArray(schema.probeJob.state, ["pending", "leased"]), lte(schema.probeJob.expiresAt, now)));
    },

    async purgeExpired() {
      // Keep one predecessor per monitor as the boundary anchor, including resume/unknown fences.
      // Retaining only old pauses would resurrect a pause after its resume was purged.
      await db.execute(sql`delete from monitor_observation old
        where old.observed_at < now() - interval '35 days'
          and exists (select 1 from monitor_observation newer where newer.monitor_id = old.monitor_id
            and newer.observed_at < now() - interval '35 days'
            and (newer.observed_at, newer.id) > (old.observed_at, old.id))`);
      await db.delete(schema.rdapCache).where(lte(schema.rdapCache.expiresAt, new Date(Date.now() - 7 * 864e5)));
      // raw results are kept per workspace for its configured number of days; hourly rollups far longer
      await purgeCheckResults(db);
      await db.delete(schema.checkRollup).where(lte(schema.checkRollup.bucket, new Date(Date.now() - ROLLUP_RETENTION_DAYS * 864e5)));
      // counters only matter within their window (the longest is an hour)
      await db.execute(sql`delete from rate_limit where window_start < now() - interval '1 day'`);
      // idempotency claims are replayable for a day (see claimIdempotencyKey); older ones have served their purpose
      await db.delete(schema.idempotencyKey).where(lt(schema.idempotencyKey.createdAt, new Date(Date.now() - 864e5)));
      await db.execute(sql`delete from alert_delivery d
        where d.created_at < now() - make_interval(days => coalesce((select s.alert_log_retention_days from workspace_setting s where s.organization_id = d.organization_id), ${DEFAULT_ALERT_LOG_DAYS}))
          and not exists (select 1 from mcp_alert_outbox q where q.delivery_id = d.id and q.status in ('pending', 'leased'))`);
      // a phone that has not opened the app (which re-registers on launch) for half a year is gone or has a stale token
      await db.delete(schema.pushDevice).where(lte(schema.pushDevice.lastSeenAt, new Date(Date.now() - PUSH_DEVICE_STALE_DAYS * 864e5)));
      // finished outbound probe jobs are only needed briefly for health/diagnostics; their payloads are already cleared
      await db.delete(schema.probeJob).where(lt(schema.probeJob.expiresAt, new Date(Date.now() - 864e5)));
      await db.delete(schema.fieldChangeEvent).where(lte(schema.fieldChangeEvent.changedAt, new Date(Date.now() - FIELD_CHANGE_HISTORY_RETENTION_DAYS * 864e5)));
      await purgeServerMetrics(db);
    },
    async claimPeriodicWork(key, o) {
      // rate_limit doubles as a tiny lease table here: count 1 means leased, with window_start holding the lease
      // deadline; count 0 means idle, with window_start holding the last successful finish. The conflict UPDATE's
      // WHERE is what makes concurrent workers disagree without overwriting one another.
      const rows = await db.execute(sql`
        insert into rate_limit (key, window_start, count)
        values (${key}, now() + make_interval(secs => ${o.leaseSec}), 1)
        on conflict (key) do update set
          window_start = now() + make_interval(secs => ${o.leaseSec}),
          count = 1
        where (rate_limit.count = 0 and rate_limit.window_start <= now() - make_interval(secs => ${o.windowSec}))
           or (rate_limit.count = 1 and rate_limit.window_start <= now())
        returning key`);
      return rows.length > 0;
    },
    async finishPeriodicWork(key, ok) {
      await db.execute(sql`update rate_limit set count = 0, window_start = case when ${ok} then now() else 'epoch'::timestamptz end where key = ${key}`);
    },
    async withinLimit(key, limit, windowSec) {
      const t = schema.rateLimit;
      const expired = sql`${t.windowStart} < now() - make_interval(secs => ${windowSec})`;
      const [row] = await db
        .insert(t)
        .values({ key, count: 1 })
        .onConflictDoUpdate({
          target: t.key,
          set: {
            count: sql`case when ${expired} then 1 else ${t.count} + 1 end`,
            windowStart: sql`case when ${expired} then now() else ${t.windowStart} end`,
          },
        })
        .returning({ count: t.count });
      // opportunistic cleanup keeps the table small without a separate job
      if (Math.random() < 0.01) await db.delete(t).where(sql`${t.windowStart} < now() - interval '1 day'`).catch(() => {});
      return row.count <= limit;
    },

    // ── incidents ──────────────────────────────────────────────────────────────
    async listIncidents(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      const inScope = and(eq(schema.incident.organizationId, orgId), inArray(schema.incident.projectId, ids));
      const query = (open: boolean, limit: number) =>
        db
          .select({ i: schema.incident, monitorName: schema.monitor.name })
          .from(schema.incident)
          .leftJoin(schema.monitor, eq(schema.monitor.id, schema.incident.monitorId))
          .where(open ? and(inScope, isNull(schema.incident.resolvedAt)) : inScope)
          .orderBy(desc(schema.incident.startedAt))
          .limit(limit);
      // the newest 100, plus every open one older than those, so a client never has to page to find what is still open
      const [recent, open] = await Promise.all([query(false, 100), query(true, 500)]);
      const seen = new Set(recent.map((x) => x.i.id));
      const r = recent.concat(open.filter((x) => !seen.has(x.i.id)));
      return r.map((x) => ({ ...x.i, monitorName: x.monitorName }));
    },
    async incidentVisible(orgId, id, scope) {
      const [row] = await db
        .select({ id: schema.incident.id })
        .from(schema.incident)
        .where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId), scope ? inArray(schema.incident.projectId, scope) : undefined));
      return !!row;
    },
    async incidentDetail(orgId, id, scope) {
      if (!(await repo.incidentVisible(orgId, id, scope))) return null;
      const [inc] = await db.select().from(schema.incident).where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId)));
      if (!inc) return null;
      const monitor = inc.monitorId
        ? await db.select({ id: schema.monitor.id, name: schema.monitor.name, status: schema.monitor.status, target: schema.monitor.target, type: schema.monitor.type })
            .from(schema.monitor).where(and(eq(schema.monitor.id, inc.monitorId), eq(schema.monitor.organizationId, orgId))).then((r) => r[0] ?? null)
        : null;
      const [updates, assignee, checks] = await Promise.all([
        db.select().from(schema.incidentUpdate).where(eq(schema.incidentUpdate.incidentId, inc.id)).orderBy(asc(schema.incidentUpdate.createdAt)),
        inc.assigneeId
          ? db.select({ name: schema.user.name, email: schema.user.email }).from(schema.user).where(eq(schema.user.id, inc.assigneeId)).then((r) => r[0] ?? null)
          : null,
        inc.monitorId && monitor
          ? db.select({ id: schema.checkResult.id, ok: schema.checkResult.ok, statusCode: schema.checkResult.statusCode, latencyMs: schema.checkResult.latencyMs, error: schema.checkResult.error, checkedAt: schema.checkResult.checkedAt, falseAlarm: sql<boolean>`${schema.checkResult.falseAlarmIncidentId} is not null` })
              .from(schema.checkResult)
              // the checks a person corrected stay listed, flagged, so the false alarm can be reviewed
              .where(and(eq(schema.checkResult.monitorId, inc.monitorId), or(eq(schema.checkResult.ok, false), eq(schema.checkResult.falseAlarmIncidentId, inc.id)), gte(schema.checkResult.checkedAt, inc.startedAt), inc.resolvedAt ? lte(schema.checkResult.checkedAt, inc.resolvedAt) : undefined))
              .orderBy(desc(schema.checkResult.checkedAt)).limit(8)
          : [],
      ]);
      return { incident: inc, updates, monitor, assignee, checks };
    },
    async fieldChangeHistory(orgId, projectId, monitorIds, from, to, anchor, limit) {
      if (!monitorIds.length) return { items: [], truncated: false };
      const rows = await db.select().from(schema.fieldChangeEvent).where(and(
        eq(schema.fieldChangeEvent.organizationId, orgId),
        eq(schema.fieldChangeEvent.projectId, projectId),
        inArray(schema.fieldChangeEvent.monitorId, monitorIds),
        gte(schema.fieldChangeEvent.changedAt, from),
        lte(schema.fieldChangeEvent.changedAt, to),
      )).orderBy(distanceFrom(schema.fieldChangeEvent.changedAt, anchor), asc(schema.fieldChangeEvent.id)).limit(limit + 1);
      return { items: oldestFirst((rows as FieldChangeEvent[]).slice(0, limit), (r) => r.changedAt), truncated: rows.length > limit };
    },
    async recordFieldChange(orgId, projectId, monitorId, changedAt, generation, changes) {
      if (!changes.length) return;
      await db.insert(schema.fieldChangeEvent).values({
        organizationId: orgId, projectId, monitorId, changedAt, generation,
        changes: changes.slice(0, 10).map((c) => ({
          path: c.path.slice(0, 256),
          previous: { found: c.previous.found, ...(c.previous.text !== undefined ? { text: c.previous.text.slice(0, 300) } : {}) },
          current: { found: c.current.found, ...(c.current.text !== undefined ? { text: c.current.text.slice(0, 300) } : {}) },
        })),
      }).onConflictDoNothing({ target: [schema.fieldChangeEvent.monitorId, schema.fieldChangeEvent.generation] });
      await db.execute(sql`delete from field_change_event where monitor_id = ${monitorId}
        and changed_at < now() - make_interval(days => ${FIELD_CHANGE_HISTORY_RETENTION_DAYS})`);
      // A high-volume monitor can lose evidence well before the time-based cutoff. Advance the
      // start of complete history past the last evicted event, including ties at that timestamp.
      await db.execute(sql`with trimmed as (
        delete from field_change_event where id in (
          select id from field_change_event where monitor_id = ${monitorId}
          order by changed_at desc, id desc offset ${FIELD_CHANGE_HISTORY_MAX_PER_MONITOR}
        ) returning changed_at
      )
      update monitor set change_history_since = greatest(change_history_since,
        (select max(changed_at) from trimmed) + interval '1 millisecond')
      where id = ${monitorId} and change_history_since is not null and exists (select 1 from trimmed)`);
    },
    async windowChecks(orgId, projectId, monitorIds, from, to, anchor, limit) {
      if (!monitorIds.length) return { items: [], truncated: false };
      const rows = await db.select({
        id: schema.checkResult.id, monitorId: schema.checkResult.monitorId, region: schema.checkResult.region,
        ok: schema.checkResult.ok, statusCode: schema.checkResult.statusCode, latencyMs: schema.checkResult.latencyMs,
        error: schema.checkResult.error, checkedAt: schema.checkResult.checkedAt,
      }).from(schema.checkResult)
        .innerJoin(schema.monitor, eq(schema.monitor.id, schema.checkResult.monitorId))
        .where(and(
          eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId),
          inArray(schema.checkResult.monitorId, monitorIds),
          gte(schema.checkResult.checkedAt, from), lte(schema.checkResult.checkedAt, to),
        )).orderBy(distanceFrom(schema.checkResult.checkedAt, anchor), asc(schema.checkResult.id)).limit(limit + 1);
      return { items: oldestFirst((rows as import("@openuptime/repo").CheckResult[]).slice(0, limit), (r) => r.checkedAt), truncated: rows.length > limit };
    },
    async mcpContractRows(orgId, projectId, monitorIds, from, to, anchor, limit) {
      if (!monitorIds.length) return { items: [], observed: false, truncated: false };
      const scope = and(
        eq(schema.monitor.organizationId, orgId), eq(schema.monitor.projectId, projectId),
        inArray(schema.checkResult.monitorId, monitorIds),
        gte(schema.checkResult.checkedAt, from), lte(schema.checkResult.checkedAt, to),
        isNotNull(schema.checkResult.mcp),
      );
      const [seen] = await db.select({ id: schema.checkResult.id }).from(schema.checkResult)
        .innerJoin(schema.monitor, eq(schema.monitor.id, schema.checkResult.monitorId))
        .where(scope).limit(1);
      const rows = await db.select().from(schema.checkResult)
        .innerJoin(schema.monitor, eq(schema.monitor.id, schema.checkResult.monitorId))
        .where(and(scope, sql`(jsonb_array_length(coalesce(${schema.checkResult.mcp}->'changes', '[]'::jsonb)) > 0
          or jsonb_array_length(coalesce(${schema.checkResult.mcp}->'drift', '[]'::jsonb)) > 0)`))
        .orderBy(distanceFrom(schema.checkResult.checkedAt, anchor), asc(schema.checkResult.id)).limit(limit + 1);
      return {
        items: oldestFirst(rows.slice(0, limit).map((r) => r.check_result) as import("@openuptime/repo").CheckResult[], (r) => r.checkedAt),
        observed: !!seen, truncated: rows.length > limit,
      };
    },
    async incidentsOverlapping(orgId, projectId, from, to, excludeId, limit) {
      const rows = await db.select().from(schema.incident).where(and(
        eq(schema.incident.organizationId, orgId), eq(schema.incident.projectId, projectId),
        ne(schema.incident.id, excludeId),
        lte(schema.incident.startedAt, to),
        or(isNull(schema.incident.resolvedAt), gte(schema.incident.resolvedAt, from)),
      )).orderBy(asc(schema.incident.startedAt), asc(schema.incident.id)).limit(limit + 1);
      return { items: rows, truncated: rows.length > limit };
    },
    async serverMetricReadings(orgId, projectId, serverIds, from, to, anchor, limit) {
      if (!serverIds.length) return { items: [], truncated: false };
      const rows = await db.select({
        serverId: schema.serverMetric.serverId, t: schema.serverMetric.ts,
        cpu: schema.serverMetric.cpu, memUsed: schema.serverMetric.memUsed, memCached: schema.serverMetric.memCached,
        swapUsed: schema.serverMetric.swapUsed, diskUsed: schema.serverMetric.diskUsed, diskTotal: schema.serverMetric.diskTotal,
        diskReadBps: schema.serverMetric.diskReadBps, diskWriteBps: schema.serverMetric.diskWriteBps,
        netRxBps: schema.serverMetric.netRxBps, netTxBps: schema.serverMetric.netTxBps,
        load1: schema.serverMetric.load1, load5: schema.serverMetric.load5, load15: schema.serverMetric.load15,
      }).from(schema.serverMetric)
        .innerJoin(schema.server, eq(schema.server.id, schema.serverMetric.serverId))
        .where(and(
          eq(schema.server.organizationId, orgId), eq(schema.server.projectId, projectId),
          inArray(schema.serverMetric.serverId, serverIds),
          gte(schema.serverMetric.ts, from), lte(schema.serverMetric.ts, to),
        )).orderBy(distanceFrom(schema.serverMetric.ts, anchor), asc(schema.serverMetric.id)).limit(limit + 1);
      const items: ServerMetricReading[] = rows.slice(0, limit).map((r) => ({
        serverId: r.serverId, t: r.t, cpu: Number(r.cpu), memUsed: Number(r.memUsed), memCached: Number(r.memCached),
        swapUsed: Number(r.swapUsed), diskUsed: Number(r.diskUsed), diskTotal: Number(r.diskTotal),
        diskReadBps: Number(r.diskReadBps), diskWriteBps: Number(r.diskWriteBps),
        netRxBps: Number(r.netRxBps), netTxBps: Number(r.netTxBps),
        load1: Number(r.load1), load5: Number(r.load5), load15: Number(r.load15),
      }));
      return { items: oldestFirst(items, (r) => r.t), truncated: rows.length > limit };
    },
    async createIncident(inc, firstUpdate) {
      // the incident and its first update land together or not at all
      return db.transaction(async (tx) => {
        const { projectId, number } = await allocateNumber(tx, inc);
        const [row] = await tx
          .insert(schema.incident)
          .values({ organizationId: inc.organizationId, monitorId: inc.monitorId ?? null, projectId, number, title: inc.title, severity: inc.severity, auto: inc.auto, assigneeId: inc.assigneeId, evaluationNote: inc.evaluationNote })
          .returning();
        if (firstUpdate) await tx.insert(schema.incidentUpdate).values({ incidentId: row.id, status: firstUpdate.status, body: firstUpdate.body, authorId: firstUpdate.authorId, byPerson: !!firstUpdate.authorId, visibility: firstUpdate.visibility });
        return row;
      });
    },
    async openAutoIncident(inc, firstUpdate) {
      const lost = new Error("incident already open");
      try {
        return await db.transaction(async (tx) => {
          const { projectId, number } = await allocateNumber(tx, inc);
          const [row] = await tx
            .insert(schema.incident)
            .values({ organizationId: inc.organizationId, monitorId: inc.monitorId ?? null, projectId, number, title: inc.title, severity: inc.severity, auto: true, assigneeId: inc.assigneeId, evaluationNote: inc.evaluationNote, diagnostics: inc.diagnostics ?? null })
            .onConflictDoNothing()
            .returning();
          // losing the race to another open incident rolls the transaction back, so the number is not burned
          if (!row) throw lost;
          await tx.insert(schema.incidentUpdate).values({ incidentId: row.id, status: firstUpdate.status, body: firstUpdate.body, authorId: firstUpdate.authorId, byPerson: !!firstUpdate.authorId, visibility: firstUpdate.visibility });
          return row;
        });
      } catch (e) {
        // The monitor may be deleted while its last check is still finishing; there is then nothing left to incident.
        if (e === lost || e instanceof IncidentMonitorMissingError) return null;
        throw e;
      }
    },
    async postIncidentUpdate(orgId, id, u) {
      return db.transaction(async (tx) => {
        const [incident] = await tx
          .update(schema.incident)
          .set({ status: u.status, resolvedAt: u.status === "resolved" ? new Date() : null, ...(u.status === "resolved" ? { nextReminderAt: null, nextEscalationAt: null } : { postmortemPublishedAt: sql`case when ${schema.incident.resolvedAt} is not null then null else ${schema.incident.postmortemPublishedAt} end` }) })
          .where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId)))
          .returning();
        if (!incident) return null;
        const [update] = await tx.insert(schema.incidentUpdate).values({ incidentId: id, status: u.status, body: u.body, authorId: u.authorId, byPerson: !!u.authorId, visibility: u.visibility }).returning();
        return { incident, update };
      });
    },
    async updateIncidentWriteUp(orgId, id, w) {
      const set: Partial<typeof schema.incident.$inferInsert> = {};
      if (w.rootCause !== undefined) set.rootCause = w.rootCause;
      if (w.postmortem !== undefined) set.postmortem = w.postmortem;
      if (w.publish !== undefined) set.postmortemPublishedAt = w.publish ? new Date() : null;
      const where = and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId));
      if (!Object.keys(set).length) return db.select().from(schema.incident).where(where).then((r) => r[0] ?? null);
      const [row] = await db.update(schema.incident).set(set).where(where).returning();
      return row ?? null;
    },
    async acknowledgeIncident(orgId, id, userId) {
      const [inc] = await db
        .update(schema.incident)
        .set({ acknowledgedAt: new Date(), assigneeId: userId, nextReminderAt: null, nextEscalationAt: null })
        .where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId)))
        .returning();
      // the alerts that went out before the acknowledgement are marked as seen
      if (inc) await db.update(schema.alertDelivery).set({ acknowledgedAt: inc.acknowledgedAt }).where(and(eq(schema.alertDelivery.incidentId, id), isNull(schema.alertDelivery.acknowledgedAt), inArray(schema.alertDelivery.kind, ["incident.opened", "incident.reminder", "incident.escalated"])));
      return inc ?? null;
    },
    async markIncidentFalseAlarm(orgId, id, userId, reason): Promise<FalseAlarmResult> {
      return db.transaction(async (tx) => {
        // the row lock keeps two people marking the same incident from correcting the history twice
        const [inc] = await tx.select().from(schema.incident).where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId))).for("update");
        if (!inc) return { ok: false, error: "not_found" };
        if (inc.falseAlarmAt) return { ok: false, error: "already" };
        if (!inc.resolvedAt) return { ok: false, error: "open" };
        if (!inc.monitorId) return { ok: false, error: "no_monitor" };
        const [mon] = await tx.select({ min: schema.monitor.minRegionsFailing }).from(schema.monitor).where(eq(schema.monitor.id, inc.monitorId));
        const start = inc.startedAt.toISOString();
        const end = inc.resolvedAt.toISOString();
        // A run is every result stored with one timestamp (one per region). It failed the way the monitor judged it:
        // a strict majority of the answering regions, or the configured number. The correction reaches back to the last
        // healthy run before the incident, because an incident only opens after several failures in a row.
        const res = await rows<{ runs: number }>(tx.execute(sql`
          with runs as (
            select checked_at, count(*) as n, count(*) filter (where not ok) as failed
            from check_result
            where monitor_id = ${inc.monitorId} and checked_at >= ${start}::timestamptz - interval '7 days' and checked_at <= ${end}::timestamptz
            group by checked_at
          ), judged as (
            select checked_at, failed >= (case when ${mon?.min ?? 0} > 0 then least(${mon?.min ?? 0}, n) else n / 2 + 1 end) as bad from runs
          ), bad_runs as (
            select checked_at from judged
            where bad and checked_at > coalesce((select max(checked_at) from judged where not bad and checked_at < ${start}::timestamptz), '-infinity'::timestamptz)
          ), flip as (
            update check_result set ok = true, false_alarm_incident_id = ${id}
            where monitor_id = ${inc.monitorId} and not ok and checked_at in (select checked_at from bad_runs)
            returning 1
          ), per_hour as (
            select date_trunc('hour', checked_at) as bucket, count(*)::int as n from bad_runs group by 1
          ), roll as (
            update check_rollup r set ok = least(r.total, r.ok + p.n)
            from per_hour p where r.monitor_id = ${inc.monitorId} and r.bucket = p.bucket
            returning 1
          )
          select (select count(*) from bad_runs)::int as runs`));
        const [incident] = await tx.update(schema.incident)
          .set({ falseAlarmAt: new Date(), falseAlarmReason: reason, falseAlarmById: userId })
          .where(eq(schema.incident.id, id)).returning();
        return { ok: true, incident, checks: Number(res[0]?.runs ?? 0) };
      });
    },
    async clearIncidentFalseAlarm(orgId, id): Promise<FalseAlarmResult> {
      return db.transaction(async (tx) => {
        const [inc] = await tx.select().from(schema.incident).where(and(eq(schema.incident.id, id), eq(schema.incident.organizationId, orgId))).for("update");
        if (!inc) return { ok: false, error: "not_found" };
        if (!inc.falseAlarmAt) return { ok: false, error: "not_marked" };
        const res = inc.monitorId
          ? await rows<{ runs: number }>(tx.execute(sql`
              with fixed as (
                select checked_at from check_result where monitor_id = ${inc.monitorId} and false_alarm_incident_id = ${id}
              ), per_hour as (
                select date_trunc('hour', checked_at) as bucket, count(distinct checked_at)::int as n from fixed group by 1
              ), roll as (
                update check_rollup r set ok = greatest(0, r.ok - p.n)
                from per_hour p where r.monitor_id = ${inc.monitorId} and r.bucket = p.bucket
                returning 1
              ), flip as (
                update check_result set ok = false, false_alarm_incident_id = null
                where monitor_id = ${inc.monitorId} and false_alarm_incident_id = ${id}
                returning 1
              )
              select (select count(distinct checked_at) from fixed)::int as runs`))
          : [];
        const [incident] = await tx.update(schema.incident)
          .set({ falseAlarmAt: null, falseAlarmReason: null, falseAlarmById: null })
          .where(eq(schema.incident.id, id)).returning();
        return { ok: true, incident, checks: Number(res[0]?.runs ?? 0) };
      });
    },
    async hasOpenIncident(monitorId, slow) {
      // a latency incident is automatic and minor; every other open incident counts as an outage for deduplication
      const isSlow = sql`(${schema.incident.auto} and ${schema.incident.severity} = 'minor')`;
      const [r] = await db
        .select({ id: schema.incident.id })
        .from(schema.incident)
        .where(and(eq(schema.incident.monitorId, monitorId), isNull(schema.incident.resolvedAt), slow ? isSlow : sql`not ${isSlow}`))
        .limit(1);
      return !!r;
    },
    async hadIncidentSince(monitorId, since) {
      const [r] = await db
        .select({ id: schema.incident.id })
        .from(schema.incident)
        .where(and(eq(schema.incident.monitorId, monitorId), gte(schema.incident.startedAt, since), isNull(schema.incident.falseAlarmAt), sql`not (${schema.incident.auto} and ${schema.incident.severity} = 'minor')`, sql`not ${resolvedByPerson(schema.incident.id)}`))
        .limit(1);
      return !!r;
    },
    async reopenIncident(monitorId, since, body, evaluationNote, diagnostics) {
      try {
        return await db.transaction(async (tx) => {
          // a person's resolution stands: only an incident the checks resolved themselves is reopened
          const byPerson = resolvedByPerson(schema.incident.id);
          const [last] = await tx
            .select({ id: schema.incident.id })
            .from(schema.incident)
            .where(and(eq(schema.incident.monitorId, monitorId), eq(schema.incident.auto, true), eq(schema.incident.severity, "major"), gte(schema.incident.resolvedAt, since), isNull(schema.incident.falseAlarmAt), sql`not ${byPerson}`))
            .orderBy(desc(schema.incident.resolvedAt))
            .limit(1);
          if (!last) return null;
          // the unique index on open automatic incidents makes a concurrent reopen (or open) lose here instead of duplicating;
          // the follow-up clocks start over, as for a new incident
          const [row] = await tx
            .update(schema.incident)
            .set({ status: "investigating", resolvedAt: null, evaluationNote, ...(diagnostics !== undefined ? { diagnostics } : {}), acknowledgedAt: null, postmortemPublishedAt: null, reminderCount: 0, escalationLevel: 0, nextReminderAt: null, nextEscalationAt: null })
            .where(and(eq(schema.incident.id, last.id), sql`${schema.incident.resolvedAt} is not null`))
            .returning();
          if (!row) return null;
          await tx.insert(schema.incidentUpdate).values({ incidentId: row.id, status: "investigating", body });
          return row;
        });
      } catch (e) {
        // a unique violation: another check opened (or reopened) an incident for this monitor first
        const code = (e as { code?: string; cause?: { code?: string } });
        if (code?.code === "23505" || code?.cause?.code === "23505") return null;
        throw e;
      }
    },
    async outageHandledByPerson(monitorId) {
      // The current failing streak started after the last passing run and after the monitor's last status change (a region that
      // fails for good means no run ever passes, so the status change is what keeps an old resolve from counting forever).
      const res = await db.execute(sql`
        select exists (
          select 1 from incident i
          where i.monitor_id = ${monitorId} and not (i.auto and i.severity = 'minor') and i.resolved_at is not null
            -- a run passed when none of its region rows failed (the rows of one run share a timestamp)
            and i.resolved_at > coalesce((select max(c.checked_at) from check_result c where c.monitor_id = ${monitorId} and c.ok
              and not exists (select 1 from check_result f where f.monitor_id = c.monitor_id and f.checked_at = c.checked_at and not f.ok)), 'epoch'::timestamptz)
            and i.resolved_at > coalesce((select m.status_changed_at from monitor m where m.id = ${monitorId}), 'epoch'::timestamptz)
            and coalesce((select u.by_person from incident_update u where u.incident_id = i.id and u.status = 'resolved' order by u.created_at desc limit 1), false)
        ) as handled`);
      return !!(res as unknown as { handled: boolean }[])[0]?.handled;
    },
    openIncidents(monitorId, slow) {
      const isSlow = sql`(${schema.incident.auto} and ${schema.incident.severity} = 'minor')`;
      return db
        .select()
        .from(schema.incident)
        .where(and(eq(schema.incident.monitorId, monitorId), isNull(schema.incident.resolvedAt), slow ? isSlow : sql`not ${isSlow}`));
    },
    async resolveIncident(id, body) {
      // only the caller that flips it from open to resolved gets true (and so sends the recovery alert)
      return db.transaction(async (tx) => {
        const [done] = await tx
          .update(schema.incident)
          .set({ status: "resolved", resolvedAt: new Date(), nextReminderAt: null, nextEscalationAt: null })
          .where(and(eq(schema.incident.id, id), isNull(schema.incident.resolvedAt)))
          .returning({ id: schema.incident.id });
        if (!done) return false;
        await tx.insert(schema.incidentUpdate).values({ incidentId: id, status: "resolved", body });
        return true;
      });
    },

    // ── alerting ───────────────────────────────────────────────────────────────
    listChannels: (orgId, projectId) =>
      // the project's own channels plus the workspace-wide ones (no project); several projects in the "All projects" view
      db.select().from(schema.alertChannel).where(and(eq(schema.alertChannel.organizationId, orgId), or(Array.isArray(projectId) ? inArray(schema.alertChannel.projectId, projectId) : eq(schema.alertChannel.projectId, projectId), isNull(schema.alertChannel.projectId)))),
    async getChannel(orgId, id, scope) {
      const [ch] = await db
        .select()
        .from(schema.alertChannel)
        // a key limited to some projects still reaches the workspace-wide channels (to test them), but not to change them
        .where(and(eq(schema.alertChannel.id, id), eq(schema.alertChannel.organizationId, orgId), scope ? or(inArray(schema.alertChannel.projectId, scope), isNull(schema.alertChannel.projectId)) : undefined));
      return ch ?? null;
    },
    async createChannel(orgId, projectId, c) {
      const [row] = await db.insert(schema.alertChannel).values({ ...c, organizationId: orgId, projectId }).returning();
      return row;
    },
    async updateChannel(orgId, id, scope, patch) {
      const [row] = await db
        .update(schema.alertChannel)
        .set(patch)
        .where(and(eq(schema.alertChannel.id, id), eq(schema.alertChannel.organizationId, orgId), inScope(scope, schema.alertChannel.projectId)))
        .returning();
      return row ?? null;
    },
    async deleteChannel(orgId, id, scope) {
      const rows = await db
        .delete(schema.alertChannel)
        .where(and(eq(schema.alertChannel.id, id), eq(schema.alertChannel.organizationId, orgId), inScope(scope, schema.alertChannel.projectId)))
        .returning({ id: schema.alertChannel.id });
      return rows.length > 0;
    },
    async autoEnabledChannelIds(orgId, projectId) {
      const rows = await db
        .select({ id: schema.alertChannel.id })
        .from(schema.alertChannel)
        .where(and(eq(schema.alertChannel.organizationId, orgId), or(eq(schema.alertChannel.projectId, projectId), isNull(schema.alertChannel.projectId)), eq(schema.alertChannel.autoEnable, true), eq(schema.alertChannel.enabled, true)));
      return rows.map((r) => r.id);
    },
    monitorsUsingChannel: (orgId, channelId, scope) =>
      db
        .select({ id: schema.monitor.id, name: schema.monitor.name })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), sql`${schema.monitor.channelIds} @> ARRAY[${channelId}]::uuid[]`, inScope(scope, schema.monitor.projectId))),
    serversUsingChannel: (orgId, channelId, scope) =>
      db
        .selectDistinct({ id: schema.server.id, name: schema.server.name })
        .from(schema.server)
        .innerJoin(schema.serverAlertRule, eq(schema.serverAlertRule.serverId, schema.server.id))
        .where(and(eq(schema.server.organizationId, orgId), sql`${schema.serverAlertRule.channelIds} @> ARRAY[${channelId}]::uuid[]`, inScope(scope, schema.server.projectId))),
    async upsertPushDevice(userId, d) {
      const now = new Date();
      const [row] = await db
        .insert(schema.pushDevice)
        .values({ userId, token: d.token, platform: d.platform, environment: d.environment, locale: d.locale ?? null, name: d.name ?? null, critical: d.critical ?? false, p256dh: d.p256dh ?? null, auth: d.auth ?? null, lastSeenAt: now })
        .onConflictDoUpdate({
          target: schema.pushDevice.token,
          set: { userId, platform: d.platform, environment: d.environment, locale: d.locale ?? null, name: d.name ?? null, ...(d.critical === undefined ? {} : { critical: d.critical }), p256dh: d.p256dh ?? null, auth: d.auth ?? null, lastSeenAt: now },
        })
        .returning();
      return row as PushDevice;
    },
    async listPushDevices(userId) {
      return (await db.select().from(schema.pushDevice).where(eq(schema.pushDevice.userId, userId)).orderBy(asc(schema.pushDevice.createdAt))) as PushDevice[];
    },
    async deletePushDevice(userId, token) {
      const gone = await db.delete(schema.pushDevice).where(and(eq(schema.pushDevice.userId, userId), eq(schema.pushDevice.token, token))).returning({ id: schema.pushDevice.id });
      return gone.length > 0;
    },
    async pushDevicesForOrganization(orgId) {
      const rows = await db
        .select({ d: schema.pushDevice })
        .from(schema.pushDevice)
        .innerJoin(schema.member, eq(schema.member.userId, schema.pushDevice.userId))
        .where(eq(schema.member.organizationId, orgId));
      return rows.map((r) => r.d) as PushDevice[];
    },
    async deletePushDeviceByToken(token) {
      await db.delete(schema.pushDevice).where(eq(schema.pushDevice.token, token));
    },
    async addDefaultEmailChannels(o = {}) {
      const r = await rows<{ id: string }>(db.execute(sql`
        insert into alert_channel (organization_id, project_id, type, name, config, enabled, auto_enable)
        select m.organization_id, null, 'email', 'Email', jsonb_build_object('to', u.email), true, true
        from member m join "user" u on u.id = m.user_id
        where m.role = 'owner' and u.email_verified
          ${o.ownerId ? sql`and m.user_id = ${o.ownerId}` : sql``}
          ${o.orgId ? sql`and m.organization_id = ${o.orgId}` : sql``}
          and not exists (select 1 from alert_channel c where c.organization_id = m.organization_id)
        returning id`));
      return r.length;
    },
    async managedOrgsWithoutPushChannel(userId, type = "push") {
      const rows = await db
        .select({ id: schema.member.organizationId })
        .from(schema.member)
        .where(
          and(
            eq(schema.member.userId, userId),
            inArray(schema.member.role, ["owner", "admin"]),
            sql`not exists (select 1 from ${schema.alertChannel} where ${schema.alertChannel.organizationId} = ${schema.member.organizationId} and ${schema.alertChannel.type} = ${type})`,
          ),
        );
      return rows.map((r) => r.id);
    },
    channelsToAlert: (orgId, o) =>
      db
        .select()
        .from(schema.alertChannel)
        .where(
          and(
            eq(schema.alertChannel.organizationId, orgId),
            o.withDisabled ? undefined : eq(schema.alertChannel.enabled, true),
            o.channelIds.length ? inArray(schema.alertChannel.id, o.channelIds) : undefined,
            // only the monitor's own project (plus workspace-wide channels) is alerted, whether or not channels were named
            o.projectId ? or(eq(schema.alertChannel.projectId, o.projectId), isNull(schema.alertChannel.projectId)) : undefined,
          ),
        ),
    channelsByIds: (orgId, ids) =>
      ids.length ? db.select().from(schema.alertChannel).where(and(eq(schema.alertChannel.organizationId, orgId), inArray(schema.alertChannel.id, ids))) : Promise.resolve([]),
    async logDeliveries(list) {
      if (!list.length) return;
      // best effort: a failure to write the log must never break alerting
      const values = list.map((r) => ({ ...r, status: r.status ?? (r.ok ? ("sent" as const) : ("failed" as const)), nextAttemptAt: null }));
      await db.insert(schema.alertDelivery).values(values).catch((e) => log.error("alert log write failed", e));
    },
    async queueDeliveries(list) {
      if (!list.length) return [];
      try {
        return (await db.insert(schema.alertDelivery).values(list.map((r) => ({ ...r, ok: false, status: "pending" as const, attempts: 0 }))).returning()) as AlertDelivery[];
      } catch (e) {
        log.error("alert log write failed", { err: e });
        return [];
      }
    },
    async claimDelivery(id) {
      const t = schema.alertDelivery;
      // a row that waits for a retry is claimable only once its time has come
      const [row] = await db
        .update(t)
        .set({ status: "sending", claimedAt: sql`now()` })
        .where(and(eq(t.id, id), eq(t.status, "pending"), or(isNull(t.nextAttemptAt), lte(t.nextAttemptAt, sql`now()`))))
        .returning();
      return (row as AlertDelivery) ?? null;
    },
    async markDeliveryEmailQuotaAttempt(id, attempts) {
      const t = schema.alertDelivery;
      const rows = await db.update(t).set({ emailQuotaAttempted: true })
        .where(and(eq(t.id, id), eq(t.status, "sending"), eq(t.attempts, attempts)))
        .returning({ id: t.id });
      return rows.length > 0;
    },
    async finishDelivery(id, r) {
      const t = schema.alertDelivery;
      const again = r.status === "failed" && r.retryInSec != null;
      await db
        .update(t)
        .set({
          status: again ? "pending" : r.status,
          ok: r.status === "sent",
          error: r.error,
          statusMessage: r.message,
          // a skip is not an attempt, and neither is a routing decision that could not be made
          attempts: r.status === "skipped" || r.keepAttempts ? t.attempts : sql`${t.attempts} + 1`,
          nextAttemptAt: again ? sql`now() + make_interval(secs => ${r.retryInSec})` : null,
        })
        .where(and(eq(t.id, id), eq(t.status, "sending")));
    },
    async claimRetries(limit) {
      const t = schema.alertDelivery;
      // rows from before delivery states existed count as pending when they failed and wait for a retry
      const due = sql`(${t.status} = 'pending' or (${t.status} is null and ${t.ok} = false)) and ${t.nextAttemptAt} <= now() and ${notMcpOutbox}`;
      const claimed = await db
        .update(t)
        .set({ status: "sending", claimedAt: sql`now()`, nextAttemptAt: null })
        .where(inArray(t.id, sql`(select id from alert_delivery where ${due} order by next_attempt_at limit ${limit} for update skip locked)`))
        .returning();
      const out: DeliveryRetry[] = [];
      const groupedKind = (kind: string) => kind === "incident.group" || kind === "incident.group.recovered";
      for (const delivery of claimed as AlertDelivery[]) {
        const [channel] = delivery.channelId ? await db.select().from(schema.alertChannel).where(eq(schema.alertChannel.id, delivery.channelId)) : [];
        if (groupedKind(delivery.kind)) {
          if (channel?.enabled) out.push({ delivery, incident: null, monitor: null, channel });
          else {
            const why = !channel ? "skipped: the channel was removed" : "skipped: channel disabled";
            await db.update(t).set({ status: "skipped", ok: false, statusMessage: why, error: why }).where(and(eq(t.id, delivery.id), eq(t.status, "sending")));
          }
          continue;
        }
        const [incident] = delivery.incidentId ? await db.select().from(schema.incident).where(eq(schema.incident.id, delivery.incidentId)) : [];
        const [monitor] = incident?.monitorId ? await db.select().from(schema.monitor).where(eq(schema.monitor.id, incident.monitorId)) : [];
        const external = incident && !incident.monitorId && incident.auto && incident.evaluationNote?.startsWith("inbound:") ? incident : null;
        if (external) {
          const [inbound] = await db.select().from(schema.inboundAlert).where(and(
            eq(schema.inboundAlert.organizationId, external.organizationId),
            eq(schema.inboundAlert.incidentId, external.id),
          )).limit(1);
          if (channel?.enabled) out.push({ delivery, incident: external, monitor: null, channel, inbound: inbound ?? null });
          else {
            const why = !channel ? "skipped: the channel was removed" : "skipped: channel disabled";
            await db.update(t).set({ status: "skipped", ok: false, statusMessage: why, error: why }).where(and(eq(t.id, delivery.id), eq(t.status, "sending")));
          }
          continue;
        }
        if (incident && monitor && channel?.enabled) out.push({ delivery, incident, monitor, channel });
        else {
          // nothing left to deliver: say why instead of leaving the row hanging
          const why = !incident || !monitor ? "skipped: the incident or monitor was removed" : !channel ? "skipped: the channel was removed" : "skipped: channel disabled";
          await db.update(t).set({ status: "skipped", ok: false, statusMessage: why, error: why }).where(and(eq(t.id, delivery.id), eq(t.status, "sending")));
        }
      }
      return out;
    },
    async pendingHousekeeping() {
      // Supersets of what the claim queries below select, each answered from an index, so an idle tick costs one round trip.
      const [row] = await db.execute<{ mcp_alerts: boolean; deliveries: boolean; follow_ups: boolean; alert_groups: boolean; inventories: boolean }>(sql`select
        exists (select 1 from mcp_alert_outbox where status in ('pending', 'leased')) as mcp_alerts,
        exists (select 1 from alert_delivery where status in ('pending', 'sending'))
          or exists (select 1 from alert_delivery where status is null and ok = false and next_attempt_at <= now()) as deliveries,
        exists (select 1 from incident where resolved_at is null and acknowledged_at is null
          and (next_reminder_at <= now() or next_escalation_at <= now())) as follow_ups,
        exists (select 1 from alert_group where status = 'active'
          and (next_update_at <= now() or next_repeat_at <= now() or ${groupOutOfStep}) and not ${groupHeldByMaintenance}) as alert_groups,
        exists (select 1 from monitor_inventory where refresh_enabled = true
          and (next_refresh_at is null or next_refresh_at <= now())) as inventories`);
      return { mcpAlerts: row.mcp_alerts, deliveries: row.deliveries, followUps: row.follow_ups, alertGroups: row.alert_groups, inventories: row.inventories };
    },
    async endStuckSessions(transactionSec) {
      try {
        // Only sessions of this role, database and application name; pg_terminate_backend runs on the filtered rows alone.
        const [row] = await db.execute<{ ended: number }>(sql`select count(*) filter (where pg_terminate_backend(s.pid))::int as ended
          from (select pid from pg_stat_activity
            where usename = current_user and datname = current_database() and application_name = current_setting('application_name')
              and pid <> pg_backend_pid() and xact_start < now() - make_interval(secs => ${transactionSec})) s`);
        return Number(row.ended);
      } catch (e) {
        const cause = (e as { cause?: { name?: string; code?: string } }).cause;
        // some hosted databases refuse pg_stat_activity
        if (cause?.code === "42501") return null;
        if (cause?.name === "PostgresError") throw e;
        // Behind a connection pooler that refusal can arrive as a dropped connection without a code. When the database
        // still answers, it was this query that was turned away; when it does not, the outage is the error to report.
        await db.execute(sql`select 1`).catch(() => { throw e; });
        return null;
      }
    },
    async overdueMonitors(overdueSec) {
      const [row] = await db.execute<{ overdue: number }>(sql`select count(*)::int as overdue from monitor
        where not paused and next_check_at < now() - make_interval(secs => ${overdueSec})`);
      return Number(row.overdue);
    },
    async sweepStuckDeliveries(o) {
      const t = schema.alertDelivery;
      // an interrupted attempt counts as an attempt: after the last one the row is failed for good
      const gaveUp = await db
        .update(t)
        .set({ status: "failed", ok: false, attempts: sql`${t.attempts} + 1`, error: "The worker stopped before the alert was confirmed", statusMessage: "failed: the worker stopped before the alert was confirmed" })
        .where(and(eq(t.status, "sending"), lt(t.claimedAt, sql`now() - make_interval(secs => ${o.stuckSec})`), sql`${t.attempts} + 1 >= ${o.maxAttempts}`))
        .returning({ id: t.id });
      const back = await db
        .update(t)
        .set({ status: "pending", attempts: sql`${t.attempts} + 1`, nextAttemptAt: sql`now()`, statusMessage: "retrying: the worker stopped before the alert was confirmed" })
        .where(and(eq(t.status, "sending"), lt(t.claimedAt, sql`now() - make_interval(secs => ${o.stuckSec})`)))
        .returning({ id: t.id });
      // rows queued but never claimed (the dispatcher died in between) become retries too
      const orphans = await db
        .update(t)
        .set({ nextAttemptAt: sql`now()` })
        .where(and(eq(t.status, "pending"), isNull(t.nextAttemptAt), lt(t.createdAt, sql`now() - make_interval(secs => ${o.stuckSec})`), notMcpOutbox))
        .returning({ id: t.id });
      return gaveUp.length + back.length + orphans.length;
    },
    async incidentDeliveries(orgId, incidentId, scope) {
      const t = schema.alertDelivery;
      const i = schema.incident;
      const visible = and(eq(i.id, incidentId), eq(i.organizationId, orgId), inScope(scope, i.projectId));
      const [own, grouped] = await Promise.all([
        db.select({ delivery: t }).from(t).innerJoin(i, and(eq(i.id, t.incidentId), visible))
          .where(and(eq(t.organizationId, orgId), eq(t.incidentId, incidentId))),
        // a grouped summary has no incident of its own: it lists the ones it covered, none older than the incident
        db.select({ delivery: t }).from(t).innerJoin(i, visible)
          .where(and(eq(t.organizationId, orgId), gte(t.createdAt, i.startedAt), inArray(t.kind, ["incident.group", "incident.group.recovered"]),
            sql`${t.groupedIncidents} @> ${JSON.stringify([{ id: incidentId }])}::jsonb`)),
      ]);
      return [...own, ...grouped].map((r) => r.delivery as AlertDelivery).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },
    async openIncidentIds(orgId, ids) {
      if (!ids.length) return [];
      const rows = await db.select({ id: schema.incident.id }).from(schema.incident)
        .where(and(eq(schema.incident.organizationId, orgId), inArray(schema.incident.id, ids), isNull(schema.incident.resolvedAt)));
      return rows.map((r) => r.id);
    },
    async rewriteGroupDelivery(id, v) {
      await db.update(schema.alertDelivery).set(v).where(and(eq(schema.alertDelivery.id, id), eq(schema.alertDelivery.status, "sending")));
    },

    async scheduleFollowUps(inc, projectId) {
      if (!projectId) return;
      const [row] = await db.select({ p: schema.project, ws: schema.workspaceSetting }).from(schema.project)
        .leftJoin(schema.workspaceSetting, eq(schema.workspaceSetting.organizationId, schema.project.organizationId))
        .where(eq(schema.project.id, projectId));
      if (!row) return;
      const p = alertingOf(row.p, row.ws);
      const first = p.escalation[0];
      const set: Partial<typeof schema.incident.$inferInsert> = {};
      if (p.reminderIntervalMin) set.nextReminderAt = new Date(Date.now() + p.reminderIntervalMin * 60_000);
      if (first) set.nextEscalationAt = new Date(inc.startedAt.getTime() + first.escalateAfterMin * 60_000);
      if (Object.keys(set).length) await db.update(schema.incident).set(set).where(and(eq(schema.incident.id, inc.id), isNull(schema.incident.resolvedAt), isNull(schema.incident.acknowledgedAt)));
    },
    async claimReminders(limit, skip) {
      const i = schema.incident;
      const out: ReminderDue[] = [];
      // Monitors under maintenance are left out in SQL, so a pile of them cannot fill the pages ahead of the incidents that
      // are due. `skip` covers whatever else the caller wants held back; those rows stay due, so a page of candidates can
      // consist of them alone: keep paging past them until `limit` is filled or nothing is left. The answer is remembered
      // per monitor within the call.
      const underMaintenance = sql`exists (
        select 1 from maintenance_window w
        where w.organization_id = ${schema.monitor.organizationId}
          and w.project_id = ${schema.monitor.projectId}
          and w.starts_at <= now() and w.ends_at >= now()
          and (cardinality(w.monitor_ids) = 0 or ${schema.monitor.id} = any(w.monitor_ids))
      )`;
      const skipped = new Map<string, boolean>();
      const seen: string[] = [];
      const pageSize = Math.max(limit, 20);
      try {
        for (let page = 0; page < 20 && out.length < limit; page++) {
          const candidates = await db
            .select({ incident: i, monitor: schema.monitor, project: schema.project, ws: schema.workspaceSetting })
            .from(i)
            .innerJoin(schema.monitor, eq(schema.monitor.id, i.monitorId))
            .innerJoin(schema.project, eq(schema.project.id, schema.monitor.projectId))
            .leftJoin(schema.workspaceSetting, eq(schema.workspaceSetting.organizationId, schema.project.organizationId))
            .where(and(lte(i.nextReminderAt, sql`now()`), isNull(i.acknowledgedAt), isNull(i.resolvedAt), sql`not ${underMaintenance}`, seen.length ? notInArray(i.id, seen) : undefined))
            .orderBy(asc(i.nextReminderAt))
            .limit(pageSize);
          for (const c of candidates) {
            if (out.length >= limit) break;
            seen.push(c.incident.id);
            if (skip) {
              if (!skipped.has(c.monitor.id)) {
                // a failing check of the skip rule must not hold the reminder back: when in doubt, send it
                skipped.set(c.monitor.id, await skip(c.monitor).catch((e) => (log.error("reminder skip check failed, not skipping", e), false)));
              }
              if (skipped.get(c.monitor.id)) continue;
            }
            const rules = alertingOf(c.project, c.ws);
            const interval = rules.reminderIntervalMin;
            const last = c.incident.reminderCount + 1 >= MAX_REMINDERS;
            // One conditional UPDATE decides who sends: it only matches the exact count and due time that were read, so a
            // second worker sees no row. The next repeat is counted from now, which folds any missed intervals into this one.
            const [won] = await db
              .update(i)
              .set(
                interval
                  ? { reminderCount: sql`${i.reminderCount} + 1`, nextReminderAt: last ? null : sql`now() + make_interval(mins => ${interval})` }
                  : { nextReminderAt: null },
              )
              .where(and(eq(i.id, c.incident.id), eq(i.reminderCount, c.incident.reminderCount), lte(i.nextReminderAt, sql`now()`), isNull(i.acknowledgedAt), isNull(i.resolvedAt)))
              .returning();
            // repeats switched off since the incident opened: the clock is simply cleared
            if (won && interval) out.push({ incident: won, monitor: c.monitor, project: rules, number: won.reminderCount });
          }
          if (candidates.length < pageSize) break;
        }
      } catch (e) {
        // rows already claimed have used up their repeat: hand them back to be sent rather than lose them with the error
        log.error("claiming reminders stopped early", { err: e });
      }
      return out as unknown as ReminderDue[];
    },
    async claimEscalations(limit) {
      const i = schema.incident;
      const candidates = await db
        .select({ incident: i, monitor: schema.monitor, project: schema.project, ws: schema.workspaceSetting })
        .from(i)
        .innerJoin(schema.monitor, eq(schema.monitor.id, i.monitorId))
        .innerJoin(schema.project, eq(schema.project.id, schema.monitor.projectId))
        .leftJoin(schema.workspaceSetting, eq(schema.workspaceSetting.organizationId, schema.project.organizationId))
        .where(and(lte(i.nextEscalationAt, sql`now()`), isNull(i.acknowledgedAt), isNull(i.resolvedAt)))
        .orderBy(asc(i.nextEscalationAt))
        .limit(limit);
      const out: EscalationDue[] = [];
      for (const c of candidates) {
        const steps = alertingOf(c.project, c.ws).escalation;
        const step = steps[c.incident.escalationLevel];
        const after = steps[c.incident.escalationLevel + 1];
        const [won] = await db
          .update(i)
          .set({ escalationLevel: sql`${i.escalationLevel} + 1`, nextEscalationAt: after ? new Date(c.incident.startedAt.getTime() + after.escalateAfterMin * 60_000) : null })
          .where(and(eq(i.id, c.incident.id), eq(i.escalationLevel, c.incident.escalationLevel), lte(i.nextEscalationAt, sql`now()`), isNull(i.acknowledgedAt), isNull(i.resolvedAt)))
          .returning();
        // the step list was shortened since: nothing to send, the clock is cleared above
        if (won && step) out.push({ incident: won, monitor: c.monitor, step, level: won.escalationLevel });
      }
      return out;
    },
    async recordAlertGroupEvent(input: AlertGroupEventInput): Promise<AlertGroupEventResult> {
      const delivery = schema.alertDelivery;
      let previousRecovery: string | undefined;
      const result = await db.transaction(async (tx): Promise<AlertGroupEventResult> => {
        // Serialize concurrent events for the same destination group without blocking other groups.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`alert-group:${input.organizationId}:${input.projectId}:${input.channelId}:${input.groupKey}`}))`);
        const g = schema.alertGroup;
        const m = schema.alertGroupMember;
        const now = new Date();
        let [group] = await tx.select().from(g).where(and(
          eq(g.organizationId, input.organizationId), eq(g.projectId, input.projectId),
          eq(g.channelId, input.channelId), eq(g.groupKey, input.groupKey),
        )).for("update");
        const channelRow = async () => {
          const [channel] = await tx.select().from(schema.alertChannel).where(and(
            eq(schema.alertChannel.id, input.channelId), eq(schema.alertChannel.organizationId, input.organizationId),
          ));
          return channel;
        };
        const queueFirst = async (memberId?: string): Promise<AlertDelivery | null> => {
          if (input.firstDeliveryId) return null;
          const channel = await channelRow();
          const [row] = await tx.insert(schema.alertDelivery).values({
            organizationId: input.organizationId, projectId: input.projectId, channelId: input.channelId,
            channelName: channel?.name ?? "Alert channel", channelType: channel?.type ?? "slack",
            kind: "incident.opened", incidentId: input.incidentId, monitorName: input.monitorName,
            ok: false, status: "pending", attempts: 0,
          }).returning();
          if (memberId) await tx.update(m).set({ firstDeliveryId: row.id, updatedAt: now }).where(eq(m.id, memberId));
          return row as AlertDelivery;
        };
        const startCycle = async (existing: typeof g.$inferSelect | undefined): Promise<AlertGroupEventResult> => {
          const cycle = existing ? existing.cycle + 1 : 1;
          if (!existing) {
            [group] = await tx.insert(g).values({
              organizationId: input.organizationId, projectId: input.projectId, channelId: input.channelId,
              groupKey: input.groupKey, label: input.label, status: "active", cycle,
              updateIntervalMin: input.updateIntervalMin, repeatIntervalMin: input.repeatIntervalMin,
              startedAt: now, lastSentAt: now, nextUpdateAt: null,
              nextRepeatAt: input.repeatIntervalMin ? new Date(now.getTime() + input.repeatIntervalMin * 60_000) : null,
            }).returning();
          } else {
            // The previous cycle can close just before its recovery leaves the queue.
            const [prior] = await tx.select({ id: delivery.id }).from(delivery).where(and(
              eq(delivery.organizationId, input.organizationId), eq(delivery.projectId, input.projectId),
              eq(delivery.channelId, input.channelId), eq(delivery.kind, "incident.group.recovered"),
              gte(delivery.createdAt, existing.startedAt), inArray(delivery.status, ["pending", "sending"]),
              isNull(delivery.nextAttemptAt),
            )).orderBy(desc(delivery.createdAt)).limit(1);
            previousRecovery = prior?.id;
            [group] = await tx.update(g).set({
              label: input.label, status: "active", cycle, startedAt: now, lastSentAt: now,
              nextUpdateAt: null, nextRepeatAt: input.repeatIntervalMin ? new Date(now.getTime() + input.repeatIntervalMin * 60_000) : null,
              closedAt: null, updateIntervalMin: input.updateIntervalMin, repeatIntervalMin: input.repeatIntervalMin, updatedAt: now,
            }).where(eq(g.id, existing.id)).returning();
          }
          const [existingMember] = await tx.select().from(m).where(and(eq(m.groupId, group.id), eq(m.incidentId, input.incidentId)));
          let memberId: string;
          if (existingMember) {
            await tx.update(m).set({
              cycle, monitorId: input.monitorId ?? null, monitorName: input.monitorName, incidentTitle: input.incidentTitle,
              active: true, notifiedActive: true, firstDeliveryId: input.firstDeliveryId ?? null, updatedAt: now,
            }).where(eq(m.id, existingMember.id));
            memberId = existingMember.id;
          } else {
            const [created] = await tx.insert(m).values({
              groupId: group.id, incidentId: input.incidentId, monitorId: input.monitorId ?? null,
              monitorName: input.monitorName, incidentTitle: input.incidentTitle, cycle,
              active: true, notifiedActive: true, firstDeliveryId: input.firstDeliveryId ?? null, updatedAt: now,
            }).returning({ id: m.id });
            memberId = created.id;
          }
          const queued = await queueFirst(memberId);
          const [current] = await tx.select({ firstDeliveryId: m.firstDeliveryId }).from(m).where(eq(m.id, memberId));
          return { action: "first", groupId: group.id, firstDeliveryId: current?.firstDeliveryId ?? null, ...(queued ? { queued } : {}) };
        };
        if (!group) {
          if (input.kind !== "incident.opened") return { action: "unmanaged", groupId: "", firstDeliveryId: null };
          return startCycle(undefined);
        }
        if (input.kind === "incident.opened" && group.status !== "active") return startCycle(group);
        const [member] = await tx.select().from(m).where(and(eq(m.groupId, group.id), eq(m.incidentId, input.incidentId)));
        if (input.kind === "incident.resolved") {
          if (!member) return { action: "unmanaged", groupId: group.id, firstDeliveryId: null };
          if (group.status !== "active" || member.cycle !== group.cycle) {
            // This cycle will not send another summary. A destination last told the incident is down (grouping was switched
            // off or moved to another key meanwhile) gets the recovery on its own.
            if (member.active || member.notifiedActive) await tx.update(m).set({ active: false, notifiedActive: false, updatedAt: now }).where(eq(m.id, member.id));
            return { action: member.active && member.notifiedActive ? "unmanaged" : "duplicate", groupId: group.id, firstDeliveryId: member.firstDeliveryId };
          }
          if (!member.active) return { action: "duplicate", groupId: group.id, firstDeliveryId: member.firstDeliveryId };
          await tx.update(m).set({ active: false, updatedAt: now }).where(eq(m.id, member.id));
          if (member.notifiedActive) {
            const base = (group.lastSentAt ?? group.startedAt).getTime() + input.updateIntervalMin * 60_000;
            const candidate = new Date(Math.max(now.getTime(), base));
            const nextUpdateAt = group.nextUpdateAt && group.nextUpdateAt.getTime() < candidate.getTime() ? group.nextUpdateAt : candidate;
            await tx.update(g).set({ label: input.label, nextUpdateAt, updateIntervalMin: input.updateIntervalMin, repeatIntervalMin: input.repeatIntervalMin, updatedAt: now }).where(eq(g.id, group.id));
          }
          return { action: "recovered", groupId: group.id, firstDeliveryId: member.firstDeliveryId };
        }
        // incident.opened on an active group
        if (member && member.cycle === group.cycle && member.active) {
          return { action: "duplicate", groupId: group.id, firstDeliveryId: member.firstDeliveryId };
        }
        if (member) {
          if (member.cycle === group.cycle && !member.active && member.notifiedActive) {
            // A recovery that has not been summarized yet is cancelled by the reopen: the group never reported it recovered.
            await tx.update(m).set({
              monitorId: input.monitorId ?? null, monitorName: input.monitorName, incidentTitle: input.incidentTitle,
              active: true, updatedAt: now,
            }).where(eq(m.id, member.id));
            return { action: "duplicate", groupId: group.id, firstDeliveryId: member.firstDeliveryId };
          }
          await tx.update(m).set({
            cycle: group.cycle, monitorId: input.monitorId ?? null, monitorName: input.monitorName,
            incidentTitle: input.incidentTitle, active: true, notifiedActive: false, updatedAt: now,
          }).where(eq(m.id, member.id));
        } else {
          await tx.insert(m).values({
            groupId: group.id, incidentId: input.incidentId, monitorId: input.monitorId ?? null,
            monitorName: input.monitorName, incidentTitle: input.incidentTitle, cycle: group.cycle,
            active: true, notifiedActive: false, updatedAt: now,
          });
        }
        const base = (group.lastSentAt ?? group.startedAt).getTime() + input.updateIntervalMin * 60_000;
        const candidate = new Date(Math.max(now.getTime(), base));
        const nextUpdateAt = group.nextUpdateAt && group.nextUpdateAt.getTime() < candidate.getTime() ? group.nextUpdateAt : candidate;
        await tx.update(g).set({ label: input.label, nextUpdateAt, updateIntervalMin: input.updateIntervalMin, repeatIntervalMin: input.repeatIntervalMin, updatedAt: now }).where(eq(g.id, group.id));
        return { action: "added", groupId: group.id, firstDeliveryId: member?.firstDeliveryId ?? null };
      });
      if (previousRecovery && result.queued) {
        // Release the transaction before waiting for the preceding send. A crashed or slow worker must
        // not hold up the next outage indefinitely. The new alert is already durable if this worker exits.
        for (let delay = 8; delay <= 512; delay *= 2) {
          const [busy] = await db.select({ id: delivery.id }).from(delivery).where(and(
            eq(delivery.id, previousRecovery), inArray(delivery.status, ["pending", "sending"]), isNull(delivery.nextAttemptAt),
          )).catch(() => []); // Already committed. A read failure must not trigger an additional individual send.
          if (!busy) break;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
      return result;
    },
    async flushAlertGroups(limit: number, plan: (claim: AlertGroupClaim) => AlertGroupFlushPlan | Promise<AlertGroupFlushPlan>): Promise<AlertDelivery[]> {
      return db.transaction(async (tx) => {
        const now = new Date();
        const g = schema.alertGroup;
        const m = schema.alertGroupMember;
        const due = await tx.select({ group: g, channel: schema.alertChannel })
          .from(g)
          .leftJoin(schema.alertChannel, eq(schema.alertChannel.id, g.channelId))
          .where(and(eq(g.status, "active"), or(lte(g.nextUpdateAt, now), lte(g.nextRepeatAt, now), groupOutOfStep), sql`not ${groupHeldByMaintenance}`))
          .orderBy(asc(g.nextUpdateAt), asc(g.nextRepeatAt))
          .limit(limit)
          .for("update", { of: g, skipLocked: true });
        const out: AlertDelivery[] = [];
        for (const row of due) {
          const channel = row.channel && row.channel.organizationId === row.group.organizationId ? row.channel as AlertChannel : null;
          // The incident itself decides whether a member still fails: not every change of it arrives as an alert event.
          const inCycle = and(eq(m.groupId, row.group.id), eq(m.cycle, row.group.cycle));
          const states = await tx.select({ id: m.id, active: m.active, notifiedActive: m.notifiedActive, incident: schema.incident.id, resolvedAt: schema.incident.resolvedAt })
            .from(m).leftJoin(schema.incident, eq(schema.incident.id, m.incidentId)).where(inCycle);
          const gone = states.filter((s) => !s.incident && (s.active || s.notifiedActive)).map((s) => s.id);
          const recovered = states.filter((s) => s.incident && s.active && s.resolvedAt).map((s) => s.id);
          const back = states.filter((s) => s.incident && !s.active && s.notifiedActive && !s.resolvedAt).map((s) => s.id);
          if (gone.length) await tx.update(m).set({ active: false, notifiedActive: false, updatedAt: now }).where(inArray(m.id, gone));
          if (recovered.length) await tx.update(m).set({ active: false, updatedAt: now }).where(inArray(m.id, recovered));
          if (back.length) await tx.update(m).set({ active: true, updatedAt: now }).where(inArray(m.id, back));
          const clockDue = [row.group.nextUpdateAt, row.group.nextRepeatAt].some((at) => at && at <= now);
          if (!clockDue) {
            // Only the members were out of step. A recovery found this way waits for the update interval like any other, and
            // nothing is sent while the group reads as it was last reported.
            const after = await tx.select({ active: m.active, notifiedActive: m.notifiedActive }).from(m).where(inCycle);
            if (after.some((s) => s.active !== s.notifiedActive)) {
              const at = row.group.nextUpdateAt ?? new Date((row.group.lastSentAt ?? row.group.startedAt).getTime() + row.group.updateIntervalMin * 60_000);
              if (at > now) {
                await tx.update(g).set({ nextUpdateAt: at, updatedAt: now }).where(eq(g.id, row.group.id));
                continue;
              }
            } else if (after.some((s) => s.active)) continue;
          }
          // A monitor can change tags or destinations while a summary is waiting. Recheck under the group lock.
          const monitor = schema.monitor;
          const inbound = schema.inboundIntegration;
          const records = await tx.select({
            member: m, id: monitor.id, channelIds: monitor.channelIds, tags: monitor.tags,
            source: { enabled: inbound.enabled, revokedAt: inbound.revokedAt, channelIds: inbound.channelIds },
          }).from(m)
            .leftJoin(schema.inboundAlert, and(isNull(m.monitorId), eq(schema.inboundAlert.incidentId, m.incidentId)))
            .leftJoin(inbound, eq(inbound.id, schema.inboundAlert.integrationId))
            .leftJoin(monitor, and(eq(monitor.id, m.monitorId), eq(monitor.organizationId, row.group.organizationId), eq(monitor.projectId, row.group.projectId)))
            .where(inCycle)
            .orderBy(asc(m.createdAt));
          const tag = row.group.groupKey.startsWith("tag:") ? row.group.groupKey.slice(4) : null;
          const members: AlertGroupMember[] = [];
          const removed: string[] = [];
          for (const record of records) {
            if (record.member.monitorId && (!record.id || (record.channelIds?.length && !record.channelIds.includes(row.group.channelId))
              || (tag && !record.tags?.includes(tag)))) {
              removed.push(record.member.id);
            } else if (record.source && (record.source.revokedAt || !record.source.channelIds.includes(row.group.channelId))) {
              removed.push(record.member.id);
            } else if (record.source && !record.source.enabled) {
              // Paused: left out of this summary but not forgotten, so its recovery is still reported once it resumes.
              continue;
            } else members.push(record.member);
          }
          const decision = await plan({ group: row.group as AlertGroup, members, channel, now });
          if (removed.length) decision.mute = [...(decision.mute ?? []), ...removed];
          for (const n of decision.notify ?? []) {
            if (decision.mute?.includes(n.id)) continue;
            await tx.update(m).set({ notifiedActive: n.notifiedActive, updatedAt: now }).where(and(eq(m.id, n.id), eq(m.cycle, row.group.cycle)));
          }
          for (const id of decision.mute ?? []) {
            await tx.update(m).set({ active: false, notifiedActive: false, updatedAt: now }).where(and(eq(m.id, id), eq(m.cycle, row.group.cycle)));
          }
          if (decision.deliveries.length) {
            const rows = await tx.insert(schema.alertDelivery).values(decision.deliveries.map((r) => ({
              ...r, ok: false, status: "pending" as const, attempts: 0, nextAttemptAt: null,
            }))).returning();
            out.push(...(rows as AlertDelivery[]));
          }
          for (const finished of decision.finished ?? []) {
            await tx.insert(schema.alertDelivery).values({
              ...finished, status: finished.status ?? (finished.ok ? "sent" : "failed"), nextAttemptAt: null,
            });
          }
          await tx.update(g).set({
            lastSentAt: decision.lastSentAt !== undefined ? decision.lastSentAt : row.group.lastSentAt,
            nextUpdateAt: decision.close ? null : decision.nextUpdateAt,
            nextRepeatAt: decision.close ? null : decision.nextRepeatAt,
            ...(decision.close ? { status: "resolved" as const, closedAt: now } : {}),
            updatedAt: now,
          }).where(eq(g.id, row.group.id));
        }
        return out;
      });
    },
    async getProjectAlerting(orgId, projectId) {
      const [row] = await db.select({ p: schema.project, ws: schema.workspaceSetting }).from(schema.project)
        .leftJoin(schema.workspaceSetting, eq(schema.workspaceSetting.organizationId, schema.project.organizationId))
        .where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, orgId)));
      return row ? { ...alertingOf(row.p, row.ws), custom: row.p.alertingCustom } : null;
    },
    async saveProjectAlerting(orgId, projectId, { custom = true, ...v }) {
      return db.transaction(async tx => {
        const [p] = await tx.update(schema.project).set(custom ? { ...pickAlerting(v), alertingCustom: true } : { alertingCustom: false })
          .where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, orgId))).returning();
        if (!p) return null;
        const settings = custom ? pickAlerting(p) : await createRepo(tx).getDefaultAlerting(orgId);
        await retireAlertGroups(tx, orgId, settings, projectId);
        return { ...settings, custom };
      });
    },
    async getDefaultAlerting(orgId) {
      const [row] = await db.select().from(schema.workspaceSetting).where(eq(schema.workspaceSetting.organizationId, orgId));
      return row ? pickAlerting(row) : NO_FOLLOW_UPS;
    },
    async saveDefaultAlerting(orgId, v) {
      return db.transaction(async tx => {
        const set = pickAlerting(v);
        const [row] = await tx.insert(schema.workspaceSetting).values({ organizationId: orgId, ...set })
          .onConflictDoUpdate({ target: schema.workspaceSetting.organizationId, set }).returning();
        await retireAlertGroups(tx, orgId, set);
        return pickAlerting(row);
      });
    },
    listDeliveries: (orgId, projectId, o) =>
      db
        .select()
        .from(schema.alertDelivery)
        .where(
          and(
            eq(schema.alertDelivery.organizationId, orgId),
            or(Array.isArray(projectId) ? inArray(schema.alertDelivery.projectId, projectId) : eq(schema.alertDelivery.projectId, projectId), isNull(schema.alertDelivery.projectId)),
            o.before ? lt(schema.alertDelivery.createdAt, o.before) : undefined,
          ),
        )
        .orderBy(desc(schema.alertDelivery.createdAt))
        .limit(o.limit),

    // ── inbound alerts ─────────────────────────────────────────────────────────
    listInboundIntegrations(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return Promise.resolve([]);
      return db
        .select()
        .from(schema.inboundIntegration)
        .where(and(eq(schema.inboundIntegration.organizationId, orgId), inArray(schema.inboundIntegration.projectId, ids)))
        .orderBy(desc(schema.inboundIntegration.createdAt));
    },
    async getInboundIntegration(orgId, id, scope) {
      const [row] = await db
        .select()
        .from(schema.inboundIntegration)
        .where(and(eq(schema.inboundIntegration.id, id), eq(schema.inboundIntegration.organizationId, orgId), inScope(scope, schema.inboundIntegration.projectId)));
      return row ?? null;
    },
    async inboundIntegrationByTokenHash(tokenHash) {
      const [row] = await db.select().from(schema.inboundIntegration).where(eq(schema.inboundIntegration.tokenHash, tokenHash));
      return row ?? null;
    },
    async createInboundIntegration(orgId, projectId, input: NewInboundIntegration) {
      const [row] = await db
        .insert(schema.inboundIntegration)
        .values({ ...input, organizationId: orgId, projectId })
        .returning();
      return row;
    },
    async updateInboundIntegration(orgId, id, scope, patch: InboundIntegrationPatch) {
      const [row] = await db
        .update(schema.inboundIntegration)
        .set({ ...patch, updatedAt: new Date() })
        .where(and(eq(schema.inboundIntegration.id, id), eq(schema.inboundIntegration.organizationId, orgId), inScope(scope, schema.inboundIntegration.projectId)))
        .returning();
      return row ?? null;
    },
    async revokeInboundIntegration(orgId, id, scope) {
      return db.transaction(async (tx) => {
        const now = new Date();
        const [row] = await tx
          .update(schema.inboundIntegration)
          .set({ revokedAt: sql`coalesce(${schema.inboundIntegration.revokedAt}, now())`, updatedAt: now })
          .where(and(eq(schema.inboundIntegration.id, id), eq(schema.inboundIntegration.organizationId, orgId), inScope(scope, schema.inboundIntegration.projectId)))
          .returning();
        if (!row) return null;
        await closeInboundAlerts(tx, id, "The inbound alert source was revoked.");
        return row;
      });
    },
    async deleteInboundIntegration(orgId, id, scope) {
      return db.transaction(async (tx) => {
        const t = schema.inboundIntegration;
        const [row] = await tx.select({ id: t.id }).from(t)
          .where(and(eq(t.id, id), eq(t.organizationId, orgId), inScope(scope, t.projectId))).for("update");
        if (!row) return false;
        await closeInboundAlerts(tx, id, "The inbound alert source was deleted.");
        await tx.delete(t).where(eq(t.id, id));
        return true;
      });
    },
    inboundUsingChannel: (orgId, channelId, scope) =>
      db
        .select({ id: schema.inboundIntegration.id, name: schema.inboundIntegration.name })
        .from(schema.inboundIntegration)
        .where(and(
          eq(schema.inboundIntegration.organizationId, orgId), isNull(schema.inboundIntegration.revokedAt),
          sql`${schema.inboundIntegration.channelIds} @> ARRAY[${channelId}]::uuid[]`, inScope(scope, schema.inboundIntegration.projectId),
        )),
    async inboundSourcesOf(orgId, incidentIds) {
      if (!incidentIds.length) return [];
      const a = schema.inboundAlert;
      const t = schema.inboundIntegration;
      const rows = await db.select({ incidentId: a.incidentId, enabled: t.enabled, revokedAt: t.revokedAt, channelIds: t.channelIds })
        .from(a).innerJoin(t, eq(t.id, a.integrationId))
        .where(and(eq(a.organizationId, orgId), inArray(a.incidentId, incidentIds)));
      return rows.map((r) => ({ incidentId: r.incidentId!, active: r.enabled && !r.revokedAt, channelIds: r.channelIds }));
    },
    async touchInboundIntegration(id, at) {
      await db.update(schema.inboundIntegration).set({ lastEventAt: at }).where(eq(schema.inboundIntegration.id, id));
    },
    async listInboundAlerts(orgId, integrationId, scope) {
      return db
        .select()
        .from(schema.inboundAlert)
        .where(and(
          eq(schema.inboundAlert.organizationId, orgId),
          eq(schema.inboundAlert.integrationId, integrationId),
          inScope(scope, schema.inboundAlert.projectId),
        ))
        .orderBy(desc(schema.inboundAlert.updatedAt), desc(schema.inboundAlert.identity))
        .limit(500);
    },
    async recordInboundAlert(integration, alert: NormalizedInboundAlert, { suppressed }): Promise<InboundAlertTransition | null> {
      return db.transaction(async (tx) => {
        // Revoking or deleting the source closes what it left open: nothing may open after that.
        const [source] = await tx.select({ revokedAt: schema.inboundIntegration.revokedAt }).from(schema.inboundIntegration)
          .where(eq(schema.inboundIntegration.id, integration.id)).for("share");
        if (!source || source.revokedAt) return null;
        // One identity at a time, so concurrent replays see the state written by the first one instead of racing.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbound:${integration.id}:${alert.identity}`}))`);
        const [existing] = await tx
          .select()
          .from(schema.inboundAlert)
          .where(and(eq(schema.inboundAlert.integrationId, integration.id), eq(schema.inboundAlert.identity, alert.identity)));
        const now = new Date();
        const createIncident = async () => {
          const { projectId, number } = await allocateNumber(tx, { organizationId: integration.organizationId, projectId: integration.projectId, monitorId: null });
          const [incident] = await tx
            .insert(schema.incident)
            .values({
              organizationId: integration.organizationId, monitorId: null, projectId, number,
              title: alert.summary || `${integration.source} alert`, severity: "major", auto: true,
              evaluationNote: `inbound:${integration.source}`, startedAt: alert.startsAt,
            })
            .returning();
          await tx.insert(schema.incidentUpdate).values({
            incidentId: incident.id, status: "investigating", body: alert.summary || `${integration.source} alert`,
            visibility: "internal", byPerson: false,
          });
          return incident;
        };
        if (!existing) {
          if (alert.state === "resolved") {
            const [row] = await tx
              .insert(schema.inboundAlert)
              .values({
                organizationId: integration.organizationId, projectId: integration.projectId, integrationId: integration.id,
                source: integration.source, identity: alert.identity, state: "resolved",
                startsAt: alert.startsAt, endsAt: alert.endsAt ?? alert.eventAt, summary: alert.summary,
                labels: alert.labels, lastEventAt: alert.eventAt, incidentId: null, updatedAt: now,
              })
              .returning();
            return { action: "ignored", reason: "resolved without a prior firing", alert: row, incident: null, notify: null };
          }
          const incident = await createIncident();
          const [row] = await tx
            .insert(schema.inboundAlert)
            .values({
              organizationId: integration.organizationId, projectId: integration.projectId, integrationId: integration.id,
              source: integration.source, identity: alert.identity, state: "firing",
              startsAt: alert.startsAt, endsAt: null, summary: alert.summary,
              labels: alert.labels, lastEventAt: alert.eventAt, incidentId: incident.id, openingSuppressed: suppressed, updatedAt: now,
            })
            .returning();
          return { action: "opened", alert: row, incident, notify: "opened" };
        }
        if (existing.state === "firing") {
          if (alert.state === "firing") {
            if (alert.startsAt.getTime() < existing.startsAt.getTime()) {
              return { action: "ignored", reason: "older than the current firing", alert: existing, incident: null, notify: null };
            }
            // The window that held the opening back is over and the source still reports it: this repeat sends the alert.
            let pending: typeof schema.incident.$inferSelect | null = null;
            if (existing.openingSuppressed && !suppressed && existing.incidentId) {
              const [open] = await tx.select().from(schema.incident)
                .where(and(eq(schema.incident.id, existing.incidentId), eq(schema.incident.organizationId, integration.organizationId), isNull(schema.incident.resolvedAt)));
              pending = open ?? null;
            }
            const late = pending
              ? { reason: "first notification after maintenance", incident: pending, notify: "opened" as const }
              : { incident: null, notify: null };
            const sentNow = pending ? { openingSuppressed: false } : {};
            if (alert.startsAt.getTime() === existing.startsAt.getTime()) {
              // A repeat of the active alert may carry updated annotations or labels: keep the row fresh without paging again.
              const oldLabels = existing.labels ?? {};
              const sameLabels = Object.keys(oldLabels).length === Object.keys(alert.labels).length
                && Object.entries(alert.labels).every(([k, v]) => oldLabels[k] === v);
              if (!pending && alert.summary === existing.summary && sameLabels) {
                return { action: "duplicate", alert: existing, incident: null, notify: null };
              }
              const [row] = await tx
                .update(schema.inboundAlert)
                .set({ summary: alert.summary, labels: alert.labels, lastEventAt: alert.eventAt, ...sentNow, updatedAt: now })
                .where(eq(schema.inboundAlert.id, existing.id))
                .returning();
              return { action: "duplicate", alert: row, ...late };
            }
            const [row] = await tx
              .update(schema.inboundAlert)
              .set({ startsAt: alert.startsAt, summary: alert.summary, labels: alert.labels, lastEventAt: alert.eventAt, ...sentNow, updatedAt: now })
              .where(eq(schema.inboundAlert.id, existing.id))
              .returning();
            return { action: "duplicate", reason: "newer start for an already firing alert", alert: row, ...late };
          }
          const resolvedAt = alert.endsAt ?? alert.eventAt;
          if (alert.startsAt.getTime() < existing.startsAt.getTime() || resolvedAt.getTime() < existing.startsAt.getTime()) {
            return { action: "ignored", reason: "stale resolution for an older occurrence", alert: existing, incident: null, notify: null };
          }
          const [row] = await tx
            .update(schema.inboundAlert)
            .set({ state: "resolved", endsAt: resolvedAt, summary: alert.summary, labels: alert.labels, lastEventAt: alert.eventAt, openingSuppressed: false, updatedAt: now })
            .where(eq(schema.inboundAlert.id, existing.id))
            .returning();
          let incident: typeof schema.incident.$inferSelect | null = null;
          if (existing.incidentId) {
            const [resolved] = await tx
              .update(schema.incident)
              .set({ status: "resolved", resolvedAt, nextReminderAt: null, nextEscalationAt: null })
              .where(and(eq(schema.incident.id, existing.incidentId), eq(schema.incident.organizationId, integration.organizationId), isNull(schema.incident.resolvedAt)))
              .returning();
            if (resolved) {
              incident = resolved;
              await tx.insert(schema.incidentUpdate).values({
                incidentId: resolved.id, status: "resolved", body: alert.summary || `${integration.source} alert recovered`,
                visibility: "internal", byPerson: false,
              });
            }
          }
          // nobody was told about it, so there is no recovery to announce after the window
          if (incident && existing.openingSuppressed && !suppressed) {
            return { action: "resolved", reason: "maintenance held back its opening", alert: row, incident, notify: null };
          }
          return { action: "resolved", alert: row, incident, notify: incident ? "resolved" : null };
        }
        const resolvedAt = existing.endsAt ?? existing.lastEventAt;
        if (alert.state === "resolved") {
          // Recovery can arrive first for a later occurrence. Remember its end even when there
          // is nothing to close, so a delayed firing cannot open an incident for it.
          if (alert.startsAt < existing.startsAt || alert.eventAt <= resolvedAt) {
            return { action: "duplicate", alert: existing, incident: null, notify: null };
          }
          const [row] = await tx.update(schema.inboundAlert).set({
            startsAt: alert.startsAt, endsAt: alert.eventAt, lastEventAt: alert.eventAt, updatedAt: now,
            summary: alert.summary, labels: alert.labels,
            incidentId: alert.startsAt > resolvedAt ? null : existing.incidentId,
          }).where(eq(schema.inboundAlert.id, existing.id)).returning();
          return { action: "ignored", reason: "recovery without an active firing", alert: row, incident: null, notify: null };
        }
        if (alert.startsAt.getTime() <= resolvedAt.getTime()) {
          return { action: "ignored", reason: "older event cannot reopen a resolved alert", alert: existing, incident: null, notify: null };
        }
        const incident = await createIncident();
        const [row] = await tx
          .update(schema.inboundAlert)
          .set({
            state: "firing", startsAt: alert.startsAt, endsAt: null, summary: alert.summary, labels: alert.labels,
            lastEventAt: alert.eventAt, incidentId: incident.id, openingSuppressed: suppressed, updatedAt: now,
          })
          .where(eq(schema.inboundAlert.id, existing.id))
          .returning();
        return { action: "opened", alert: row, incident, notify: "opened" };
      });
    },
    inboundIntegrationDeliveries(orgId, integrationId, scope, limit) {
      const t = schema.alertDelivery;
      const a = schema.inboundAlert;
      const covers = (match: SQL) => exists(db.select({ one: sql`1` }).from(a)
        .where(and(eq(a.organizationId, orgId), eq(a.integrationId, integrationId), inScope(scope, a.projectId), match)));
      return db.select().from(t)
        .where(and(eq(t.organizationId, orgId), or(
          inArray(t.incidentId, db.select({ id: a.incidentId }).from(a)
            .where(and(eq(a.organizationId, orgId), eq(a.integrationId, integrationId), inScope(scope, a.projectId), isNotNull(a.incidentId)))),
          // a grouped summary has no incident of its own: it lists the ones it covered
          and(inArray(t.kind, ["incident.group", "incident.group.recovered"]),
            covers(sql`${a.projectId} = ${t.projectId} and ${t.groupedIncidents} @> jsonb_build_array(jsonb_build_object('id', ${a.incidentId}::text))`)),
        )))
        .orderBy(desc(t.createdAt))
        .limit(limit) as Promise<AlertDelivery[]>;
    },
    async projectUnderMaintenance(orgId, projectId) {
      const now = new Date();
      const [w] = await db
        .select({ id: schema.maintenanceWindow.id })
        .from(schema.maintenanceWindow)
        .where(and(
          eq(schema.maintenanceWindow.organizationId, orgId),
          eq(schema.maintenanceWindow.projectId, projectId),
          lte(schema.maintenanceWindow.startsAt, now),
          gte(schema.maintenanceWindow.endsAt, now),
          sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`,
        ))
        .limit(1);
      return !!w;
    },
    async subscribersFor(orgId, monitorId, projectId) {
      const base = db
        .select({ email: schema.statusSubscriber.email, locale: schema.statusSubscriber.locale, token: schema.statusSubscriber.token, slug: schema.statusPage.slug, title: schema.statusPage.title, hideBranding: schema.statusPage.hideBranding, monitorIds: schema.statusSubscriber.monitorIds })
        .from(schema.statusSubscriber)
        .innerJoin(schema.statusPage, eq(schema.statusPage.id, schema.statusSubscriber.statusPageId));
      // a manual incident has no monitor: it reaches only the pages of its own project
      if (!monitorId) {
        if (!projectId) return [];
        return base.where(and(eq(schema.statusPage.organizationId, orgId), isNotNull(schema.statusSubscriber.confirmedAt), eq(schema.statusPage.projectId, projectId)));
      }
      return base
        .innerJoin(
          schema.statusPageComponent,
          and(eq(schema.statusPageComponent.statusPageId, schema.statusPage.id), eq(schema.statusPageComponent.monitorId, monitorId), eq(schema.statusPageComponent.visible, true)),
        )
        .where(
          and(
            isNotNull(schema.statusSubscriber.confirmedAt),
            // a subscriber who picked components only hears about those
            or(sql`cardinality(${schema.statusSubscriber.monitorIds}) = 0`, sql`${monitorId} = any(${schema.statusSubscriber.monitorIds})`),
          ),
        );
    },
    async getSettings(orgId) {
      const [row] = await db.select().from(schema.workspaceSetting).where(eq(schema.workspaceSetting.organizationId, orgId));
      return {
        alertLogRetentionDays: row?.alertLogRetentionDays ?? DEFAULT_ALERT_LOG_DAYS,
        checkRetentionDays: row?.checkRetentionDays ?? DEFAULT_CHECK_RETENTION_DAYS,
        monthlyReport: row?.monthlyReport ?? false,
      };
    },
    async saveSettings(orgId, patch) {
      const [row] = await db
        .insert(schema.workspaceSetting)
        .values({ organizationId: orgId, ...patch })
        .onConflictDoUpdate({ target: schema.workspaceSetting.organizationId, set: patch })
        .returning();
      return { alertLogRetentionDays: row.alertLogRetentionDays, checkRetentionDays: row.checkRetentionDays, monthlyReport: row.monthlyReport };
    },

    listMaintenance: (orgId, projectId) =>
      db.select().from(schema.maintenanceWindow)
        .where(and(eq(schema.maintenanceWindow.organizationId, orgId), eq(schema.maintenanceWindow.projectId, projectId)))
        .orderBy(sql`case when ${schema.maintenanceWindow.endsAt} >= now() then 0 else 1 end`, sql`abs(extract(epoch from (${schema.maintenanceWindow.startsAt} - now())))`)
        .limit(1000),
    async createMaintenance(orgId, projectId, w) {
      if (!w.recurrence) {
        const [row] = await db.insert(schema.maintenanceWindow).values({ ...w, organizationId: orgId, projectId }).returning();
        return row;
      }
      const { frequency, timeZone, until } = w.recurrence;
      // Materialize the bounded series atomically: every occurrence has its own stable reminder/ICS identity.
      // Calendar arithmetic is local; duration is elapsed time. Postgres resolves gaps using the old offset
      // and overlaps using the new offset. Keep the explicitly supplied first instant unchanged.
      const stepDays = frequency === "weekly" ? 7 : 1;
      const duration = w.endsAt.getTime() - w.startsAt.getTime();
      const instants = await rows<{ start: string }>(db.execute(sql`
        select occurrence::text as start from (
          select case when n = 0 then ${w.startsAt.toISOString()}::timestamptz
            else ((${w.startsAt.toISOString()}::timestamptz at time zone ${timeZone}) + make_interval(days => n * ${stepDays})) at time zone ${timeZone} end as occurrence
          from generate_series(0, 366) as n
        ) occurrences where occurrence <= ${until}::timestamptz order by occurrence
      `));
      const seriesId = crypto.randomUUID();
      // A historical whole-day offset jump can map two local dates to one instant. Never create duplicate windows.
      const uniqueStarts = [...new Set(instants.map(({ start }) => new Date(start).getTime()))];
      const values = uniqueStarts.map((start) => ({ ...w, organizationId: orgId, projectId, seriesId, startsAt: new Date(start), endsAt: new Date(start + duration) }));
      const result = await db.insert(schema.maintenanceWindow).values(values).returning();
      return result.sort((a, b) => +a.startsAt - +b.startsAt)[0];
    },
    async endMaintenance(orgId, id, scope) {
      await db.update(schema.maintenanceWindow).set({ endsAt: sql`now()` })
        .where(and(eq(schema.maintenanceWindow.id, id), eq(schema.maintenanceWindow.organizationId, orgId), inScope(scope, schema.maintenanceWindow.projectId), lte(schema.maintenanceWindow.startsAt, sql`now()`), gte(schema.maintenanceWindow.endsAt, sql`now()`)));
    },
    async cancelMaintenanceSeries(orgId, seriesId, scope) {
      await db.transaction(async (tx) => {
        const owned = and(eq(schema.maintenanceWindow.organizationId, orgId), eq(schema.maintenanceWindow.seriesId, seriesId), inScope(scope, schema.maintenanceWindow.projectId));
        await tx.delete(schema.maintenanceWindow).where(and(owned, gte(schema.maintenanceWindow.startsAt, sql`now()`)));
        await tx.update(schema.maintenanceWindow).set({ endsAt: sql`now()` }).where(and(owned, lt(schema.maintenanceWindow.startsAt, sql`now()`), gte(schema.maintenanceWindow.endsAt, sql`now()`)));
      });
    },
    async deleteMaintenance(orgId, id, scope) {
      await db
        .delete(schema.maintenanceWindow)
        .where(and(eq(schema.maintenanceWindow.id, id), eq(schema.maintenanceWindow.organizationId, orgId), inScope(scope, schema.maintenanceWindow.projectId)));
    },

    // ── status pages ───────────────────────────────────────────────────────────
    async listStatusPages(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      return db
        .select()
        .from(schema.statusPage)
        .where(and(eq(schema.statusPage.organizationId, orgId), inArray(schema.statusPage.projectId, ids)))
        .orderBy(asc(schema.statusPage.createdAt));
    },
    async getStatusPage(orgId, id, scope) {
      const [page] = await db
        .select()
        .from(schema.statusPage)
        .where(and(eq(schema.statusPage.id, id), eq(schema.statusPage.organizationId, orgId), inScope(scope, schema.statusPage.projectId)));
      return page ?? null;
    },
    async slugTaken(slug) {
      const [t] = await db.select({ id: schema.statusPage.id }).from(schema.statusPage).where(eq(schema.statusPage.slug, slug));
      return !!t;
    },
    async createStatusPage(orgId, projectId, p) {
      const [page] = await db.insert(schema.statusPage).values({ ...p, organizationId: orgId, projectId }).onConflictDoNothing({ target: schema.statusPage.slug }).returning();
      return page ?? null;
    },
    async updateStatusPage(orgId, id, scope, patch) {
      if (!Object.keys(patch).length) {
        const [page] = await db.select({ id: schema.statusPage.id }).from(schema.statusPage).where(and(eq(schema.statusPage.id, id), eq(schema.statusPage.organizationId, orgId), inScope(scope, schema.statusPage.projectId)));
        return !!page;
      }
      const [page] = await db
        .update(schema.statusPage)
        .set(patch)
        .where(and(eq(schema.statusPage.id, id), eq(schema.statusPage.organizationId, orgId), inScope(scope, schema.statusPage.projectId)))
        .returning({ id: schema.statusPage.id });
      return !!page;
    },
    async deleteStatusPage(orgId, id, scope) {
      const [page] = await db
        .delete(schema.statusPage)
        .where(and(eq(schema.statusPage.id, id), eq(schema.statusPage.organizationId, orgId), inScope(scope, schema.statusPage.projectId)))
        .returning({ id: schema.statusPage.id });
      return !!page;
    },
    pageComponents: (pageId) =>
      db
        .select({ monitorId: schema.statusPageComponent.monitorId, groupName: schema.statusPageComponent.groupName })
        .from(schema.statusPageComponent)
        .where(eq(schema.statusPageComponent.statusPageId, pageId))
        .orderBy(asc(schema.statusPageComponent.position)),
    async setPageComponents(pageId, orgId, comps, scope) {
      return db.transaction(async (tx) => {
        const [page] = await tx
          .select({ id: schema.statusPage.id })
          .from(schema.statusPage)
          .where(and(eq(schema.statusPage.id, pageId), eq(schema.statusPage.organizationId, orgId), inScope(scope, schema.statusPage.projectId)))
          .for("update");
        if (!page) return false;
        await tx.delete(schema.statusPageComponent).where(eq(schema.statusPageComponent.statusPageId, pageId));
        if (!comps.length) return true;
        const owned = comps.length
          ? await tx
              .select({ id: schema.monitor.id })
              .from(schema.monitor)
              .where(and(eq(schema.monitor.organizationId, orgId), inArray(schema.monitor.id, comps.map((x) => x.monitorId)), inScope(scope, schema.monitor.projectId)))
          : [];
        const ok = new Set(owned.map((x) => x.id));
        const list = comps
          .filter((x) => ok.has(x.monitorId))
          .map((x, position) => ({ statusPageId: pageId, monitorId: x.monitorId, position, ...(x.groupName ? { groupName: x.groupName } : {}) }));
        if (list.length) await tx.insert(schema.statusPageComponent).values(list);
        return true;
      });
    },
    listSubscribers: (orgId, pageId, scope) =>
      db
        .select({ id: schema.statusSubscriber.id, email: schema.statusSubscriber.email, confirmedAt: schema.statusSubscriber.confirmedAt, createdAt: schema.statusSubscriber.createdAt })
        .from(schema.statusSubscriber)
        .innerJoin(schema.statusPage, and(eq(schema.statusPage.id, schema.statusSubscriber.statusPageId), eq(schema.statusPage.organizationId, orgId), inScope(scope, schema.statusPage.projectId)))
        .where(eq(schema.statusSubscriber.statusPageId, pageId))
        .orderBy(desc(schema.statusSubscriber.createdAt))
        .limit(1000),
    async deleteSubscriber(orgId, pageId, subscriberId, scope) {
      const visible = and(eq(schema.statusPage.id, pageId), eq(schema.statusPage.organizationId, orgId), inScope(scope, schema.statusPage.projectId));
      await db.delete(schema.statusSubscriber).where(and(eq(schema.statusSubscriber.id, subscriberId), eq(schema.statusSubscriber.statusPageId, pageId), sql`exists (select 1 from ${schema.statusPage} where ${visible})`));
    },

    async statusPageBySlug(slug) {
      const [page] = await db.select().from(schema.statusPage).where(eq(schema.statusPage.slug, slug));
      return page ?? null;
    },
    async statusBoard(page) {
      const projectId = page.projectId;
      // Everything below selects the page's monitors itself, so the reads run together instead of one after another.
      const shown = db
        .select({ id: schema.statusPageComponent.monitorId })
        .from(schema.statusPageComponent)
        .where(and(eq(schema.statusPageComponent.statusPageId, page.id), eq(schema.statusPageComponent.visible, true)));
      const mine = inArray(schema.checkRollup.monitorId, shown);

      // 90 buckets: daily for the last 90 days, or hourly while the history is still short
      // (otherwise one bad day at launch paints the whole bar red even after recovery)
      const series = (unit: "hour" | "day", since: Date) =>
        db
          .select({
            monitorId: schema.checkRollup.monitorId,
            day: sql<string>`to_char(date_trunc(${sql.raw(`'${unit}'`)}, ${schema.checkRollup.bucket}), ${sql.raw(unit === "hour" ? `'YYYY-MM-DD"T"HH24'` : `'YYYY-MM-DD'`)})`,
            total: sql<number>`sum(${schema.checkRollup.total})::int`,
            ok: sql<number>`sum(${schema.checkRollup.ok})::int`,
          })
          .from(schema.checkRollup)
          .where(and(mine, gte(schema.checkRollup.bucket, since)))
          .groupBy(schema.checkRollup.monitorId, sql`date_trunc(${sql.raw(`'${unit}'`)}, ${schema.checkRollup.bucket})`)
          .orderBy(sql`date_trunc(${sql.raw(`'${unit}'`)}, ${schema.checkRollup.bucket})`);
      const [comps, firstRows, hourlyDays, dailyDays, open] = await Promise.all([
        db
          .select({ c: schema.statusPageComponent, m: schema.monitor })
          .from(schema.statusPageComponent)
          .innerJoin(schema.monitor, eq(schema.monitor.id, schema.statusPageComponent.monitorId))
          .where(and(eq(schema.statusPageComponent.statusPageId, page.id), eq(schema.statusPageComponent.visible, true)))
          .orderBy(asc(schema.statusPageComponent.position)),
        db.select({ at: sql<string | null>`min(${schema.checkRollup.bucket})` }).from(schema.checkRollup).where(mine),
        series("hour", new Date(Date.now() - 90 * 36e5)),
        series("day", new Date(Date.now() - 90 * 864e5)),
        db
          .select()
          .from(schema.incident)
          .where(and(pageScope(page.organizationId, projectId, shown), isNull(schema.incident.resolvedAt)))
          .orderBy(desc(schema.incident.startedAt)),
      ]);
      const first = firstRows[0]?.at;
      const hourly = !first || Date.now() - new Date(first).getTime() < 4 * 864e5;
      const unit = hourly ? "hour" : "day";
      const days = hourly ? hourlyDays : dailyDays;

      return {
        bucket: unit,
        components: comps.map(({ c, m }) => {
          const mine = days.filter((d) => d.monitorId === m.id);
          const total = mine.reduce((a, d) => a + d.total, 0);
          const ok = mine.reduce((a, d) => a + d.ok, 0);
          // the last n daily buckets, today included; hourly history is too short for these
          const recent = (n: number) => {
            if (hourly || m.type === "domain") return null;
            const since = new Date(Date.now() - (n - 1) * 864e5).toISOString().slice(0, 10);
            const r = mine.filter((d) => d.day >= since);
            const t = r.reduce((a, d) => a + d.total, 0);
            return t ? Math.round((r.reduce((a, d) => a + d.ok, 0) / t) * 10000) / 100 : null;
          };
          return {
            id: m.id,
            name: m.name,
            group: c.groupName,
            status: publicMonitorStatus(m),
            // Registration checks are not service uptime samples.
            uptime90d: m.type === "domain" ? null : total ? Math.round((ok / total) * 10000) / 100 : null,
            uptime7d: recent(7),
            uptime30d: recent(30),
            days: m.type === "domain" ? [] : mine.map((d) => ({ day: d.day, uptime: d.total ? d.ok / d.total : 1 })),
          };
        }),
        incidents: await withUpdates(open),
      };
    },
    async pageIncidents(page, o) {
      const list = await db
        .select()
        .from(schema.incident)
        .where(
          and(
            pageScope(page.organizationId, page.projectId, await pageMonitorIds(page.id)),
            // a false alarm stays inside the team
            isNull(schema.incident.falseAlarmAt),
            o.before ? lt(schema.incident.startedAt, o.before) : undefined,
            // open at some point in [from, to): started before its end and not resolved before its start
            o.overlapping ? and(lt(schema.incident.startedAt, o.overlapping.to), or(isNull(schema.incident.resolvedAt), gte(schema.incident.resolvedAt, o.overlapping.from))) : undefined,
          ),
        )
        .orderBy(desc(schema.incident.startedAt))
        .limit(o.limit);
      return withUpdates(list);
    },
    async subscriberCount(pageId) {
      const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.statusSubscriber).where(eq(schema.statusSubscriber.statusPageId, pageId));
      return r.n;
    },
    async addSubscriber(s) {
      const monitorIds = s.monitorIds ?? [];
      const [row] = await db
        .insert(schema.statusSubscriber)
        .values({ statusPageId: s.pageId, email: s.email, token: s.token, locale: s.locale, monitorIds })
        .onConflictDoNothing()
        .returning();
      if (row) return { locale: row.locale, token: row.token, confirmed: false, created: true };
      const [old] = await db
        .select()
        .from(schema.statusSubscriber)
        .where(and(eq(schema.statusSubscriber.statusPageId, s.pageId), eq(schema.statusSubscriber.email, s.email)));
      // A pending row takes the newest language and component choice: the confirmation mail is the consent, and the
      // person who asked again is the one holding the link. A confirmed row is never touched by a form anyone can submit.
      if (!old.confirmedAt) {
        const [fresh] = await db
          .update(schema.statusSubscriber)
          .set({ locale: s.locale, monitorIds })
          .where(and(eq(schema.statusSubscriber.id, old.id), isNull(schema.statusSubscriber.confirmedAt)))
          .returning();
        if (fresh) return { locale: fresh.locale, token: fresh.token, confirmed: false, created: false };
      }
      return { locale: old.locale, token: old.token, confirmed: !!old.confirmedAt, created: false };
    },
    async pageMaintenance(page, o) {
      const ids = await pageMonitorIds(page.id);
      const projectId = page.projectId;
      return db
        .select()
        .from(schema.maintenanceWindow)
        .where(
          and(
            eq(schema.maintenanceWindow.organizationId, page.organizationId),
            eq(schema.maintenanceWindow.projectId, projectId),
            o.since ? gte(schema.maintenanceWindow.endsAt, o.since) : undefined,
            ids.length
              ? or(sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`, sql`${schema.maintenanceWindow.monitorIds} && ${sql.raw("array[")}${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}${sql.raw("]")}`)
              : sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`,
          ),
        )
        .orderBy(sql`case when ${schema.maintenanceWindow.endsAt} >= now() then 0 else 1 end`, sql`abs(extract(epoch from (${schema.maintenanceWindow.startsAt} - now())))`)
        .limit(o.limit);
    },
    async claimMaintenanceReminders(limit) {
      const now = new Date();
      const due = await db
        .select({ w: schema.maintenanceWindow, p: schema.statusPage })
        .from(schema.maintenanceWindow)
        .innerJoin(
          schema.statusPage,
          and(
            eq(schema.statusPage.organizationId, schema.maintenanceWindow.organizationId),
            eq(schema.maintenanceWindow.projectId, schema.statusPage.projectId),
          ),
        )
        .where(
          and(
            sql`${schema.statusPage.maintenanceReminderHours} > 0`,
            gte(schema.maintenanceWindow.startsAt, now),
            sql`${schema.maintenanceWindow.startsAt} <= now() + ${schema.statusPage.maintenanceReminderHours} * interval '1 hour'`,
            sql`not exists (select 1 from maintenance_reminder r where r.maintenance_id = ${schema.maintenanceWindow.id} and r.status_page_id = ${schema.statusPage.id})`,
            // nobody to remind: leave the window unclaimed, so a subscriber who joins later still hears about it. Tested here, not
            // after the limit, so windows nobody follows cannot crowd out ones somebody does.
            sql`exists (
              select 1 from status_subscriber s
              where s.status_page_id = ${schema.statusPage.id} and s.confirmed_at is not null
                and (cardinality(s.monitor_ids) = 0 or exists (
                  select 1 from status_page_component c
                  where c.status_page_id = ${schema.statusPage.id} and c.visible and c.monitor_id = any(s.monitor_ids)
                    and (cardinality(${schema.maintenanceWindow.monitorIds}) = 0 or c.monitor_id = any(${schema.maintenanceWindow.monitorIds}))
                ))
            )`,
            or(
              sql`cardinality(${schema.maintenanceWindow.monitorIds}) = 0`,
              sql`exists (select 1 from status_page_component c where c.status_page_id = ${schema.statusPage.id} and c.visible and c.monitor_id = any(${schema.maintenanceWindow.monitorIds}))`,
            ),
          ),
        )
        .limit(limit);
      const out: Awaited<ReturnType<Repo["claimMaintenanceReminders"]>> = [];
      for (const { w, p } of due) {
        const affected = w.monitorIds.length ? new Set(w.monitorIds) : null;
        const shown = new Set(await pageMonitorIds(p.id));
        const subs = await db
          .select()
          .from(schema.statusSubscriber)
          .where(and(eq(schema.statusSubscriber.statusPageId, p.id), isNotNull(schema.statusSubscriber.confirmedAt)));
        const subscribers = subs
          .filter((x) => !x.monitorIds.length || x.monitorIds.some((m) => shown.has(m) && (!affected || affected.has(m))))
          .map((x) => ({ email: x.email, locale: x.locale, token: x.token, slug: p.slug, title: p.title, hideBranding: p.hideBranding, monitorIds: x.monitorIds }));
        if (!subscribers.length) continue;
        // inserting the row is the claim: whoever gets it back sends, anyone else skips
        const claimed = await db.insert(schema.maintenanceReminder).values({ maintenanceId: w.id, statusPageId: p.id }).onConflictDoNothing().returning({ id: schema.maintenanceReminder.maintenanceId });
        if (!claimed.length) continue;
        out.push({ window: w, page: p, subscribers });
      }
      return out;
    },
    async releaseMaintenanceReminder(maintenanceId, statusPageId) {
      await db.delete(schema.maintenanceReminder).where(and(eq(schema.maintenanceReminder.maintenanceId, maintenanceId), eq(schema.maintenanceReminder.statusPageId, statusPageId)));
    },
    async claimMonthlyReports(month, limit) {
      const rows_ = await rows<{ organization_id: string }>(
        db.execute(sql`update workspace_setting set last_report_month = ${month}
          where organization_id in (select organization_id from workspace_setting where monthly_report and last_report_month is distinct from ${month} limit ${limit} for update skip locked)
          returning organization_id`),
      );
      return rows_.map((r) => r.organization_id);
    },
    async monthlyReport(orgId, from, to) {
      const comps = await db.select().from(schema.monitor).where(eq(schema.monitor.organizationId, orgId)).orderBy(asc(schema.monitor.name));
      if (!comps.length) return [];
      const ids = comps.map((m) => m.id);
      const [sums, incs] = await Promise.all([
        db
          .select({ monitorId: schema.checkRollup.monitorId, total: sql<number>`sum(${schema.checkRollup.total})::int`, ok: sql<number>`sum(${schema.checkRollup.ok})::int` })
          .from(schema.checkRollup)
          .where(and(inArray(schema.checkRollup.monitorId, ids), gte(schema.checkRollup.bucket, from), lt(schema.checkRollup.bucket, to)))
          .groupBy(schema.checkRollup.monitorId),
        db
          .select()
          .from(schema.incident)
          .where(and(inArray(schema.incident.monitorId, ids), isNull(schema.incident.falseAlarmAt), lt(schema.incident.startedAt, to), or(isNull(schema.incident.resolvedAt), gte(schema.incident.resolvedAt, from)))),
      ]);
      return comps
        .map((m) => {
          const s = sums.find((x) => x.monitorId === m.id);
          const mine = incs.filter((i) => i.monitorId === m.id);
          const downMs = mine.reduce((a, i) => a + Math.max(0, Math.min(i.resolvedAt?.getTime() ?? to.getTime(), to.getTime()) - Math.max(i.startedAt.getTime(), from.getTime())), 0);
          return { name: m.name, uptime: s?.total ? Math.round((s.ok / s.total) * 10000) / 100 : null, downtimeMinutes: Math.round(downMs / 60000), incidents: mine.length, checked: !!s?.total };
        })
        .filter((c) => c.checked || c.incidents > 0)
        .map(({ checked: _c, ...c }) => c);
    },
    async ownerContacts(orgId) {
      return db
        .select({ email: schema.user.email, locale: schema.user.locale })
        .from(schema.member)
        .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.role, "owner")));
    },
    async confirmSubscriber(token) {
      const [r] = await db
        .update(schema.statusSubscriber)
        .set({ confirmedAt: new Date() })
        .where(and(eq(schema.statusSubscriber.token, token), isNull(schema.statusSubscriber.confirmedAt)))
        .returning({ pageId: schema.statusSubscriber.statusPageId });
      const pageId =
        r?.pageId ?? (await db.select({ p: schema.statusSubscriber.statusPageId }).from(schema.statusSubscriber).where(eq(schema.statusSubscriber.token, token)))[0]?.p;
      if (!pageId) return null;
      const [page] = await db.select({ slug: schema.statusPage.slug }).from(schema.statusPage).where(eq(schema.statusPage.id, pageId));
      return page?.slug ?? null;
    },
    async removeSubscriber(token) {
      const [r] = await db.delete(schema.statusSubscriber).where(eq(schema.statusSubscriber.token, token)).returning({ pageId: schema.statusSubscriber.statusPageId });
      if (!r) return null;
      const [page] = await db.select({ slug: schema.statusPage.slug }).from(schema.statusPage).where(eq(schema.statusPage.id, r.pageId));
      return page?.slug ?? null;
    },

    // ── idempotency ──────────────────────────────────────────────────────────────
    async claimIdempotencyKey(input) {
      const keys = [eq(schema.idempotencyKey.scope, input.scope), eq(schema.idempotencyKey.organizationId, input.organizationId), eq(schema.idempotencyKey.method, input.method), eq(schema.idempotencyKey.path, input.path), eq(schema.idempotencyKey.key, input.key)];
      for (let attempt = 0; attempt < 3; attempt++) {
        const inserted = await db.insert(schema.idempotencyKey).values(input)
          .onConflictDoNothing({ target: [schema.idempotencyKey.scope, schema.idempotencyKey.organizationId, schema.idempotencyKey.method, schema.idempotencyKey.path, schema.idempotencyKey.key] })
          .returning({ id: schema.idempotencyKey.id });
        if (inserted.length) return { claimed: true as const, claimId: inserted[0].id };
        const [existing] = await db.select().from(schema.idempotencyKey).where(and(...keys));
        if (!existing) continue; // the winner released it between the two calls: claim again
        const ageMs = Date.now() - existing.createdAt.getTime();
        const reusable = existing.state === "in_progress" ? ageMs > 5 * 60_000 : ageMs > 24 * 3_600_000;
        if (reusable) {
          // A completed claim is replayable for a day; an in-progress one whose worker died must not block retries for good.
          await db.delete(schema.idempotencyKey).where(and(eq(schema.idempotencyKey.id, existing.id), eq(schema.idempotencyKey.createdAt, existing.createdAt)));
          continue;
        }
        return {
          claimed: false as const,
          record: { state: existing.state, requestHash: existing.requestHash, responseStatus: existing.responseStatus, responseBody: existing.responseBody, responseContentType: existing.responseContentType, createdAt: existing.createdAt },
        };
      }
      // Lost three races in a row: answer as in-progress on this very request; the caller can simply retry.
      return { claimed: false as const, record: { state: "in_progress" as const, requestHash: input.requestHash, responseStatus: null, responseBody: null, responseContentType: null, createdAt: new Date() } };
    },
    async completeIdempotencyKey(input, claimId, result) {
      // scoped to this caller's claim row: a claim an abandoned predecessor left behind must not complete its replacement
      await db.update(schema.idempotencyKey)
        .set({ state: "completed", responseStatus: result.status, responseBody: result.body, responseContentType: result.contentType, completedAt: new Date() })
        .where(and(eq(schema.idempotencyKey.id, claimId), eq(schema.idempotencyKey.scope, input.scope), eq(schema.idempotencyKey.organizationId, input.organizationId), eq(schema.idempotencyKey.method, input.method), eq(schema.idempotencyKey.path, input.path), eq(schema.idempotencyKey.key, input.key), eq(schema.idempotencyKey.state, "in_progress")));
    },
    async releaseIdempotencyKey(input, claimId) {
      await db.delete(schema.idempotencyKey).where(and(eq(schema.idempotencyKey.id, claimId), eq(schema.idempotencyKey.scope, input.scope), eq(schema.idempotencyKey.organizationId, input.organizationId), eq(schema.idempotencyKey.method, input.method), eq(schema.idempotencyKey.path, input.path), eq(schema.idempotencyKey.key, input.key), eq(schema.idempotencyKey.state, "in_progress")));
    },
  };
  return repo;
}
