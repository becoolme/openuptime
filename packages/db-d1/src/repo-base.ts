import {
  DEFAULT_ALERT_LOG_DAYS,
  DEFAULT_CHECK_RETENTION_DAYS,
  MAX_REMINDERS,
  NO_FOLLOW_UPS,
  type ProjectAlerting,
  type AlertDelivery,
  type DeliveryRetry,
  type EscalationDue,
  type ReminderDue,
  type IncidentWithUpdates,
  type PushDevice,
  type Repo,
  type Scope,
} from "@openuptime/repo";
import { log } from "@openuptime/kit/logger";
import { and, asc, count, desc, eq, gt, gte, isNotNull, isNull, lt, lte, ne, or, sql, getTableColumns, type SQL, type SQLWrapper } from "drizzle-orm";
import { type Db, inArray, notInArray, batch, clock, insertWhere, decode } from "./client";
import { defaultChannelRepo } from "./default-channels";
import { ensureDefaultProject } from "./writes";
import * as schema from "./schema";
import { recordHeartbeatObservation, recordObservation, timeCoverage } from "./coverage";

import { serverRepo } from "./servers";
import { alertGroupDue, retireAlertGroups } from "./alert-groups";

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

/** True when the last "resolved" update of the incident was written by a person (not by the checks); survives the account being deleted. */
const resolvedByPerson = (incidentId: Parameters<typeof inArray>[0]): SQL =>
  sql`coalesce((select u.by_person from incident_update u where u.incident_id = ${incidentId} and u.status = 'resolved' order by u.created_at desc limit 1), false)`;

/**
 * An alert_delivery row whose sending belongs to the MCP outbox. The generic sweep and retry worker must leave it alone,
 * or they resend through the old path. Outbox tasks share their delivery row's id (enqueueMcpAlerts), so this is a key lookup.
 */
const notMcpOutbox = sql`not exists (select 1 from mcp_alert_outbox q where q.id = ${schema.alertDelivery.id})`;

// A stable UUID-derived offset spreads long intervals without a per-tick full-table pass.
const phaseSec = sql`((unicode(substr(${schema.monitor.id}, 1, 1)) * 3 + unicode(substr(${schema.monitor.id}, 2, 1)) * 17
  + unicode(substr(${schema.monitor.id}, 3, 1)) * 31 + unicode(substr(${schema.monitor.id}, 4, 1)) * 127
  + unicode(substr(${schema.monitor.id}, 5, 1)) * 521 + unicode(substr(${schema.monitor.id}, 6, 1)) * 2053) % ${schema.monitor.intervalSec})`;

/** D1 queries shared by the domain operations. Atomic multi-statement writes live in writes.ts. */
export function baseRepo(db: Db) {
  const rows = async <T>(q: PromiseLike<unknown>) => (await q) as unknown as T[];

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
          .where(and(sql`${schema.incidentUpdate.incidentId} in (select value from json_each(${JSON.stringify(ids)}))`, eq(schema.incidentUpdate.visibility, "public")))
          .orderBy(desc(schema.incidentUpdate.createdAt))
      : [];
    return list.map((i) => ({ ...i, updates: updates.filter((u) => u.incidentId === i.id) }));
  }


  const repo = {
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
      const [m] = await db.select({ id: schema.member.organizationId }).from(schema.member).where(eq(schema.member.userId, userId)).orderBy(asc(schema.member.createdAt), asc(schema.member.organizationId)).limit(1);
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
        .onConflictDoUpdate({ target: schema.oauthResource.identifier, set: { allowedScopes: scopes, updatedAt: now }, setWhere: sql`${schema.oauthResource.allowedScopes} is not ${JSON.stringify(scopes)}` });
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
      const q = async <T>(query: SQL) => {
        const values = await db.all<Record<string, unknown>>(query);
        return values.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => {
          if (key.endsWith("_at") && typeof value === "number") return [key, new Date(value)];
          if (["headers", "config", "tags"].includes(key) && typeof value === "string") {
            try { return [key, JSON.parse(value)]; } catch { /* Keep a legacy non-JSON value exportable. */ }
          }
          if (["enabled", "auto"].includes(key) && typeof value === "number") return [key, value === 1];
          return [key, value];
        }))) as T[];
      };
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
      const r = await rows<Record<string, number>>(db.all(sql`select
        (select count(*) from monitor where organization_id = ${o} and project_id = ${p}) as monitors,
        (select count(*) from incident i where i.organization_id = ${o} and i.status <> 'resolved' and i.project_id = ${p}) as incidents,
        (select count(*) from status_page where organization_id = ${o} and project_id = ${p}) as "status-pages",
        (select count(*) from alert_channel where organization_id = ${o} and (project_id = ${p} or project_id is null)) as alerting`));
      return r[0] as never;
    },

    async activeMonitorCount(o) {
      const r = await rows<{ n: number }>(db.all(sql`select count(*) as n from monitor where organization_id = ${o} and status <> 'paused'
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
      const at = new Date();
      // one batch, so a failed step leaves no workspace without an owner behind
      await batch(db, [
        insertWhere(schema.organization, { id: w.id, name: w.name, slug: w.slug, createdAt: at }),
        insertWhere(schema.member, { id: crypto.randomUUID(), organizationId: w.id, userId: w.ownerId, role: "owner", createdAt: at }),
        insertWhere(schema.project, { organizationId: w.id, name: "Default" }),
      ]);
      // alerts need somewhere to go from the first monitor on: the owner's own address, when it is verified
      await defaultChannelRepo(db).addDefaultEmailChannels({ orgId: w.id }).catch((e) => log.error("default email channel failed", e));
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
      const ids = sql`select value from json_each(${JSON.stringify(list.map(p => p.id))})`;
      const [mon, inc] = await Promise.all([
        rows<{ project_id: string; monitors: number; down: number }>(
          db.all(sql`select project_id, count(*) as monitors, (count(*) filter (where status = 'down')) as down
            from monitor where organization_id = ${orgId} and project_id in (${ids}) group by project_id`),
        ),
        // an incident belongs to the project that numbered it; one without falls back to its monitor's project
        rows<{ project_id: string; n: number }>(
          db.all(sql`select coalesce(i.project_id, m.project_id) as project_id, count(*) as n
            from incident i left join monitor m on m.id = i.monitor_id
            where i.organization_id = ${orgId} and i.status <> 'resolved' and coalesce(i.project_id, m.project_id) in (${ids}) group by 1`),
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
      return first ? first.id : ensureDefaultProject(db, orgId);
    },


    // ── monitors ───────────────────────────────────────────────────────────────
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
    async createMonitor(orgId, projectId, input) {
      const [row] = await db.insert(schema.monitor).values({ ...input, organizationId: orgId, projectId }).returning();
      return row;
    },
    async ownedMonitorIds(orgId, ids, scope) {
      if (!ids.length) return [];
      const r = await db
        .select({ id: schema.monitor.id })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), sql`${schema.monitor.id} in (select value from json_each(${JSON.stringify(ids)}))`, inScope(scope, schema.monitor.projectId)));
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
        consecutiveSuccesses: ok ? sql`min(${schema.monitor.consecutiveSuccesses} + 1, ${schema.monitor.recoveryThreshold})` : 0,
      }).where(and(eq(schema.monitor.id, m.id), eq(schema.monitor.paused, false), ok ? eq(schema.monitor.status, "down") : ne(schema.monitor.consecutiveSuccesses, 0)))
        .returning({ successes: schema.monitor.consecutiveSuccesses, threshold: schema.monitor.recoveryThreshold });
      if (row) return { successes: row.successes, ready: row.successes >= row.threshold };
      const [cur] = await db.select({ paused: schema.monitor.paused, successes: schema.monitor.consecutiveSuccesses, threshold: schema.monitor.recoveryThreshold })
        .from(schema.monitor).where(eq(schema.monitor.id, m.id));
      return !cur || cur.paused ? null : { successes: cur.successes, ready: cur.successes >= cur.threshold };
    },

    claimDue: (limit, lookaheadSec = 0) =>
      db
        .update(schema.monitor)
        // advance from the scheduled time, so finishing a check late never pushes the next one past a whole cron tick;
        // a monitor that is far behind (paused, outage of the scheduler) restarts from now instead of catching up in a burst.
        // Intervals longer than a cron tick are anchored to a fixed offset derived from the monitor id, so monitors created
        // together do not all come due in the same tick; one that is out of phase moves into it with one shorter interval.
        .set({
          runGeneration: sql`${schema.monitor.runGeneration} + 1`,
          nextCheckAt: sql`case when ${schema.monitor.type} <> 'heartbeat' and ${schema.monitor.intervalSec} > 60
            then ((cast((${clock} / 1000 - ${phaseSec}) / ${schema.monitor.intervalSec} as integer) + 1) * ${schema.monitor.intervalSec} + ${phaseSec}) * 1000
            when ${schema.monitor.nextCheckAt} + ${schema.monitor.intervalSec} * 1000 > ${clock} then ${schema.monitor.nextCheckAt} + ${schema.monitor.intervalSec} * 1000 else ${clock} + ${schema.monitor.intervalSec} * 1000 end`,
        })
        .where(
          inArray(
            schema.monitor.id,
            // Atomic claim: overlapping cron runs (or several workers) never pick up the same monitor. A sub-minute interval
            // is also taken ahead of its time (strictly before the horizon, so a run belongs to exactly one tick).
            sql`(select id from monitor where not paused and (next_check_at <= ${clock}${
              lookaheadSec > 0
                ? sql` or (interval_sec < 60 and type <> 'heartbeat' and next_check_at < ${clock} + (${Math.floor(lookaheadSec)} * 1000))`
                : sql``
            }) order by next_check_at limit ${limit} )`,
          ),
        )
        .returning(),
    async monitorsByIds(ids) {
      return ids.length ? db.select().from(schema.monitor).where(sql`${schema.monitor.id} in (select value from json_each(${JSON.stringify(ids)}))`) : [];
    },
    async beginRuns(runs) {
      // The conditional UPDATE serializes duplicate starts. Generations never move backwards when an interval is shortened.
      const started = await Promise.all(
        runs.map(async ({ id, token, generation }) => {
          if (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0)) throw new Error("Invalid run generation");
          const newer = generation === undefined
            // Legacy messages can finish until this monitor starts using generation-based claims.
            ? and(eq(schema.monitor.lastRunGeneration, 0), or(isNull(schema.monitor.lastRunToken), sql`${schema.monitor.lastRunToken} < ${token.getTime()}`))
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
            .set({ nextCheckAt: sql`${clock}` })
            // the stored time has microseconds, the token (a JS date) milliseconds
            .where(and(eq(schema.monitor.id, id), sql`${schema.monitor.nextCheckAt} = ${token.getTime()}`)),
        ),
      );
    },
    recordObservation: (m, result, options) => recordObservation(db, m, result, options),
    recordHeartbeatObservation: (m) => recordHeartbeatObservation(db, m),
    timeCoverage: (orgId, monitorId, scope, days, now) => timeCoverage(db, orgId, monitorId, scope, days, now),
    async acceptDomainExpiry(snapshot, expiry) {
      // Conditional UPDATE is atomic with target/threshold edits and their metadata invalidation.
      const rows = await db.update(schema.monitor).set({ domainExpiry: expiry }).where(and(
        eq(schema.monitor.id, snapshot.id), eq(schema.monitor.type, "domain"), eq(schema.monitor.paused, false),
        eq(schema.monitor.target, snapshot.target), eq(schema.monitor.domainExpiryWarnDays, snapshot.domainExpiryWarnDays ?? 30),
      )).returning({ id: schema.monitor.id });
      return rows.length === 1;
    },
    async rotateMcpRefreshToken(snapshot, oldToken, newToken) {
      if (!newToken || newToken.length > 16384) return false;
      const rows = await db.update(schema.monitor).set({
        mcpConfig: sql`json_set(${schema.monitor.mcpConfig}, '$.oauth.refreshToken', ${newToken})`,
      }).where(and(eq(schema.monitor.id, snapshot.id), eq(schema.monitor.type, "mcp"),
        eq(schema.monitor.coverageRevision, snapshot.coverageRevision ?? 0),
        sql`json_extract(${schema.monitor.mcpConfig}, '$.oauth.refreshToken') = ${oldToken}`)).returning({ id: schema.monitor.id });
      return rows.length === 1;
    },
    async renewMcpAlertLease(id, leaseToken) {
      const rows = await db.update(schema.mcpAlertOutbox).set({ leaseUntil: sql`${clock} + 180000` }).where(and(eq(schema.mcpAlertOutbox.id, id),
        eq(schema.mcpAlertOutbox.status, "leased"), eq(schema.mcpAlertOutbox.leaseToken, leaseToken), gt(schema.mcpAlertOutbox.leaseUntil, sql`${clock}`))).returning({ id: schema.mcpAlertOutbox.id });
      return rows.length === 1;
    },
    async settleMcpAlertQuota(id, leaseToken, decision) {
      const rows = await db.update(schema.mcpAlertOutbox).set({ quotaDecision: decision }).where(and(eq(schema.mcpAlertOutbox.id, id),
        eq(schema.mcpAlertOutbox.status, "leased"), eq(schema.mcpAlertOutbox.leaseToken, leaseToken),
        gt(schema.mcpAlertOutbox.leaseUntil, sql`${clock}`), isNull(schema.mcpAlertOutbox.quotaDecision))).returning({ id: schema.mcpAlertOutbox.id });
      return rows.length === 1;
    },
    async markMcpAlertQuota(id, leaseToken) {
      const rows = await db.update(schema.mcpAlertOutbox).set({ quotaAttempted: true }).where(and(eq(schema.mcpAlertOutbox.id, id),
        eq(schema.mcpAlertOutbox.status, "leased"), eq(schema.mcpAlertOutbox.leaseToken, leaseToken), gt(schema.mcpAlertOutbox.leaseUntil, sql`${clock}`))).returning({ id: schema.mcpAlertOutbox.id });
      return rows.length === 1;
    },
    async setMonitorState(id, state) {
      // a changed status starts a new streak
      const changed = state.status ? { statusChangedAt: sql`case when ${schema.monitor.status} is not ${state.status} then ${clock} else ${schema.monitor.statusChangedAt} end` } : {};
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
            // a window belongs to one project (null = the whole workspace); it never reaches another project's monitors
            eq(schema.maintenanceWindow.projectId, m.projectId),
            lte(schema.maintenanceWindow.startsAt, now),
            gte(schema.maintenanceWindow.endsAt, now),
            or(sql`json_array_length(${schema.maintenanceWindow.monitorIds}) = 0`, sql`${m.id} in (select value from json_each(${schema.maintenanceWindow.monitorIds}))`),
          ),
        )
        .limit(1);
      return !!w;
    },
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
          await db.delete(schema.idempotencyKey).where(and(eq(schema.idempotencyKey.id, existing.id), eq(schema.idempotencyKey.state, existing.state), eq(schema.idempotencyKey.createdAt, existing.createdAt)));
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
    async claimPeriodicWork(key, o) {
      // count 1 holds the lease deadline, count 0 holds the last successful finish.
      const rows = await db.all(sql`
        insert into rate_limit (key, window_start, count) values (${key}, ${clock} + ${o.leaseSec * 1000}, 1)
        on conflict (key) do update set window_start = excluded.window_start, count = 1
        where (rate_limit.count = 0 and rate_limit.window_start <= ${clock} - ${o.windowSec * 1000})
           or (rate_limit.count = 1 and rate_limit.window_start <= ${clock})
        returning key`);
      return rows.length > 0;
    },
    async finishPeriodicWork(key, ok) {
      await db.run(sql`update rate_limit set count = 0, window_start = ${ok ? clock : 0} where key = ${key}`);
    },
    async withinLimit(key, limit, windowSec) {
      const t = schema.rateLimit;
      const expired = sql`${t.windowStart} < ${clock} - (${windowSec} * 1000)`;
      const [row] = await db
        .insert(t)
        .values({ key, count: 1 })
        .onConflictDoUpdate({
          target: t.key,
          set: {
            count: sql`case when ${expired} then 1 else ${t.count} + 1 end`,
            windowStart: sql`case when ${expired} then ${clock} else ${t.windowStart} end`,
          },
        })
        .returning({ count: t.count });
      // opportunistic cleanup keeps the table small without a separate job
      if (Math.random() < 0.01) await db.delete(t).where(sql`${t.windowStart} < ${clock} - 86400000`).catch(() => {});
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
      const [updates, monitor, assignee, checks] = await Promise.all([
        db.select().from(schema.incidentUpdate).where(eq(schema.incidentUpdate.incidentId, inc.id)).orderBy(asc(schema.incidentUpdate.createdAt)),
        inc.monitorId
          ? db.select({ id: schema.monitor.id, name: schema.monitor.name, status: schema.monitor.status, target: schema.monitor.target, type: schema.monitor.type })
              .from(schema.monitor).where(eq(schema.monitor.id, inc.monitorId)).then((r) => r[0] ?? null)
          : null,
        inc.assigneeId
          ? db.select({ name: schema.user.name, email: schema.user.email }).from(schema.user).where(eq(schema.user.id, inc.assigneeId)).then((r) => r[0] ?? null)
          : null,
        inc.monitorId
          ? db.select({ id: schema.checkResult.id, ok: schema.checkResult.ok, statusCode: schema.checkResult.statusCode, latencyMs: schema.checkResult.latencyMs, error: schema.checkResult.error, checkedAt: schema.checkResult.checkedAt, falseAlarm: sql<boolean>`${schema.checkResult.falseAlarmIncidentId} is not null`.mapWith(Boolean) })
              .from(schema.checkResult)
              // the checks a person corrected stay listed, flagged, so the false alarm can be reviewed
              .where(and(eq(schema.checkResult.monitorId, inc.monitorId), or(eq(schema.checkResult.ok, false), eq(schema.checkResult.falseAlarmIncidentId, inc.id)), gte(schema.checkResult.checkedAt, inc.startedAt), inc.resolvedAt ? lte(schema.checkResult.checkedAt, inc.resolvedAt) : undefined))
              .orderBy(desc(schema.checkResult.checkedAt)).limit(8)
          : [],
      ]);
      return { incident: inc, updates, monitor, assignee, checks };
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
    async outageHandledByPerson(monitorId) {
      // The current failing streak started after the last passing run and after the monitor's last status change (a region that
      // fails for good means no run ever passes, so the status change is what keeps an old resolve from counting forever).
      const res = await db.all(sql`
        select exists (
          select 1 from incident i
          where i.monitor_id = ${monitorId} and not (i.auto and i.severity = 'minor') and i.resolved_at is not null
            -- a run passed when none of its region rows failed (the rows of one run share a timestamp)
            and i.resolved_at > coalesce((select max(c.checked_at) from check_result c where c.monitor_id = ${monitorId} and c.ok
              and not exists (select 1 from check_result f where f.monitor_id = c.monitor_id and f.checked_at = c.checked_at and not f.ok)), 0)
            and i.resolved_at > coalesce((select m.status_changed_at from monitor m where m.id = ${monitorId}), 0)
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
    listChannels: (orgId, projectId) =>
      // the project's own channels plus the workspace-wide ones (no project)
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
        .where(and(eq(schema.alertChannel.organizationId, orgId), or(Array.isArray(projectId) ? inArray(schema.alertChannel.projectId, projectId) : eq(schema.alertChannel.projectId, projectId), isNull(schema.alertChannel.projectId)), eq(schema.alertChannel.autoEnable, true), eq(schema.alertChannel.enabled, true)));
      return rows.map((r) => r.id);
    },
    monitorsUsingChannel: (orgId, channelId, scope) =>
      db
        .select({ id: schema.monitor.id, name: schema.monitor.name })
        .from(schema.monitor)
        .where(and(eq(schema.monitor.organizationId, orgId), inScope(scope, schema.monitor.projectId), sql`exists (select 1 from json_each(${schema.monitor.channelIds}) where value = ${channelId})`)),
    serversUsingChannel: (orgId, channelId, scope) =>
      db
        .selectDistinct({ id: schema.server.id, name: schema.server.name })
        .from(schema.server)
        .innerJoin(schema.serverAlertRule, eq(schema.serverAlertRule.serverId, schema.server.id))
        .where(and(eq(schema.server.organizationId, orgId), inScope(scope, schema.server.projectId), sql`exists (select 1 from json_each(${schema.serverAlertRule.channelIds}) where value = ${channelId})`)),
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
      await batch(db, values.map(value => insertWhere(schema.alertDelivery, value))).catch((e) => console.error("alert log write failed", e));
    },
    async queueDeliveries(list) {
      if (!list.length) return [];
      try {
        const values = list.map(r => insertWhere(schema.alertDelivery, { ...r, ok: false, status: "pending", attempts: 0 }));
        return (await batch(db, values)).flatMap(rows => decode(schema.alertDelivery, rows)) as AlertDelivery[];
      } catch (e) {
        console.error("alert log write failed", e);
        return [];
      }
    },
    async claimDelivery(id) {
      const t = schema.alertDelivery;
      // a row that waits for a retry is claimable only once its time has come
      const [row] = await db
        .update(t)
        .set({ status: "sending", claimedAt: sql`${clock}` })
        .where(and(eq(t.id, id), eq(t.status, "pending"), or(isNull(t.nextAttemptAt), lte(t.nextAttemptAt, sql`${clock}`))))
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
          nextAttemptAt: again ? sql`${clock} + (${r.retryInSec} * 1000)` : null,
        })
        .where(and(eq(t.id, id), eq(t.status, "sending")));
    },
    async claimRetries(limit) {
      const t = schema.alertDelivery;
      // rows from before delivery states existed count as pending when they failed and wait for a retry
      const due = sql`(${t.status} = 'pending' or (${t.status} is null and ${t.ok} = false)) and ${t.nextAttemptAt} <= ${clock} and ${notMcpOutbox}`;
      const claimed = await db
        .update(t)
        .set({ status: "sending", claimedAt: sql`${clock}`, nextAttemptAt: null })
        .where(inArray(t.id, sql`(select id from alert_delivery where ${due} order by next_attempt_at limit ${limit} )`))
        .returning();
      const out: DeliveryRetry[] = [];
      const send = async (retry: Omit<DeliveryRetry, "channel">, channel: typeof schema.alertChannel.$inferSelect | undefined, gone = false) => {
        if (!gone && channel?.enabled) { out.push({ ...retry, channel }); return; }
        // nothing left to deliver: say why instead of leaving the row hanging
        const why = gone ? "skipped: the incident or monitor was removed" : !channel ? "skipped: the channel was removed" : "skipped: channel disabled";
        await db.update(t).set({ status: "skipped", ok: false, statusMessage: why, error: why }).where(and(eq(t.id, retry.delivery.id), eq(t.status, "sending")));
      };
      for (const delivery of claimed as AlertDelivery[]) {
        const [channel] = delivery.channelId ? await db.select().from(schema.alertChannel).where(eq(schema.alertChannel.id, delivery.channelId)) : [];
        if (delivery.kind === "incident.group" || delivery.kind === "incident.group.recovered") {
          await send({ delivery, incident: null, monitor: null }, channel);
          continue;
        }
        const [incident] = delivery.incidentId ? await db.select().from(schema.incident).where(eq(schema.incident.id, delivery.incidentId)) : [];
        const [monitor] = incident?.monitorId ? await db.select().from(schema.monitor).where(eq(schema.monitor.id, incident.monitorId)) : [];
        if (incident && !incident.monitorId && incident.auto && incident.evaluationNote?.startsWith("inbound:")) {
          const [inbound] = await db.select().from(schema.inboundAlert)
            .where(and(eq(schema.inboundAlert.organizationId, incident.organizationId), eq(schema.inboundAlert.incidentId, incident.id))).limit(1);
          await send({ delivery, incident, monitor: null, inbound: inbound ?? null }, channel);
        } else await send({ delivery, incident: incident ?? null, monitor: monitor ?? null }, channel, !incident || !monitor);
      }
      return out;
    },
    async pendingHousekeeping() {
      // Supersets of what the claim queries below select, each answered from an index, so an idle tick costs one round trip.
      const [row] = await db.all<{ mcp_alerts: boolean; deliveries: boolean; follow_ups: boolean; inventories: boolean; alert_groups: boolean }>(sql`select
        exists (select 1 from mcp_alert_outbox where status in ('pending', 'leased')) as mcp_alerts,
        exists (select 1 from alert_delivery where status in ('pending', 'sending'))
          or exists (select 1 from alert_delivery where status is null and ok = false and next_attempt_at <= ${clock}) as deliveries,
        exists (select 1 from incident where resolved_at is null and acknowledged_at is null
          and (next_reminder_at <= ${clock} or next_escalation_at <= ${clock})) as follow_ups,
        exists (select 1 from monitor_inventory where refresh_enabled = 1
          and (next_refresh_at is null or next_refresh_at <= ${clock})) as inventories,
        exists (select 1 from alert_group where ${alertGroupDue}) as alert_groups`);
      return { mcpAlerts: !!row.mcp_alerts, deliveries: !!row.deliveries, followUps: !!row.follow_ups, inventories: !!row.inventories, alertGroups: !!row.alert_groups };
    },
    async sweepStuckDeliveries(o) {
      const t = schema.alertDelivery;
      // an interrupted attempt counts as an attempt: after the last one the row is failed for good
      const gaveUp = await db
        .update(t)
        .set({ status: "failed", ok: false, attempts: sql`${t.attempts} + 1`, error: "The worker stopped before the alert was confirmed", statusMessage: "failed: the worker stopped before the alert was confirmed" })
        .where(and(eq(t.status, "sending"), lt(t.claimedAt, sql`${clock} - (${o.stuckSec} * 1000)`), sql`${t.attempts} + 1 >= ${o.maxAttempts}`))
        .returning({ id: t.id });
      const back = await db
        .update(t)
        .set({ status: "pending", attempts: sql`${t.attempts} + 1`, nextAttemptAt: sql`${clock}`, statusMessage: "retrying: the worker stopped before the alert was confirmed" })
        .where(and(eq(t.status, "sending"), lt(t.claimedAt, sql`${clock} - (${o.stuckSec} * 1000)`)))
        .returning({ id: t.id });
      // rows queued but never claimed (the dispatcher died in between) become retries too
      const orphans = await db
        .update(t)
        .set({ nextAttemptAt: sql`${clock}` })
        .where(and(eq(t.status, "pending"), isNull(t.nextAttemptAt), lt(t.createdAt, sql`${clock} - (${o.stuckSec} * 1000)`), notMcpOutbox))
        .returning({ id: t.id });
      return gaveUp.length + back.length + orphans.length;
    },
    async incidentDeliveries(orgId, incidentId, scope) {
      const t = schema.alertDelivery;
      // a grouped summary has no incident of its own: it lists the ones it covered, none older than the incident
      return await db.select(getTableColumns(t)).from(t)
        .innerJoin(schema.incident, and(eq(schema.incident.id, incidentId), eq(schema.incident.organizationId, orgId), inScope(scope, schema.incident.projectId)))
        .where(and(eq(t.organizationId, orgId), or(eq(t.incidentId, incidentId),
          and(gte(t.createdAt, schema.incident.startedAt), inArray(t.kind, ["incident.group", "incident.group.recovered"]),
            sql`exists (select 1 from json_each(${t.groupedIncidents}) where json_extract(value, '$.id') = ${incidentId})`))))
        .orderBy(asc(t.createdAt)) as AlertDelivery[];
    },
    async openIncidentIds(orgId, ids) {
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
          and w.starts_at <= ${clock} and w.ends_at >= ${clock}
          and (json_array_length(w.monitor_ids) = 0 or ${schema.monitor.id} in (select value from json_each(w.monitor_ids)))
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
            .where(and(lte(i.nextReminderAt, sql`${clock}`), isNull(i.acknowledgedAt), isNull(i.resolvedAt), sql`not ${underMaintenance}`, seen.length ? notInArray(i.id, seen) : undefined))
            .orderBy(asc(i.nextReminderAt))
            .limit(pageSize);
          for (const c of candidates) {
            if (out.length >= limit) break;
            seen.push(c.incident.id);
            if (skip) {
              if (!skipped.has(c.monitor.id)) {
                // a failing check of the skip rule must not hold the reminder back: when in doubt, send it
                skipped.set(c.monitor.id, await skip(c.monitor).catch((e) => (console.error("reminder skip check failed, not skipping", e), false)));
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
                  ? { reminderCount: sql`${i.reminderCount} + 1`, nextReminderAt: last ? null : sql`${clock} + (${interval} * 60000)` }
                  : { nextReminderAt: null },
              )
              .where(and(eq(i.id, c.incident.id), eq(i.reminderCount, c.incident.reminderCount), lte(i.nextReminderAt, sql`${clock}`), isNull(i.acknowledgedAt), isNull(i.resolvedAt)))
              .returning();
            // repeats switched off since the incident opened: the clock is simply cleared
            if (won && interval) out.push({ incident: won, monitor: c.monitor, project: rules, number: won.reminderCount });
          }
          if (candidates.length < pageSize) break;
        }
      } catch (e) {
        // rows already claimed have used up their repeat: hand them back to be sent rather than lose them with the error
        console.error("claiming reminders stopped early", e);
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
        .where(and(lte(i.nextEscalationAt, sql`${clock}`), isNull(i.acknowledgedAt), isNull(i.resolvedAt)))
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
          .where(and(eq(i.id, c.incident.id), eq(i.escalationLevel, c.incident.escalationLevel), lte(i.nextEscalationAt, sql`${clock}`), isNull(i.acknowledgedAt), isNull(i.resolvedAt)))
          .returning();
        // the step list was shortened since: nothing to send, the clock is cleared above
        if (won && step) out.push({ incident: won, monitor: c.monitor, step, level: won.escalationLevel });
      }
      return out;
    },
    async getDefaultAlerting(orgId) {
      const [row] = await db.select().from(schema.workspaceSetting).where(eq(schema.workspaceSetting.organizationId, orgId));
      return row ? pickAlerting(row) : NO_FOLLOW_UPS;
    },
    async saveDefaultAlerting(orgId, v) {
      const set = pickAlerting(v);
      const [rows] = await batch(db, [
        db.insert(schema.workspaceSetting).values({ organizationId: orgId, ...set })
          .onConflictDoUpdate({ target: schema.workspaceSetting.organizationId, set }).returning().getSQL(),
        retireAlertGroups(orgId),
      ]);
      return pickAlerting(decode(schema.workspaceSetting, rows)[0]);
    },
    async getProjectAlerting(orgId, projectId) {
      const [row] = await db.select({ p: schema.project, ws: schema.workspaceSetting }).from(schema.project)
        .leftJoin(schema.workspaceSetting, eq(schema.workspaceSetting.organizationId, schema.project.organizationId))
        .where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, orgId)));
      return row ? { ...alertingOf(row.p, row.ws), custom: row.p.alertingCustom } : null;
    },
    async saveProjectAlerting(orgId, projectId, { custom = true, ...v }) {
      const [rows] = await batch(db, [db.update(schema.project).set(custom ? { ...pickAlerting(v), alertingCustom: true } : { alertingCustom: false })
        .where(and(eq(schema.project.id, projectId), eq(schema.project.organizationId, orgId))).returning({ id: schema.project.id }).getSQL(),
        retireAlertGroups(orgId, projectId)]);
      return rows.length ? this.getProjectAlerting(orgId, projectId) : null;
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
            or(sql`json_array_length(${schema.statusSubscriber.monitorIds}) = 0`, sql`${monitorId} in (select value from json_each(${schema.statusSubscriber.monitorIds}))`),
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
        .orderBy(sql`case when ${schema.maintenanceWindow.endsAt} >= ${clock} then 0 else 1 end`, sql`abs(${schema.maintenanceWindow.startsAt} - ${clock})`)
        .limit(1000),
    async endMaintenance(orgId, id, scope) {
      await db.update(schema.maintenanceWindow).set({ endsAt: sql`${clock}` })
        .where(and(eq(schema.maintenanceWindow.id, id), eq(schema.maintenanceWindow.organizationId, orgId), inScope(scope, schema.maintenanceWindow.projectId), lte(schema.maintenanceWindow.startsAt, sql`${clock}`), gte(schema.maintenanceWindow.endsAt, sql`${clock}`)));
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
      const page = db.select({ id: schema.statusPage.id }).from(schema.statusPage)
        .where(and(eq(schema.statusPage.id, pageId), eq(schema.statusPage.organizationId, orgId), inScope(scope, schema.statusPage.projectId)));
      const allowed = await repo.ownedMonitorIds(orgId, comps.map(x => x.monitorId), scope);
      const ok = new Set(allowed);
      const list = comps.filter(x => ok.has(x.monitorId)).map((x, position) => ({ statusPageId: pageId, monitorId: x.monitorId, position, groupName: x.groupName ?? "" }));
      const [visible] = await batch(db, [
        page.getSQL(),
        db.delete(schema.statusPageComponent).where(inArray(schema.statusPageComponent.statusPageId, page)).getSQL(),
        ...list.map(value => insertWhere(schema.statusPageComponent, value, sql`exists (${page.getSQL()})`)),
      ]);
      return visible.length > 0;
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
    async pageIncidents(page, o) {
      const list = await db
        .select()
        .from(schema.incident)
        .where(
          and(
            pageScope(page.organizationId, page.projectId, await pageMonitorIds(page.id)),
            o.before ? lt(schema.incident.startedAt, o.before) : undefined,
            // open at some point in [from, to): started before its end and not resolved before its start
            isNull(schema.incident.falseAlarmAt),
            o.overlapping ? and(lt(schema.incident.startedAt, o.overlapping.to), or(isNull(schema.incident.resolvedAt), gte(schema.incident.resolvedAt, o.overlapping.from))) : undefined,
          ),
        )
        .orderBy(desc(schema.incident.startedAt))
        .limit(o.limit);
      return withUpdates(list);
    },
    async subscriberCount(pageId) {
      const [r] = await db.select({ n: sql<number>`count(*)` }).from(schema.statusSubscriber).where(eq(schema.statusSubscriber.statusPageId, pageId));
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
      return db
        .select()
        .from(schema.maintenanceWindow)
        .where(
          and(
            eq(schema.maintenanceWindow.organizationId, page.organizationId),
            eq(schema.maintenanceWindow.projectId, page.projectId),
            o.since ? gte(schema.maintenanceWindow.endsAt, o.since) : undefined,
            ids.length
              ? or(sql`json_array_length(${schema.maintenanceWindow.monitorIds}) = 0`, sql`exists (select 1 from json_each(${schema.maintenanceWindow.monitorIds}) where value in (select value from json_each(${JSON.stringify(ids)})))`)
              : sql`json_array_length(${schema.maintenanceWindow.monitorIds}) = 0`,
          ),
        )
        .orderBy(sql`case when ${schema.maintenanceWindow.endsAt} >= ${clock} then 0 else 1 end`, sql`abs(${schema.maintenanceWindow.startsAt} - ${clock})`)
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
            sql`${schema.maintenanceWindow.startsAt} <= ${clock} + ${schema.statusPage.maintenanceReminderHours} * 3600000`,
            sql`not exists (select 1 from maintenance_reminder r where r.maintenance_id = ${schema.maintenanceWindow.id} and r.status_page_id = ${schema.statusPage.id})`,
            // nobody to remind: leave the window unclaimed, so a subscriber who joins later still hears about it. Tested here, not
            // after the limit, so windows nobody follows cannot crowd out ones somebody does.
            sql`exists (
              select 1 from status_subscriber s
              where s.status_page_id = ${schema.statusPage.id} and s.confirmed_at is not null
                and (json_array_length(s.monitor_ids) = 0 or exists (
                  select 1 from status_page_component c
                  where c.status_page_id = ${schema.statusPage.id} and c.visible and c.monitor_id in (select value from json_each(s.monitor_ids))
                    and (json_array_length(${schema.maintenanceWindow.monitorIds}) = 0 or c.monitor_id in (select value from json_each(${schema.maintenanceWindow.monitorIds})))
                ))
            )`,
            or(
              sql`json_array_length(${schema.maintenanceWindow.monitorIds}) = 0`,
              sql`exists (select 1 from status_page_component c where c.status_page_id = ${schema.statusPage.id} and c.visible and c.monitor_id in (select value from json_each(${schema.maintenanceWindow.monitorIds})))`,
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
        db.all(sql`update workspace_setting set last_report_month = ${month}
          where organization_id in (select organization_id from workspace_setting where monthly_report and last_report_month is not ${month} limit ${limit} )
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
          .select({ monitorId: schema.checkRollup.monitorId, total: sql<number>`sum(${schema.checkRollup.total})`, ok: sql<number>`sum(${schema.checkRollup.ok})` })
          .from(schema.checkRollup)
          .where(and(sql`${schema.checkRollup.monitorId} in (select value from json_each(${JSON.stringify(ids)}))`, gte(schema.checkRollup.bucket, from), lt(schema.checkRollup.bucket, to)))
          .groupBy(schema.checkRollup.monitorId),
        db
          .select()
          .from(schema.incident)
          .where(and(sql`${schema.incident.monitorId} in (select value from json_each(${JSON.stringify(ids)}))`, isNull(schema.incident.falseAlarmAt), lt(schema.incident.startedAt, to), or(isNull(schema.incident.resolvedAt), gte(schema.incident.resolvedAt, from)))),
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
  } satisfies Pick<Repo, "isMember" | "hasPendingInvitation" | "memberRole" | "anyWorkspaceOf" | "hasOAuthConsent" | "ensureOAuthResource" | "workspacesOf" | "organization" | "userProfile" | "setUserLocale" | "localeByEmail" | "ownerLocale" | "exportAccount" | "counts" | "activeMonitorCount" | "ownedWorkspaces" | "deleteWorkspaces" | "createPersonalWorkspace" | "preferredWorkspace" | "listProjects" | "countProjects" | "projectOverview" | "createProject" | "renameProject" | "deleteProject" | "resolveProject" | "exportMonitors" | "getMonitor" | "createMonitor" | "ownedMonitorIds" | "monitorByHeartbeatToken" | "recordRecoveryProgress" | "claimDue" | "monitorsByIds" | "beginRuns" | "releaseClaims" | "recordObservation" | "recordHeartbeatObservation" | "timeCoverage" | "acceptDomainExpiry" | "rotateMcpRefreshToken" | "renewMcpAlertLease" | "settleMcpAlertQuota" | "markMcpAlertQuota" | "setMonitorState" | "underMaintenance" | "claimPeriodicWork" | "finishPeriodicWork" | "claimIdempotencyKey" | "completeIdempotencyKey" | "releaseIdempotencyKey" | "withinLimit" | "listIncidents" | "incidentVisible" | "incidentDetail" | "updateIncidentWriteUp" | "acknowledgeIncident" | "hasOpenIncident" | "hadIncidentSince" | "outageHandledByPerson" | "openIncidents" | "listChannels" | "getChannel" | "createChannel" | "updateChannel" | "deleteChannel" | "autoEnabledChannelIds" | "monitorsUsingChannel" | "serversUsingChannel" | "upsertPushDevice" | "listPushDevices" | "deletePushDevice" | "pushDevicesForOrganization" | "deletePushDeviceByToken" | "managedOrgsWithoutPushChannel" | "channelsToAlert" | "channelsByIds" | "logDeliveries" | "queueDeliveries" | "claimDelivery" | "markDeliveryEmailQuotaAttempt" | "finishDelivery" | "claimRetries" | "pendingHousekeeping" | "sweepStuckDeliveries" | "incidentDeliveries" | "openIncidentIds" | "rewriteGroupDelivery" | "scheduleFollowUps" | "claimReminders" | "claimEscalations" | "getDefaultAlerting" | "saveDefaultAlerting" | "getProjectAlerting" | "saveProjectAlerting" | "listDeliveries" | "subscribersFor" | "getSettings" | "saveSettings" | "listMaintenance" | "endMaintenance" | "deleteMaintenance" | "listStatusPages" | "getStatusPage" | "slugTaken" | "createStatusPage" | "updateStatusPage" | "deleteStatusPage" | "pageComponents" | "setPageComponents" | "listSubscribers" | "deleteSubscriber" | "statusPageBySlug" | "pageIncidents" | "subscriberCount" | "addSubscriber" | "pageMaintenance" | "claimMaintenanceReminders" | "releaseMaintenanceReminder" | "claimMonthlyReports" | "monthlyReport" | "ownerContacts" | "confirmSubscriber" | "removeSubscriber">;
  return repo;
}
