import type { Repo, FalseAlarmResult } from "@openuptime/repo";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { type Db, batch, assertion, clearAssertion, clock, decode, isConflict } from "./client";
import * as s from "./schema";

/** Correct raw results and every D1 summary together; scratch run IDs disappear in the same transaction. */
export function falseAlarmRepo(db: Db): Pick<Repo, "markIncidentFalseAlarm" | "clearIncidentFalseAlarm"> {
  async function correct(orgId: string, id: string, undo: boolean, userId: string | null, reason: string | null): Promise<FalseAlarmResult> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const [inc] = await db.select().from(s.incident).where(and(eq(s.incident.id, id), eq(s.incident.organizationId, orgId)));
      if (!inc) return { ok: false, error: "not_found" };
      if (undo ? !inc.falseAlarmAt : !!inc.falseAlarmAt) return { ok: false, error: undo ? "not_marked" : "already" };
      if (!undo && !inc.resolvedAt) return { ok: false, error: "open" };
      if (!undo && !inc.monitorId) return { ok: false, error: "no_monitor" };
      const operation = crypto.randomUUID();
      const stage = undo
        ? sql`insert into d1_false_alarm_run select ${operation}, checked_at from check_result where monitor_id = ${inc.monitorId} and false_alarm_incident_id = ${id} group by checked_at`
        : sql`insert into d1_false_alarm_run with runs as (
            select checked_at, count(*) as n, count(*) filter (where not ok) as failed from check_result
            where monitor_id = ${inc.monitorId} and checked_at >= ${+inc.startedAt - 604800000} and checked_at <= ${+inc.resolvedAt!} group by checked_at
          ), judged as (select checked_at, failed >= case when coalesce((select min_regions_failing from monitor where id = ${inc.monitorId}), 0) > 0
              then min((select min_regions_failing from monitor where id = ${inc.monitorId}), n) else cast(n / 2 as integer) + 1 end as bad from runs)
          select ${operation}, checked_at from judged where bad and checked_at > coalesce((select max(checked_at) from judged where not bad and checked_at < ${+inc.startedAt}), -9223372036854775807)`;
      const runs = sql`select checked_at from d1_false_alarm_run where operation_id = ${operation}`;
      const raw = undo ? sql`false_alarm_incident_id = ${id}` : sql`not ok and checked_at in (${runs})`;
      const adjust = (table: typeof s.checkRollup | typeof s.checkDailyRollup, step: number) => sql`update ${table}
        set ok = ${undo ? sql`max(0, ok -` : sql`min(total, ok +`} (select count(*) from d1_false_alarm_run f where f.operation_id = ${operation} and cast(f.checked_at / ${step} as integer) * ${step} = ${table.bucket}))
        where monitor_id = ${inc.monitorId} and bucket in (select cast(checked_at / ${step} as integer) * ${step} from d1_false_alarm_run where operation_id = ${operation})`;
      const regionCount = (expression: SQL) => sql`(select coalesce(${expression}, 0) from check_result r where r.monitor_id = ${inc.monitorId}
        and r.region = check_region_rollup.region and r.checked_at >= check_region_rollup.bucket and r.checked_at < check_region_rollup.bucket + 3600000
        and ${undo ? sql`r.false_alarm_incident_id = ${id}` : sql`not r.ok and r.checked_at in (${runs})`})`;
      const sign = undo ? sql`-` : sql`+`;
      const commands = [assertion(sql`exists (select 1 from incident where id = ${id} and organization_id = ${orgId}
          and false_alarm_at is ${inc.falseAlarmAt ? +inc.falseAlarmAt : null} and resolved_at is ${inc.resolvedAt ? +inc.resolvedAt : null} and monitor_id is ${inc.monitorId})`), stage,
        adjust(s.checkRollup, 3600000), adjust(s.checkDailyRollup, 86400000),
        sql`update check_region_rollup set ok = max(0, min(total, ok ${sign} ${regionCount(sql`count(*)`)})),
          latency_sum = latency_sum ${sign} ${regionCount(sql`sum(latency_ms)`)}, latency_n = max(0, latency_n ${sign} ${regionCount(sql`count(latency_ms)`)})
          where monitor_id = ${inc.monitorId} and bucket in (select cast(checked_at / 3600000 as integer) * 3600000 from d1_false_alarm_run where operation_id = ${operation})`,
        sql`update check_result set ok = ${undo ? 0 : 1}, false_alarm_incident_id = ${undo ? null : id} where monitor_id = ${inc.monitorId} and ${raw}`,
        db.update(s.incident).set(undo ? { falseAlarmAt: null, falseAlarmReason: null, falseAlarmById: null } : { falseAlarmAt: clock, falseAlarmReason: reason, falseAlarmById: userId }).where(eq(s.incident.id, id)).returning().getSQL(),
        sql`select count(*) as checks from d1_false_alarm_run where operation_id = ${operation}`,
        sql`delete from d1_false_alarm_run where operation_id = ${operation}`, clearAssertion];
      try {
        const results = await batch(db, commands);
        return { ok: true, incident: decode(s.incident, results[6])[0], checks: Number(results[7][0].checks) };
      } catch (error) { if (!isConflict(error)) throw error; }
    }
    throw new Error("Incident changed concurrently; retry the correction");
  }
  return { markIncidentFalseAlarm: (org, id, user, reason) => correct(org, id, false, user, reason), clearIncidentFalseAlarm: (org, id) => correct(org, id, true, null, null) };
}
