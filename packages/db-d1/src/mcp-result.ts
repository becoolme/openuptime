import type { Incident, Monitor, NewIncident, NewIncidentUpdate, NewMcpAlertTask, NewFieldAlertTask, NewMetricAlertTask, Repo } from "@openuptime/repo";
import { and, desc, eq, gte, isNull, sql, SQL, getTableColumns } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { type Db, assertion, batch, clearAssertion, clock, insertWhere, isConflict } from "./client";
import * as s from "./schema";
import { completeMcpDiscovery, mcpSchemaHash } from "./mcp-data";
import { outboxQueries } from "./mcp";
import { checkQueries, regionQueries } from "./history";
import { fieldChangeQueries } from "./investigation";

const comparable = (v: unknown) => JSON.stringify(v, (_key, part) => part && typeof part === "object" && !Array.isArray(part)
  ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a.localeCompare(b))) : part);
/** Construct the return value of a staged insert from the same schema defaults used by D1. */
function materialize<T extends SQLiteTable>(table: T, input: T["$inferInsert"], at: number): T["$inferSelect"] {
  return Object.fromEntries(Object.entries(getTableColumns(table)).map(([key, col]) => {
    let value = (input as Record<string, unknown>)[key];
    if (value === undefined) value = col.defaultFn?.() ?? col.default ?? null;
    if (value instanceof SQL) {
      if (col.dataType !== "date") throw new Error(`Unsupported staged default: ${key}`);
      value = new Date(at);
    }
    return [key, value];
  })) as T["$inferSelect"];
}

type Mode = "mcp" | "fields" | "monitor";
type Apply<T> = (repo: Repo, current: Monitor) => Promise<T>;

/** Only new incidents compete for a project's sequence. Queue those writers within this invocation to
 * avoid a burst of conflicting D1 batches. The conditional write below still fences other Workers. */
export function resultWriter(db: Db, root: () => Repo) {
  const tails = new Map<string, Promise<void>>();
  return async function commitResult<T>(snapshot: Monitor, apply: Apply<T>, mode: Mode = "mcp") {
    let release: (() => void) | undefined;
    async function reserveNumber(projectId: string) {
      if (release) return;
      const previous = tails.get(projectId);
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      tails.set(projectId, done);
      release = () => {
        if (tails.get(projectId) === done) tails.delete(projectId);
        finish();
      };
      await previous;
    }
    try {
      return await applyResult(db, root(), snapshot, apply, mode, reserveNumber);
    } finally {
      release?.();
    }
  };
}

/**
 * A check result is evaluated against a monitor projection. Its writes are buffered, then committed with a version
 * fence in ONE D1 batch. No protocol I/O or notification is performed here. A conflict discards the whole plan.
 * Only result-processing writes belong in this callback; administrative operations must use the root repository.
 */
async function applyResult<T>(db: Db, root: Repo, snapshot: Monitor, apply: Apply<T>, mode: Mode,
  reserveNumber: (projectId: string) => Promise<void>): Promise<T | null> {
  const completedAt = Date.now();
  for (let attempt = 0; attempt < 32; attempt++) {
    const [read] = await db.select({ m: s.monitor, version: sql<number>`coalesce((select revision from d1_monitor_revision where monitor_id = ${s.monitor.id}), 0)`, at: clock })
      .from(s.monitor).where(and(eq(s.monitor.id, snapshot.id), eq(s.monitor.organizationId, snapshot.organizationId)));
    if (!read) return null;
    let current = read.m;
    const at = Math.min(completedAt, Number(read.at));
    if (mode !== "monitor" && (current.paused || current.coverageRevision !== (snapshot.coverageRevision ?? 0)
      || current.runGeneration !== (snapshot.runGeneration ?? 0))) return null;
    if (mode === "mcp" && (current.type !== "mcp" || comparable(current.mcpBaseline) !== comparable(snapshot.mcpBaseline ?? null))) return null;
    if (mode === "fields" && (current.type !== "http" || current.changeGeneration !== (snapshot.changeGeneration ?? 0))) return null;
    const initial = { ...current };
    const initialIncidents = await db.select().from(s.incident).where(and(eq(s.incident.monitorId, current.id), isNull(s.incident.resolvedAt)));
    const incidents = new Map<string, Incident>(initialIncidents.map(i => [i.id, i]));
    const dirty = new Set<string>(); const inserted = new Set<string>(); const updates: (typeof s.incidentUpdate.$inferInsert)[] = [];
    const queries: SQL[] = []; const tasks: (NewMcpAlertTask | NewFieldAlertTask | NewMetricAlertTask)[] = [];
    let project: typeof s.project.$inferSelect | undefined;
    let sequence: number | undefined;
    function assertMonitor(id: string) { if (id !== current.id) throw new Error("A check result may only write its own monitor"); }
    function setIncident(incident: Incident, patch: Partial<Incident>) { const updated = { ...incident, ...patch }; incidents.set(incident.id, updated); dirty.add(incident.id); return updated; }
    function appendUpdate(incidentId: string, u: NewIncidentUpdate) { updates.push({ ...u, incidentId, byPerson: !!u.authorId, createdAt: new Date(at) }); }
    async function createIncident(input: NewIncident, first: NewIncidentUpdate | undefined, auto: boolean) {
      assertMonitor(input.monitorId ?? "");
      const slow = input.severity === "minor";
      if (auto && [...incidents.values()].some(i => !i.resolvedAt && i.auto && (i.severity === "minor") === slow)) return null;
      if (!project) {
        await reserveNumber(current.projectId);
        [project] = await db.select().from(s.project).where(and(eq(s.project.id, current.projectId), eq(s.project.organizationId, current.organizationId)));
        if (!project) throw new Error("Monitor project no longer exists");
      }
      sequence = (sequence ?? project.incidentSeq) + 1;
      const incident = materialize(s.incident, { ...input, auto, projectId: current.projectId, number: sequence, startedAt: new Date(at) }, at);
      incidents.set(incident.id, incident); dirty.add(incident.id); inserted.add(incident.id);
      if (first) appendUpdate(incident.id, first);
      return { ...incident };
    }
    const overrides: Partial<Repo> = {
      async getMonitor(orgId, id, scope) { if (id !== current.id) return root.getMonitor(orgId, id, scope);
        return orgId === current.organizationId && (!scope || (current.projectId !== null && scope.includes(current.projectId))) ? { ...current } : null; },
      async monitorsByIds(ids) { const rows = await root.monitorsByIds(ids); return rows.map(m => m.id === current.id ? { ...current } : m); },
      async acceptMcpObservation(m, observation, options = {}) {
        assertMonitor(m.id);
        const generation = options.generation;
        if (current.paused || current.coverageRevision !== (m.coverageRevision ?? 0)) return false;
        if (generation !== undefined) {
          if (!Number.isSafeInteger(generation) || generation <= 0 || generation > current.runGeneration || generation <= current.mcpGeneration) return false;
        } else if (current.runGeneration !== (m.runGeneration ?? 0) || current.mcpGeneration !== (m.mcpGeneration ?? 0) || comparable(current.mcpObservation) !== comparable(m.mcpObservation ?? null)) return false;
        if (comparable(current.mcpBaseline) !== comparable(m.mcpBaseline ?? null)) return false;
        const baseline = options.ok === true && completeMcpDiscovery(observation) && current.mcpConfig?.schemaCheck && current.mcpBaseline === null
          && ["schema", "tools/call", "assertions", "complete"].includes(observation.stage);
        current = { ...current, mcpObservation: { ...observation, id: crypto.randomUUID(), schemaHash: await mcpSchemaHash(observation.tools), checkedAt: new Date(at).toISOString() },
          ...(baseline ? { mcpBaseline: observation.tools } : {}), ...(generation !== undefined ? { mcpGeneration: generation } : {}) };
        return true;
      },
      async recordObservation(m, result, options = {}) {
        assertMonitor(m.id);
        const generation = options.generation;
        if (current.paused || current.coverageRevision !== (m.coverageRevision ?? 0) || (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0 || generation > current.runGeneration || generation <= current.coverageGeneration))) return false;
        const [last] = await db.select().from(s.monitorObservation).where(eq(s.monitorObservation.monitorId, current.id)).orderBy(desc(s.monitorObservation.observedAt), desc(s.monitorObservation.id)).limit(1);
        if (current.type === "heartbeat" && (current.coverageHeartbeatVersion !== (m.coverageHeartbeatVersion ?? 0)
          || (!result.ok && last?.revision === current.coverageRevision && ["up", "degraded"].includes(last.state) && last.validUntil && +last.validUntil > at))) return false;
        const [{ until }] = await db.all<{ until: number | null }>(sql`select max(ends_at) as until from maintenance_window where organization_id = ${current.organizationId}
          and project_id = ${current.projectId} and starts_at <= ${at} and ends_at > ${at}
          and (json_array_length(monitor_ids) = 0 or exists (select 1 from json_each(monitor_ids) where value = ${current.id}))`);
        const state = !result.ok ? "down" : result.degraded || (result.latencyMs != null && result.latencyMs > current.slowThresholdMs) ? "degraded" : "up";
        const observedAt = Math.max(at, Math.min(last?.observedAt.getTime() ?? 0, Number(read.at)));
        const duration = current.type === "heartbeat" ? (current.intervalSec + current.graceSec) * 1000 : current.intervalSec * 1000 + current.timeoutMs + 60_000;
        const validUntil = new Date(observedAt + duration);
        const merge = last && last.state === state && last.revision === current.coverageRevision && last.validUntil && +last.validUntil >= at && (last.maintenanceUntil ? +last.maintenanceUntil : null) === until;
        queries.push(sql`update monitor_observation set valid_until = valid_until - (observed_at - ${Number(read.at)}), observed_at = ${Number(read.at)} where monitor_id = ${current.id} and observed_at > ${Number(read.at)}`);
        queries.push(merge ? db.update(s.monitorObservation).set({ validUntil, generation: generation ?? last.generation }).where(eq(s.monitorObservation.id, last.id)).getSQL()
          : insertWhere(s.monitorObservation, { monitorId: current.id, observedAt: new Date(observedAt), state, validUntil, maintenanceUntil: until == null ? null : new Date(until), revision: current.coverageRevision,
            generation, intervalSec: current.intervalSec, graceSec: current.graceSec, timeoutMs: current.timeoutMs }));
        if (generation !== undefined) current = { ...current, coverageGeneration: generation };
        return true;
      },
      async setFieldBaseline(id, values, generation) {
        assertMonitor(id);
        current = { ...current, changeBaseline: values, changeGeneration: generation + 1, changeHistorySince: current.changeHistorySince ?? new Date(at) };
      },
      async recordFieldChange(orgId, projectId, id, changedAt, generation, changes) {
        assertMonitor(id);
        queries.push(...fieldChangeQueries(orgId, projectId, id, changedAt, generation, changes));
      },
      async enqueueFieldAlerts(values) {
        for (const value of values) assertMonitor(value.monitorId);
        tasks.push(...values);
      },
      async recordRegionResults(id, results, summary) {
        assertMonitor(id);
        if (results.length) queries.push(...regionQueries(id, results, summary, at));
      },
      async acceptDomainExpiry(m, expiry) {
        assertMonitor(m.id);
        if (current.type !== "domain" || current.paused || current.target !== m.target || current.domainExpiryWarnDays !== (m.domainExpiryWarnDays ?? 30)) return false;
        current = { ...current, domainExpiry: expiry };
        return true;
      },
      async recordCheck(r) { assertMonitor(r.monitorId); queries.push(...checkQueries(r, at)); },
      async recordRecoveryProgress(m, ok) {
        assertMonitor(m.id); if (current.paused) return null;
        const successes = ok ? current.status === "down" ? Math.min(current.consecutiveSuccesses + 1, current.recoveryThreshold) : current.consecutiveSuccesses : 0;
        current = { ...current, consecutiveSuccesses: successes }; return { successes, ready: successes >= current.recoveryThreshold };
      },
      async setMonitorState(id, state) { assertMonitor(id); current = { ...current, ...state,
        ...(state.status && current.status !== state.status ? { statusChangedAt: new Date(at) } : {}) }; },
      async openIncidents(id, slow) { assertMonitor(id); return [...incidents.values()].filter(i => !i.resolvedAt && ((i.auto && i.severity === "minor") === slow)).map(i => ({ ...i })); },
      async hasOpenIncident(id, slow) { return (await tx.openIncidents(id, slow)).length > 0; },
      async hadIncidentSince(id, since) { assertMonitor(id); return [...incidents.values()].some(i => +i.startedAt >= +since && !(i.auto && i.severity === "minor")) || root.hadIncidentSince(id, since); },
      async outageHandledByPerson(id) { assertMonitor(id); return root.outageHandledByPerson(id); },
      async createIncident(input, first) { const i = await createIncident(input, first, !!input.auto); if (!i) throw new Error("Incident was not created"); return i; },
      openAutoIncident: (input, first) => createIncident(input, first, true),
      async resolveIncident(id, body) {
        const incident = incidents.get(id);
        if (!incident || incident.resolvedAt) return false;
        setIncident(incident, { status: "resolved", resolvedAt: new Date(at), nextReminderAt: null, nextEscalationAt: null });
        appendUpdate(id, { status: "resolved", body }); return true;
      },
      async completeRecovery(m, status, consecutiveSlow) {
        assertMonitor(m.id);
        if (current.paused || current.status !== "down" || current.consecutiveSuccesses < current.recoveryThreshold) return null;
        const resolved = [...incidents.values()].filter(i => !i.resolvedAt && !(i.auto && i.severity === "minor"));
        for (const i of resolved) await tx.resolveIncident(i.id, "Checks are passing again.");
        current = { ...current, status, consecutiveSlow, statusChangedAt: new Date(at) }; return resolved.map(i => ({ ...incidents.get(i.id)! }));
      },
      async reopenIncident(id, since, body, evaluationNote, diagnostics) {
        assertMonitor(id); if (await tx.hasOpenIncident(id, false)) return null;
        const [last] = await db.select().from(s.incident).where(and(eq(s.incident.monitorId, id), eq(s.incident.auto, true), eq(s.incident.severity, "major"), gte(s.incident.resolvedAt, since), isNull(s.incident.falseAlarmAt),
          sql`not coalesce((select by_person from incident_update where incident_id = ${s.incident.id} and status = 'resolved' order by created_at desc limit 1), 0)`)).orderBy(desc(s.incident.resolvedAt)).limit(1);
        if (!last || dirty.has(last.id)) return null;
        const row = setIncident(last, { status: "investigating", resolvedAt: null, evaluationNote, ...(diagnostics !== undefined ? { diagnostics } : {}), acknowledgedAt: null,
          postmortemPublishedAt: null, reminderCount: 0, escalationLevel: 0, nextReminderAt: null, nextEscalationAt: null });
        appendUpdate(row.id, { status: "investigating", body }); return { ...row };
      },
      async scheduleFollowUps(incident, projectId) {
        if (!projectId) return;
        const p = await root.getProjectAlerting(current.organizationId, projectId); const i = incidents.get(incident.id);
        if (!p || !i || i.resolvedAt || i.acknowledgedAt) return;
        setIncident(i, { nextReminderAt: p.reminderIntervalMin ? new Date(at + p.reminderIntervalMin * 60000) : null,
          nextEscalationAt: p.escalation[0] ? new Date(+incident.startedAt + p.escalation[0].escalateAfterMin * 60000) : null });
      },
      async enqueueMcpAlerts(values) { for (const value of values) assertMonitor(value.monitorId); tasks.push(...values); },
      async logDeliveries(values) { queries.push(...values.map(v => insertWhere(s.alertDelivery, { ...v, status: v.status ?? (v.ok ? "sent" : "failed"), nextAttemptAt: null }))); },
    };
    // Result callbacks are deliberately bounded: an unhandled write must never escape the batch through the root repo.
    const reads = new Set(["underMaintenance", "channelsToAlert", "channelsByIds", "subscribersFor", "incidentDeliveries", "getSettings", "getProjectAlerting", "userProfile", "organization", "pushDevicesForOrganization", "ownerContacts"]);
    const tx = new Proxy(root, { get(target, key) {
      const method = overrides[key as keyof Repo];
      if (method) return method;
      if (typeof key === "string" && reads.has(key)) return target[key as keyof Repo];
      throw new Error(`Operation ${String(key)} is not part of a check result transaction`);
    } });
    const result = await apply(tx, { ...initial });
    const patch = Object.fromEntries(Object.entries(current).filter(([key, value]) => comparable(value) !== comparable(initial[key as keyof typeof initial])));
    const commands = [...queries];
    if (Object.keys(patch).length) commands.push(db.update(s.monitor).set(patch).where(eq(s.monitor.id, current.id)).getSQL());
    for (const id of dirty) {
      const incident = incidents.get(id)!;
      commands.push(inserted.has(id) ? insertWhere(s.incident, incident) : db.update(s.incident).set(incident).where(eq(s.incident.id, id)).getSQL());
    }
    commands.push(...updates.map(u => insertWhere(s.incidentUpdate, u)));
    if (sequence !== undefined && project) commands.push(db.update(s.project).set({ incidentSeq: sequence }).where(eq(s.project.id, project.id)).getSQL());
    commands.push(...await outboxQueries(db, tasks));
    if (!commands.length) return result;
    try {
      await batch(db, [assertion(sql`exists (select 1 from monitor where id = ${initial.id}) and coalesce((select revision from d1_monitor_revision where monitor_id = ${initial.id}), 0) = ${read.version}
        ${sequence !== undefined && project ? sql`and (select incident_seq from project where id = ${project.id}) = ${project.incidentSeq}` : sql``}`), ...commands, clearAssertion]);
      return result;
    } catch (error) {
      if (!isConflict(error)) throw error;
      // A burst of failures can contend on one project's incident counter. Jitter avoids replaying every plan in lockstep.
      if (attempt < 31) await new Promise(resolve => setTimeout(resolve, Math.min(250, 5 * 2 ** Math.min(attempt, 6)) + Math.floor(Math.random() * 25)));
    }
  }
  // A result raced too often to apply safely; no part of it has been recorded or sent.
  return null;
}
