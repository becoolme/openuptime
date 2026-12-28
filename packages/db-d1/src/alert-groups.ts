import type { AlertChannel, AlertDelivery, AlertGroup, AlertGroupEventResult, Repo } from "@openuptime/repo";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { type Db, assertion, batch, clearAssertion, clock, decode, inArray, insertWhere, isConflict } from "./client";
import * as schema from "./schema";

const G = schema.alertGroup;
const M = schema.alertGroupMember;
const D = schema.alertDelivery;
type Group = typeof G.$inferSelect;
type Member = typeof M.$inferSelect;
const ATTEMPTS = 12;
const jitter = () => new Promise((resolve) => setTimeout(resolve, 2 + Math.floor(Math.random() * 20)));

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
    and hw.starts_at <= ${clock} and hw.ends_at >= ${clock} and json_array_length(hw.monitor_ids) = 0)
  and exists (
    select 1 from alert_group_member hm join incident hi on hi.id = hm.incident_id
    where hm.group_id = alert_group.id and hm.cycle = alert_group.cycle and hi.evaluation_note like 'inbound:%'))`;

/** Groups with something to send or to bring in line now. */
export const alertGroupDue = sql`(alert_group.status = 'active'
  and (alert_group.next_update_at <= ${clock} or alert_group.next_repeat_at <= ${clock} or ${groupOutOfStep}) and not ${groupHeldByMaintenance})`;

/** Everything a decision about a group depends on, as one value a later write can compare. */
const groupState = (match: SQL) => sql`(select json_array(alert_group.id, status, cycle, started_at, last_sent_at, next_update_at, next_repeat_at, update_interval_min, repeat_interval_min,
    (select json_group_array(json_array(m.id, m.incident_id, m.cycle, m.active, m.notified_active, m.first_delivery_id))
      from (select * from alert_group_member where group_id = alert_group.id order by id) m))
  from alert_group where ${match})`;

/** A disabled or replaced rule must release its pending updates and repeat clocks, including inherited ones. */
export function retireAlertGroups(orgId: string, projectId?: string): SQL {
  const key = (from: SQL) => sql`(select case r.grouping_mode when 'project' then 'project' when 'tag' then 'tag:' || trim(r.grouping_tag) end from ${from})`;
  return sql`update alert_group set status = 'resolved', closed_at = ${clock}, updated_at = ${clock}, next_update_at = null, next_repeat_at = null
    where organization_id = ${orgId} and status = 'active'
      and ${projectId ? sql`project_id = ${projectId}` : sql`project_id in (select id from project where organization_id = ${orgId} and not alerting_custom)`}
      and group_key is not (case when (select alerting_custom from project where id = alert_group.project_id)
        then ${key(sql`project r where r.id = alert_group.project_id`)}
        else ${key(sql`workspace_setting r where r.organization_id = alert_group.organization_id`)} end)`;
}

export function alertGroupRepo(db: Db): Pick<Repo, "recordAlertGroupEvent" | "flushAlertGroups"> {
  return {
    async recordAlertGroupEvent(input) {
      const destination = sql`alert_group.organization_id = ${input.organizationId} and alert_group.project_id = ${input.projectId}
        and alert_group.channel_id = ${input.channelId} and alert_group.group_key = ${input.groupKey}`;
      const about = { monitorId: input.monitorId ?? null, monitorName: input.monitorName, incidentTitle: input.incidentTitle };
      const settings = { label: input.label, updateIntervalMin: input.updateIntervalMin, repeatIntervalMin: input.repeatIntervalMin };

      const attempt = async (): Promise<{ result: AlertGroupEventResult; previousRecovery?: string }> => {
        const [states, groups, members, channels, recoveries] = await batch(db, [
          sql`select ${groupState(destination)} as state`,
          sql`select * from alert_group where ${destination}`,
          sql`select m.* from alert_group_member m join alert_group on alert_group.id = m.group_id where ${destination} and m.incident_id = ${input.incidentId}`,
          sql`select * from alert_channel where id = ${input.channelId} and organization_id = ${input.organizationId}`,
          // The previous cycle can close just before its recovery leaves the queue.
          sql`select d.id from alert_delivery d join alert_group on ${destination}
            where d.organization_id = ${input.organizationId} and d.project_id = ${input.projectId} and d.channel_id = ${input.channelId}
              and d.kind = 'incident.group.recovered' and d.created_at >= alert_group.started_at and d.status in ('pending', 'sending') and d.next_attempt_at is null
            order by d.created_at desc limit 1`,
        ]);
        const state = states[0].state as string | null;
        const group = decode(G, groups)[0] as Group | undefined;
        const member = decode(M, members)[0] as Member | undefined;
        const channel = decode(schema.alertChannel, channels)[0];
        const now = new Date();
        const apply = (queries: SQL[]) => batch(db, [assertion(sql`${groupState(destination)} is ${state}`), ...queries, clearAssertion]);
        const setGroup = (values: Partial<typeof G.$inferInsert>) => db.update(G).set({ ...values, updatedAt: now }).where(eq(G.id, group!.id)).getSQL();
        const setMember = (values: Partial<typeof M.$inferInsert>) => db.update(M).set({ ...values, updatedAt: now }).where(eq(M.id, member!.id)).getSQL();

        if (!group && input.kind !== "incident.opened") return { result: { action: "unmanaged", groupId: "", firstDeliveryId: null } };
        if (!group || (input.kind === "incident.opened" && group.status !== "active")) {
          const groupId = group?.id ?? crypto.randomUUID();
          const cycle = group ? group.cycle + 1 : 1;
          const deliveryId = input.firstDeliveryId ?? crypto.randomUUID();
          const fresh = { ...settings, status: "active" as const, cycle, startedAt: now, lastSentAt: now, nextUpdateAt: null, closedAt: null,
            nextRepeatAt: input.repeatIntervalMin ? new Date(now.getTime() + input.repeatIntervalMin * 60_000) : null };
          const joined = { ...about, cycle, active: true, notifiedActive: true, firstDeliveryId: deliveryId };
          const written = await apply([
            group ? setGroup(fresh) : insertWhere(G, { ...fresh, id: groupId, organizationId: input.organizationId, projectId: input.projectId,
              channelId: input.channelId, groupKey: input.groupKey, updatedAt: now }),
            member ? setMember(joined) : insertWhere(M, { ...joined, groupId, incidentId: input.incidentId, updatedAt: now }),
            ...(input.firstDeliveryId ? [] : [insertWhere(D, {
              id: deliveryId, organizationId: input.organizationId, projectId: input.projectId, channelId: input.channelId,
              channelName: channel?.name ?? "Alert channel", channelType: channel?.type ?? "slack",
              kind: "incident.opened", incidentId: input.incidentId, monitorName: input.monitorName, ok: false, status: "pending", attempts: 0,
            })]),
          ]);
          const queued = input.firstDeliveryId ? undefined : decode(D, written[3])[0] as AlertDelivery;
          return { result: { action: "first", groupId, firstDeliveryId: deliveryId, ...(queued ? { queued } : {}) },
            ...(group && recoveries[0] ? { previousRecovery: recoveries[0].id as string } : {}) };
        }

        const due = () => {
          const candidate = Math.max(now.getTime(), (group.lastSentAt ?? group.startedAt).getTime() + input.updateIntervalMin * 60_000);
          return group.nextUpdateAt && group.nextUpdateAt.getTime() < candidate ? group.nextUpdateAt : new Date(candidate);
        };
        const answer = (action: AlertGroupEventResult["action"]) => ({ result: { action, groupId: group.id, firstDeliveryId: member?.firstDeliveryId ?? null } });
        if (input.kind === "incident.resolved") {
          if (!member) return answer("unmanaged");
          if (group.status !== "active" || member.cycle !== group.cycle) {
            // This cycle will not send another summary. A destination last told the incident is down (grouping was switched
            // off or moved to another key meanwhile) gets the recovery on its own.
            if (member.active || member.notifiedActive) await apply([setMember({ active: false, notifiedActive: false })]);
            return answer(member.active && member.notifiedActive ? "unmanaged" : "duplicate");
          }
          if (!member.active) return answer("duplicate");
          await apply([setMember({ active: false }), ...(member.notifiedActive ? [setGroup({ ...settings, nextUpdateAt: due() })] : [])]);
          return answer("recovered");
        }
        // incident.opened on an active group
        if (member && member.cycle === group.cycle) {
          if (member.active) return answer("duplicate");
          if (member.notifiedActive) {
            // A recovery that has not been summarized yet is cancelled by the reopen: the group never reported it recovered.
            await apply([setMember({ ...about, active: true })]);
            return answer("duplicate");
          }
        }
        const joined = { ...about, cycle: group.cycle, active: true, notifiedActive: false };
        await apply([
          member ? setMember(joined) : insertWhere(M, { ...joined, groupId: group.id, incidentId: input.incidentId, updatedAt: now }),
          setGroup({ ...settings, nextUpdateAt: due() }),
        ]);
        return answer("added");
      };

      for (let n = 1; ; n++) {
        let done: Awaited<ReturnType<typeof attempt>>;
        try { done = await attempt(); } catch (error) {
          if (!isConflict(error) || n >= ATTEMPTS) throw error;
          await jitter();
          continue;
        }
        if (done.previousRecovery && done.result.queued) {
          // Let the preceding recovery leave first, but never hold up the next outage for a crashed or slow worker.
          // The new alert is already durable if this worker exits.
          for (let delay = 8; delay <= 512; delay *= 2) {
            const [busy] = await db.select({ id: D.id }).from(D)
              .where(and(eq(D.id, done.previousRecovery), sql`${D.status} in ('pending', 'sending')`, isNull(D.nextAttemptAt)))
              .catch(() => []); // Already committed. A read failure must not trigger an additional individual send.
            if (!busy) break;
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
        return done.result;
      }
    },

    async flushAlertGroups(limit, plan) {
      const out: AlertDelivery[] = [];
      const due = await db.all<{ id: string }>(sql`select id from alert_group where ${alertGroupDue}
        order by next_update_at nulls last, next_repeat_at nulls last limit ${limit}`);
      for (const { id } of due) {
        try {
          // A group that keeps changing under this worker stays due, or was handled by another one: the next tick looks again.
          for (let n = 1; n <= 3; n++) {
            try { out.push(...await flushGroup(id, plan)); break; } catch (error) {
              if (!isConflict(error)) throw error;
              await jitter();
            }
          }
        } catch (error) {
          // Groups flushed before this one are committed: hand their summaries back to be sent rather than lose them with the error.
          if (!out.length) throw error;
          console.error("flushing alert groups stopped early", error);
          break;
        }
      }
      return out;
    },
  };

  async function flushGroup(id: string, plan: Parameters<Repo["flushAlertGroups"]>[1]): Promise<AlertDelivery[]> {
    const match = sql`alert_group.id = ${id}`;
    const [states, groups, channels, memberRows, contexts] = await batch(db, [
      sql`select ${groupState(match)} as state`,
      sql`select * from alert_group where ${match} and ${alertGroupDue}`,
      sql`select c.* from alert_channel c join alert_group on alert_group.channel_id = c.id and alert_group.organization_id = c.organization_id where ${match}`,
      sql`select m.* from alert_group_member m join alert_group on alert_group.id = m.group_id and alert_group.cycle = m.cycle where ${match} order by m.created_at, m.id`,
      // A monitor can change tags or destinations while a summary is waiting, so authorization is read again here.
      sql`select m.id, i.id as incident, i.resolved_at, mo.id as monitor, mo.channel_ids as monitor_channels, mo.tags,
          s.id as source, s.enabled, s.revoked_at, s.channel_ids as source_channels
        from alert_group_member m join alert_group on alert_group.id = m.group_id and alert_group.cycle = m.cycle
        left join incident i on i.id = m.incident_id
        left join inbound_alert a on m.monitor_id is null and a.incident_id = m.incident_id
        left join inbound_integration s on s.id = a.integration_id
        left join monitor mo on mo.id = m.monitor_id and mo.organization_id = alert_group.organization_id and mo.project_id = alert_group.project_id
        where ${match}`,
    ]);
    const group = decode(G, groups)[0] as Group | undefined;
    if (!group) return [];
    const now = new Date();
    const list = (value: unknown): string[] => (value ? JSON.parse(value as string) as string[] : []);
    const context = new Map(contexts.map((row) => [row.id as string, row]));
    const before = decode(M, memberRows) as Member[];
    // The incident itself decides whether a member still fails: not every change of it arrives as an alert event.
    const members = before.map((m) => {
      const c = context.get(m.id)!;
      if (!c.incident) return { ...m, active: false, notifiedActive: false };
      if (m.active && c.resolved_at != null) return { ...m, active: false };
      if (!m.active && m.notifiedActive && c.resolved_at == null) return { ...m, active: true };
      return m;
    });
    const save = (after: Member[], queries: SQL[]) => {
      const changed = after.filter((m) => { const old = before.find((b) => b.id === m.id)!; return old.active !== m.active || old.notifiedActive !== m.notifiedActive; });
      const byState = [true, false].flatMap((active) => [true, false].map((notifiedActive) => ({ active, notifiedActive,
        ids: changed.filter((m) => m.active === active && m.notifiedActive === notifiedActive).map((m) => m.id) }))).filter((s) => s.ids.length);
      return batch(db, [assertion(sql`${groupState(match)} is ${states[0].state}`), ...queries,
        ...byState.map((s) => db.update(M).set({ active: s.active, notifiedActive: s.notifiedActive, updatedAt: now }).where(inArray(M.id, s.ids)).getSQL()),
        clearAssertion]);
    };
    const clockDue = [group.nextUpdateAt, group.nextRepeatAt].some((at) => at && at <= now);
    if (!clockDue) {
      // Only the members were out of step. A recovery found this way waits for the update interval like any other, and
      // nothing is sent while the group reads as it was last reported.
      if (members.some((m) => m.active !== m.notifiedActive)) {
        const at = group.nextUpdateAt ?? new Date((group.lastSentAt ?? group.startedAt).getTime() + group.updateIntervalMin * 60_000);
        if (at > now) {
          await save(members, [db.update(G).set({ nextUpdateAt: at, updatedAt: now }).where(eq(G.id, id)).getSQL()]);
          return [];
        }
      } else if (members.some((m) => m.active)) {
        await save(members, []);
        return [];
      }
    }
    const tag = group.groupKey.startsWith("tag:") ? group.groupKey.slice(4) : null;
    const shown: Member[] = [];
    const muted = new Set<string>();
    for (const m of members) {
      const c = context.get(m.id)!;
      const monitorChannels = list(c.monitor_channels);
      if (m.monitorId && (!c.monitor || (monitorChannels.length && !monitorChannels.includes(group.channelId)) || (tag && !list(c.tags).includes(tag)))) muted.add(m.id);
      else if (c.source && (c.revoked_at != null || !list(c.source_channels).includes(group.channelId))) muted.add(m.id);
      // Paused: left out of this summary but not forgotten, so its recovery is still reported once it resumes.
      else if (c.source && !c.enabled) continue;
      else shown.push(m);
    }
    const channel = decode(schema.alertChannel, channels)[0] as AlertChannel | undefined;
    const decision = await plan({ group: group as AlertGroup, members: shown, channel: channel ?? null, now });
    for (const m of decision.mute ?? []) muted.add(m);
    const notify = new Map((decision.notify ?? []).map((v) => [v.id, v.notifiedActive]));
    const after = members.map((m) => muted.has(m.id) ? { ...m, active: false, notifiedActive: false } : { ...m, notifiedActive: notify.get(m.id) ?? m.notifiedActive });
    const written = await save(after, [
      ...decision.deliveries.map((r) => insertWhere(D, { ...r, ok: false, status: "pending", attempts: 0, nextAttemptAt: null })),
      ...(decision.finished ?? []).map((r) => insertWhere(D, { ...r, status: r.status ?? (r.ok ? "sent" : "failed"), nextAttemptAt: null })),
      db.update(G).set({
        lastSentAt: decision.lastSentAt !== undefined ? decision.lastSentAt : group.lastSentAt,
        nextUpdateAt: decision.close ? null : decision.nextUpdateAt,
        nextRepeatAt: decision.close ? null : decision.nextRepeatAt,
        ...(decision.close ? { status: "resolved" as const, closedAt: now } : {}),
        updatedAt: now,
      }).where(eq(G.id, id)).getSQL(),
    ]);
    return written.slice(1, 1 + decision.deliveries.length).flatMap((rows) => decode(D, rows)) as AlertDelivery[];
  }
}
