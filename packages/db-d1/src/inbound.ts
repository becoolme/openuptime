import type { AlertDelivery, InboundAlert, InboundAlertTransition, Repo, Scope } from "@openuptime/repo";
import { and, desc, eq, gte, isNull, lte, sql, type SQL } from "drizzle-orm";
import { type Db, assertion, batch, clearAssertion, clock, decode, inArray, insertWhere, isConflict, uuidFromHex } from "./client";
import * as schema from "./schema";

const S = schema.inboundIntegration;
const A = schema.inboundAlert;
const I = schema.incident;
const ATTEMPTS = 12;
type Incident = typeof I.$inferSelect;
type InboundRepo = Pick<Repo, "listInboundIntegrations" | "getInboundIntegration" | "inboundIntegrationByTokenHash" | "createInboundIntegration" | "updateInboundIntegration"
  | "revokeInboundIntegration" | "deleteInboundIntegration" | "inboundUsingChannel" | "inboundSourcesOf" | "touchInboundIntegration" | "listInboundAlerts"
  | "recordInboundAlert" | "inboundIntegrationDeliveries" | "projectUnderMaintenance">;

const hasChannel = (column: SQL | typeof S.channelIds, channelId: string) => sql`exists (select 1 from json_each(${column}) where value = ${channelId})`;

/** A source that can no longer report a recovery must not leave its incidents open, or its alerts in a group's summaries. */
function closeInboundAlerts(integrationId: string, body: string): SQL[] {
  const incidents = sql`(select incident_id from inbound_alert where integration_id = ${integrationId} and incident_id is not null)`;
  return [
    sql`update inbound_alert set state = 'resolved', ends_at = ${clock}, opening_suppressed = 0, updated_at = ${clock} where integration_id = ${integrationId} and state = 'firing'`,
    // the group's next flush closes it when nothing is left
    sql`update alert_group set next_update_at = coalesce(next_update_at, ${clock}), updated_at = ${clock}
      where status = 'active' and id in (select group_id from alert_group_member where incident_id in ${incidents})`,
    sql`update alert_group_member set active = 0, notified_active = 0, updated_at = ${clock} where incident_id in ${incidents}`,
    sql`insert into incident_update (id, incident_id, status, body, visibility, by_person)
      select ${uuidFromHex}, id, 'resolved', ${body}, 'internal', 0
      from (select id, hex(randomblob(16)) as h from incident where id in ${incidents} and resolved_at is null)`,
    sql`update incident set status = 'resolved', resolved_at = ${clock}, next_reminder_at = null, next_escalation_at = null
      where id in ${incidents} and resolved_at is null`,
  ];
}

export function inboundRepo(db: Db): InboundRepo {
  const visible = (orgId: string, id: string, scope: Scope) => and(eq(S.id, id), eq(S.organizationId, orgId), scope ? inArray(S.projectId, scope) : undefined);

  return {
    async listInboundIntegrations(orgId, projectId) {
      return db.select().from(S).where(and(eq(S.organizationId, orgId), inArray(S.projectId, ([] as string[]).concat(projectId)))).orderBy(desc(S.createdAt));
    },
    async getInboundIntegration(orgId, id, scope) {
      return (await db.select().from(S).where(visible(orgId, id, scope)))[0] ?? null;
    },
    async inboundIntegrationByTokenHash(tokenHash) {
      return (await db.select().from(S).where(eq(S.tokenHash, tokenHash)))[0] ?? null;
    },
    async createInboundIntegration(orgId, projectId, input) {
      return (await db.insert(S).values({ ...input, organizationId: orgId, projectId }).returning())[0];
    },
    async updateInboundIntegration(orgId, id, scope, patch) {
      return (await db.update(S).set({ ...patch, updatedAt: new Date() }).where(visible(orgId, id, scope)).returning())[0] ?? null;
    },
    async revokeInboundIntegration(orgId, id, scope) {
      if (!await this.getInboundIntegration(orgId, id, scope)) return null;
      const [rows] = await batch(db, [
        db.update(S).set({ revokedAt: sql`coalesce(${S.revokedAt}, ${clock})`, updatedAt: new Date() }).where(visible(orgId, id, scope)).returning().getSQL(),
        ...closeInboundAlerts(id, "The inbound alert source was revoked."),
      ]);
      return decode(S, rows)[0] ?? null;
    },
    async deleteInboundIntegration(orgId, id, scope) {
      if (!await this.getInboundIntegration(orgId, id, scope)) return false;
      await batch(db, [...closeInboundAlerts(id, "The inbound alert source was deleted."), db.delete(S).where(eq(S.id, id)).getSQL()]);
      return true;
    },
    async inboundUsingChannel(orgId, channelId, scope) {
      return db.select({ id: S.id, name: S.name }).from(S)
        .where(and(eq(S.organizationId, orgId), isNull(S.revokedAt), hasChannel(S.channelIds, channelId), scope ? inArray(S.projectId, scope) : undefined));
    },
    async inboundSourcesOf(orgId, incidentIds) {
      if (!incidentIds.length) return [];
      const rows = await db.select({ incidentId: A.incidentId, enabled: S.enabled, revokedAt: S.revokedAt, channelIds: S.channelIds })
        .from(A).innerJoin(S, eq(S.id, A.integrationId)).where(and(eq(A.organizationId, orgId), inArray(A.incidentId, incidentIds)));
      return rows.map((r) => ({ incidentId: r.incidentId!, active: r.enabled && !r.revokedAt, channelIds: r.channelIds }));
    },
    async touchInboundIntegration(id, at) {
      await db.update(S).set({ lastEventAt: at }).where(eq(S.id, id));
    },
    async listInboundAlerts(orgId, integrationId, scope) {
      return db.select().from(A).where(and(eq(A.organizationId, orgId), eq(A.integrationId, integrationId), scope ? inArray(A.projectId, scope) : undefined))
        .orderBy(desc(A.updatedAt), desc(A.identity)).limit(500);
    },

    async recordInboundAlert(integration, alert, { suppressed }) {
      const identity = sql`integration_id = ${integration.id} and identity = ${alert.identity}`;
      const state = sql`(select json_array(id, state, starts_at, ends_at, summary, labels, last_event_at, incident_id, opening_suppressed) from inbound_alert where ${identity})`;

      const attempt = async (): Promise<InboundAlertTransition | null> => {
        const [sources, states, alerts, incidents] = await batch(db, [
          sql`select revoked_at from inbound_integration where id = ${integration.id}`,
          sql`select ${state} as state`,
          sql`select * from inbound_alert where ${identity}`,
          sql`select * from incident where id = (select incident_id from inbound_alert where ${identity}) and organization_id = ${integration.organizationId} and resolved_at is null`,
        ]);
        // Revoking or deleting the source closes what it left open: nothing may open after that.
        if (!sources[0] || sources[0].revoked_at != null) return null;
        const existing = decode(A, alerts)[0] as InboundAlert | undefined;
        const now = new Date();
        const content = { summary: alert.summary, labels: alert.labels, lastEventAt: alert.eventAt, updatedAt: now };
        /** Applies only to the state that was read, so of two concurrent events for one identity the second is decided again. */
        const apply = async (values: Partial<typeof A.$inferInsert>, before: SQL[] = [], after: SQL[] = []) => {
          const row = existing ? db.update(A).set({ ...content, ...values }).where(eq(A.id, existing.id)).returning().getSQL()
            : insertWhere(A, { ...content, state: alert.state, startsAt: alert.startsAt, ...values, organizationId: integration.organizationId,
              projectId: integration.projectId, integrationId: integration.id, source: integration.source, identity: alert.identity });
          const written = await batch(db, [
            assertion(sql`exists (select 1 from inbound_integration where id = ${integration.id} and revoked_at is null) and ${state} is ${states[0].state}`),
            ...before, row, ...after, clearAssertion]);
          return { row: decode(A, written[1 + before.length])[0] as InboundAlert, before: written.slice(1), after: written.slice(2 + before.length) };
        };
        const ignored = (reason: string): InboundAlertTransition => ({ action: "ignored", reason, alert: existing!, incident: null, notify: null });
        const open = async (): Promise<InboundAlertTransition> => {
          const id = crypto.randomUUID();
          const title = alert.summary || `${integration.source} alert`;
          const { row, before } = await apply({ state: "firing", startsAt: alert.startsAt, endsAt: null, incidentId: id, openingSuppressed: suppressed }, [
            insertWhere(I, { id, organizationId: integration.organizationId, monitorId: null, projectId: integration.projectId,
              number: sql`(select incident_seq + 1 from project where id = ${integration.projectId})`, title, severity: "major", auto: true,
              evaluationNote: `inbound:${integration.source}`, startedAt: alert.startsAt }),
            sql`update project set incident_seq = incident_seq + 1 where id = ${integration.projectId}`,
            insertWhere(schema.incidentUpdate, { incidentId: id, status: "investigating", body: title, visibility: "internal", byPerson: false }),
          ]);
          return { action: "opened", alert: row, incident: decode(I, before[0])[0], notify: "opened" };
        };

        if (!existing) {
          if (alert.state === "firing") return open();
          const { row } = await apply({ endsAt: alert.endsAt ?? alert.eventAt, incidentId: null });
          return { action: "ignored", reason: "resolved without a prior firing", alert: row, incident: null, notify: null };
        }
        if (existing.state === "firing") {
          if (alert.state === "firing") {
            if (alert.startsAt < existing.startsAt) return ignored("older than the current firing");
            // The window that held the opening back is over and the source still reports it: this repeat sends the alert.
            const pending: Incident | null = existing.openingSuppressed && !suppressed ? decode(I, incidents)[0] ?? null : null;
            const late = pending
              ? { reason: "first notification after maintenance", incident: pending, notify: "opened" as const }
              : { incident: null, notify: null };
            const sentNow = pending ? { openingSuppressed: false } : {};
            if (alert.startsAt.getTime() === existing.startsAt.getTime()) {
              // A repeat of the active alert may carry updated annotations or labels: keep the row fresh without paging again.
              const oldLabels = existing.labels ?? {};
              const sameLabels = Object.keys(oldLabels).length === Object.keys(alert.labels).length
                && Object.entries(alert.labels).every(([k, v]) => oldLabels[k] === v);
              if (!pending && alert.summary === existing.summary && sameLabels) return { action: "duplicate", alert: existing, incident: null, notify: null };
              return { action: "duplicate", alert: (await apply(sentNow)).row, ...late };
            }
            const { row } = await apply({ startsAt: alert.startsAt, ...sentNow });
            return { action: "duplicate", reason: "newer start for an already firing alert", alert: row, ...late };
          }
          const resolvedAt = alert.endsAt ?? alert.eventAt;
          if (alert.startsAt < existing.startsAt || resolvedAt < existing.startsAt) return ignored("stale resolution for an older occurrence");
          const { row, after } = await apply({ state: "resolved", endsAt: resolvedAt, openingSuppressed: false }, [], existing.incidentId ? [
            db.update(I).set({ status: "resolved", resolvedAt, nextReminderAt: null, nextEscalationAt: null })
              .where(and(eq(I.id, existing.incidentId), eq(I.organizationId, integration.organizationId), isNull(I.resolvedAt))).returning().getSQL(),
            insertWhere(schema.incidentUpdate, { incidentId: existing.incidentId, status: "resolved", body: alert.summary || `${integration.source} alert recovered`,
              visibility: "internal", byPerson: false }, sql`changes() > 0`),
          ] : []);
          const incident = existing.incidentId ? decode(I, after[0])[0] ?? null : null;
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
          if (alert.startsAt < existing.startsAt || alert.eventAt <= resolvedAt) return { action: "duplicate", alert: existing, incident: null, notify: null };
          const { row } = await apply({ startsAt: alert.startsAt, endsAt: alert.eventAt, incidentId: alert.startsAt > resolvedAt ? null : existing.incidentId });
          return { action: "ignored", reason: "recovery without an active firing", alert: row, incident: null, notify: null };
        }
        if (alert.startsAt <= resolvedAt) return ignored("older event cannot reopen a resolved alert");
        return open();
      };

      for (let n = 1; ; n++) {
        try { return await attempt(); } catch (error) {
          if (!isConflict(error) || n >= ATTEMPTS) throw error;
          await new Promise((resolve) => setTimeout(resolve, 2 + Math.floor(Math.random() * 20)));
        }
      }
    },

    async inboundIntegrationDeliveries(orgId, integrationId, scope, limit) {
      const t = schema.alertDelivery;
      const mine = sql`a.organization_id = ${orgId} and a.integration_id = ${integrationId} ${scope ? sql`and ${inArray(sql`a.project_id`, scope)}` : sql``}`;
      return await db.select().from(t)
        .where(and(eq(t.organizationId, orgId), sql`(${t.incidentId} in (select a.incident_id from inbound_alert a where ${mine} and a.incident_id is not null)
          or (${t.kind} in ('incident.group', 'incident.group.recovered') and exists (
            select 1 from json_each(${t.groupedIncidents}) g join inbound_alert a on a.incident_id = json_extract(g.value, '$.id')
            where ${mine} and a.project_id = ${t.projectId})))`))
        .orderBy(desc(t.createdAt)).limit(limit) as AlertDelivery[];
    },
    async projectUnderMaintenance(orgId, projectId) {
      const w = schema.maintenanceWindow;
      const now = new Date();
      const rows = await db.select({ id: w.id }).from(w)
        .where(and(eq(w.organizationId, orgId), eq(w.projectId, projectId), lte(w.startsAt, now), gte(w.endsAt, now), sql`json_array_length(${w.monitorIds}) = 0`)).limit(1);
      return rows.length > 0;
    },
  };
}
