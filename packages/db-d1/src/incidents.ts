import type { Repo, NewIncident, NewIncidentUpdate } from "@openuptime/repo";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type Db, batch, clock, decode, insertWhere } from "./client";
import * as s from "./schema";

export function incidentRepo(db: Db): Pick<Repo, "createIncident" | "openAutoIncident" | "postIncidentUpdate" | "reopenIncident" | "resolveIncident"> {
  async function create(inc: NewIncident, firstUpdate: NewIncidentUpdate | undefined, auto: boolean) {
    const id = crypto.randomUUID();
    const project = sql`coalesce((select project_id from monitor where id = ${inc.monitorId ?? null}), ${inc.projectId ?? null},
      (select id from project where organization_id = ${inc.organizationId} order by created_at, id limit 1))`;
    const [created] = await batch(db, [insertWhere(s.incident, { ...inc, id, auto,
      projectId: project, number: sql`(select incident_seq + 1 from project where id = ${project})` },
      sql`1`, auto ? sql`on conflict do nothing` : sql``),
      sql`update project set incident_seq = incident_seq + 1 where id = (select project_id from incident where id = ${id})`,
      ...(firstUpdate ? [insertWhere(s.incidentUpdate, { ...firstUpdate, incidentId: id, byPerson: !!firstUpdate.authorId }, sql`exists (select 1 from incident where id = ${id})`)] : []),
    ]);
    return decode(s.incident, created)[0] ?? null;
  }
  return {
    async createIncident(inc, firstUpdate) { const row = await create(inc, firstUpdate, !!inc.auto); if (!row) throw new Error("Incident was not created"); return row; },
    openAutoIncident: (inc, firstUpdate) => create(inc, firstUpdate, true),
    async postIncidentUpdate(orgId, id, u) {
      const [inc, updates] = await batch(db, [
        db.update(s.incident).set({ status: u.status, resolvedAt: u.status === "resolved" ? new Date() : null,
          ...(u.status === "resolved" ? { nextReminderAt: null, nextEscalationAt: null } : { postmortemPublishedAt: sql`case when ${s.incident.resolvedAt} is not null then null else ${s.incident.postmortemPublishedAt} end` }) })
          .where(and(eq(s.incident.id, id), eq(s.incident.organizationId, orgId))).returning().getSQL(),
        insertWhere(s.incidentUpdate, { ...u, incidentId: id, byPerson: !!u.authorId }, sql`changes() > 0`),
      ]);
      return inc.length ? { incident: decode(s.incident, inc)[0], update: decode(s.incidentUpdate, updates)[0] } : null;
    },
    async reopenIncident(monitorId, since, body, evaluationNote, diagnostics) {
      const update = db.update(s.incident).set({ status: "investigating", resolvedAt: null, evaluationNote, ...(diagnostics !== undefined ? { diagnostics } : {}),
        acknowledgedAt: null, postmortemPublishedAt: null, reminderCount: 0, escalationLevel: 0, nextReminderAt: null, nextEscalationAt: null })
        .where(sql`${s.incident.id} = (select i.id from incident i where i.monitor_id = ${monitorId} and i.auto and i.severity = 'major'
          and i.false_alarm_at is null and i.resolved_at >= ${+since} and not coalesce((select u.by_person from incident_update u where u.incident_id = i.id and u.status = 'resolved' order by u.created_at desc limit 1), 0)
          order by i.resolved_at desc limit 1) and ${s.incident.resolvedAt} is not null
          and not exists (select 1 from incident other where other.monitor_id = ${monitorId} and other.auto and other.severity = 'major' and other.resolved_at is null)`)
        .returning();
      const updateId = crypto.randomUUID();
      // The exact reopened row is tagged by its newly appended update in this atomic batch.
      const [rows] = await batch(db, [update.getSQL(),
        sql`insert into incident_update (id, incident_id, status, body)
          select ${updateId}, id, 'investigating', ${body} from incident where monitor_id = ${monitorId} and auto and severity = 'major' and resolved_at is null and changes() > 0`,
      ]);
      return decode(s.incident, rows)[0] ?? null;
    },
    async resolveIncident(id, body) {
      const [rows] = await batch(db, [db.update(s.incident).set({ status: "resolved", resolvedAt: new Date(), nextReminderAt: null, nextEscalationAt: null })
        .where(and(eq(s.incident.id, id), isNull(s.incident.resolvedAt))).returning({ id: s.incident.id }).getSQL(),
        insertWhere(s.incidentUpdate, { incidentId: id, status: "resolved", body }, sql`changes() > 0`)]);
      return !!rows.length;
    },
  };
}
