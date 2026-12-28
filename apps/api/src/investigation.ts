import {
  FIELD_CHANGE_HISTORY_RETENTION_DAYS,
  INVESTIGATION_AFTER_MS,
  INVESTIGATION_BEFORE_MS,
  INVESTIGATION_LIMITS,
  SERVER_METRIC_RETENTION_DAYS,
  type CheckDiagnosis,
  type IncidentInvestigation,
  type Incident,
  type InvestigationItem,
  type InvestigationLink,
  type InvestigationMonitorRef,
  type InvestigationProviderEvent,
  type InvestigationReason,
  type InvestigationServerRef,
  type InvestigationSourceName,
  type InvestigationSourceState,
  type McpDrift,
  type Monitor,
  type Repo,
  type Scope,
  type Server,
} from "@openuptime/repo";
import { isSecretFieldPath, redactFieldText, redactText, secretsOf } from "./diagnosis";

/** How many dependency hops upstream a monitor may point; cycles are already refused at write time. */
const MAX_UPSTREAM_DEPTH = 10;
const DAY_MS = 864e5;

export const investigationLinks = {
  monitor: (m: Pick<InvestigationMonitorRef, "id" | "name">): InvestigationLink =>
    ({ kind: "monitor", id: m.id, label: m.name, href: `/app/monitors/${m.id}` }),
  server: (s: Pick<InvestigationServerRef, "id" | "name">): InvestigationLink =>
    ({ kind: "server", id: s.id, label: s.name, href: `/app/servers/${s.id}` }),
  incident: (i: Pick<Incident, "id" | "title" | "number">): InvestigationLink =>
    ({ kind: "incident", id: i.id, label: i.number ? `INC-${i.number} ${i.title}` : i.title, href: `/app/incidents/${i.id}` }),
};

const safeExternal = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
};

const state = (
  status: InvestigationSourceState["status"],
  o: { complete?: boolean; truncated?: boolean; count?: number; reason?: InvestigationReason } = {},
): InvestigationSourceState => ({
  status,
  complete: o.complete ?? true,
  truncated: o.truncated ?? false,
  count: o.count ?? 0,
  ...(o.reason ? { reason: o.reason } : {}),
});

const refOf = (m: Monitor, role: InvestigationMonitorRef["role"]): InvestigationMonitorRef => ({
  id: m.id, name: m.name, type: m.type, role,
});

/** Re-apply the history redaction when reading, so a stored row cannot put credentials in the result. */
function safeFieldChanges(changes: { path: string; previous: { found: boolean; text?: string }; current: { found: boolean; text?: string } }[], secrets: string[]) {
  const value = (v: { found: boolean; text?: string }, hidden: boolean) => v.found
    ? { found: true, text: hidden ? "[redacted]" : redactFieldText(v.text ?? "", secrets).slice(0, 300) }
    : { found: false };
  return changes.slice(0, 10).map((c) => {
    const hidden = isSecretFieldPath(c.path);
    return { path: redactText(c.path, secrets).slice(0, 256), previous: value(c.previous, hidden), current: value(c.current, hidden) };
  });
}

/** A diagnosis kept on the incident may be shown to the team; cap it again defensively. */
function safeDiagnosis(d: CheckDiagnosis | undefined, secrets: string[]): CheckDiagnosis | undefined {
  if (!d) return undefined;
  const out: CheckDiagnosis = { kind: d.kind };
  if (d.timings) out.timings = d.timings;
  if (d.redirects?.length) out.redirects = d.redirects.slice(0, 12).map((h) => ({
    url: redactText(h.url, secrets).slice(0, 500),
    status: h.status,
    location: h.location ? redactText(h.location, secrets).slice(0, 500) : null,
    ms: h.ms,
  }));
  if (d.headers) out.headers = Object.fromEntries(Object.entries(d.headers).slice(0, 30).map(([k, v]) => [k, redactText(v, secrets).slice(0, 200)]));
  if (d.steps?.length) out.steps = d.steps.slice(0, 6).map((s) => ({
    ...s, name: s.name.slice(0, 60), ms: Math.max(0, Math.round(s.ms)),
    ...(s.error ? { error: redactText(s.error, secrets).slice(0, 300) } : {}),
  }));
  if (d.body) out.body = redactText(d.body, secrets).slice(0, 1000);
  return out;
}

function safeDrift(d: McpDrift, secrets: string[]): McpDrift {
  return {
    severity: d.severity,
    kind: redactText(d.kind, secrets).slice(0, 64),
    tool: redactText(d.tool, secrets).slice(0, 128),
    ...(d.path ? { path: redactText(d.path, secrets).slice(0, 256) } : {}),
    message: redactText(d.message, secrets).slice(0, 300),
  };
}

export interface InvestigationProviderSource {
  events: InvestigationProviderEvent[];
  truncated?: boolean;
}

export interface InvestigationOptions {
  now?: Date;
  /** True when the caller is a workspace owner or admin. MCP contract data is only for them; absent means it is withheld. */
  manager?: boolean;
  /** Historical provider-status events supplied by an authorized edition source; absent means none is available. */
  providerStatus?: InvestigationProviderSource;
}

/**
 * The one read model behind the incident page and the investigate_incident MCP tool. It only reads stored data:
 * it never runs a check, calls a monitored tool, acknowledges the incident, sends a notification or infers a cause.
 */
export async function investigateIncident(
  repo: Repo,
  orgId: string,
  incidentId: string,
  scope: Scope,
  options: InvestigationOptions = {},
): Promise<IncidentInvestigation | null> {
  const detail = await repo.incidentDetail(orgId, incidentId, scope);
  if (!detail) return null;
  const inc = detail.incident;
  const now = options.now ?? new Date();
  const anchor = inc.startedAt;
  const from = new Date(anchor.getTime() - INVESTIGATION_BEFORE_MS);
  const to = new Date(anchor.getTime() + INVESTIGATION_AFTER_MS);

  // Affected monitor and its explicit dependency chain, both confined to the incident's project and workspace.
  const affectedMonitor = inc.monitorId ? await repo.getMonitor(orgId, inc.monitorId, [inc.projectId]) : null;
  const monitors: Monitor[] = [];
  if (affectedMonitor && affectedMonitor.organizationId === orgId && affectedMonitor.projectId === inc.projectId) monitors.push(affectedMonitor);
  const seenMonitors = new Set(monitors.map((m) => m.id));
  let cursor = monitors[0];
  for (let depth = 0; cursor?.dependsOnMonitorId && depth < MAX_UPSTREAM_DEPTH; depth++) {
    const nextId = cursor.dependsOnMonitorId;
    if (seenMonitors.has(nextId)) break;
    const next = await repo.getMonitor(orgId, nextId, [inc.projectId]);
    if (!next || next.organizationId !== orgId || next.projectId !== inc.projectId) break;
    seenMonitors.add(next.id);
    monitors.push(next);
    cursor = next;
  }
  const refs = new Map<string, InvestigationMonitorRef>();
  for (const m of monitors) refs.set(m.id, refOf(m, m.id === affectedMonitor?.id ? "affected" : "upstream"));
  const affectedRef = affectedMonitor ? refs.get(affectedMonitor.id) ?? null : null;
  const upstreamRefs = monitors.slice(1).map((m) => refs.get(m.id)!);
  const monitorIds = monitors.map((m) => m.id);
  const secretsByMonitor = new Map(monitors.map((m) => [m.id, secretsOf(m.target, m.headers)]));
  const secretsOfMonitor = (id: string) => secretsByMonitor.get(id) ?? [];

  // Servers are linked only through an explicit monitorId on the server row, inside the same project.
  const projectServers = await repo.listServers(orgId, inc.projectId);
  const linkedServers: { server: Server; ref: InvestigationServerRef }[] = [];
  for (const server of projectServers) {
    if (!server.monitorId || server.organizationId !== orgId || server.projectId !== inc.projectId) continue;
    const monitorRef = refs.get(server.monitorId);
    if (!monitorRef || (monitorRef.role !== "affected" && monitorRef.role !== "upstream")) continue;
    linkedServers.push({
      server,
      ref: { id: server.id, name: server.name, monitorId: server.monitorId, monitorRole: monitorRef.role },
    });
  }
  const serverRefs = new Map(linkedServers.map(({ ref }) => [ref.id, ref]));

  const settings = await repo.getSettings(orgId);
  const checkCutoff = new Date(now.getTime() - settings.checkRetentionDays * DAY_MS);
  const fieldCutoff = new Date(now.getTime() - FIELD_CHANGE_HISTORY_RETENTION_DAYS * DAY_MS);
  const serverCutoff = new Date(now.getTime() - SERVER_METRIC_RETENTION_DAYS * DAY_MS);

  const items: InvestigationItem[] = [];
  const sources: Record<InvestigationSourceName, InvestigationSourceState> = {} as never;

  // ── diagnostics kept on the incident ────────────────────────────────────────
  {
    const regions = inc.diagnostics?.regions ?? [];
    const diagAt = inc.diagnostics ? new Date(inc.diagnostics.checkedAt) : null;
    if (inc.diagnostics && affectedRef && regions.length && diagAt && !Number.isNaN(diagAt.getTime())) {
      const secrets = secretsOfMonitor(affectedRef.id);
      const shown = regions.slice(0, INVESTIGATION_LIMITS.diagnostics).map((r) => ({
        region: r.region,
        ok: r.ok,
        statusCode: r.statusCode ?? null,
        latencyMs: r.latencyMs ?? null,
        error: r.error ? redactText(r.error, secrets).slice(0, 500) : null,
        ...(r.diagnosis ? { diagnosis: safeDiagnosis(r.diagnosis, secrets) } : {}),
      }));
      items.push({
        id: `diagnostic:${inc.id}`, at: diagAt.toISOString(), source: "diagnostics", kind: "diagnostic",
        monitor: affectedRef, regions: shown, links: [investigationLinks.monitor(affectedRef)],
      });
      sources.diagnostics = state("available", { count: 1, truncated: regions.length > INVESTIGATION_LIMITS.diagnostics });
    } else {
      sources.diagnostics = state("missing", { reason: inc.monitorId ? "no_checks_recorded" : "not_applicable" });
    }
  }

  // ── recorded check results (regional rows) in the window ────────────────────
  {
    if (!affectedMonitor || !monitorIds.length) {
      sources.checks = state("missing", { reason: "not_applicable" });
    } else {
      const res = await repo.windowChecks(orgId, inc.projectId, monitorIds, from, to, anchor, INVESTIGATION_LIMITS.checks);
      const rows = res.items.slice(0, INVESTIGATION_LIMITS.checks);
      for (const row of rows) {
        const monitor = refs.get(row.monitorId);
        if (!monitor) continue;
        const secrets = secretsOfMonitor(row.monitorId);
        const error = row.error ? redactText(row.error, secrets).slice(0, 500) : null;
        items.push({
          id: `check:${row.id}`, at: row.checkedAt.toISOString(), source: "checks", kind: "check", monitor,
          region: row.region, ok: row.ok, statusCode: row.statusCode ?? null, latencyMs: row.latencyMs ?? null, error,
          links: [investigationLinks.monitor(monitor)],
        });
      }
      if (rows.length) {
        const beforeTracking = from.getTime() < affectedMonitor.createdAt.getTime();
        const beforeRetention = from.getTime() < checkCutoff.getTime();
        const complete = !beforeTracking && !beforeRetention;
        sources.checks = state("available", {
          count: rows.length, truncated: res.truncated, complete,
          ...(complete ? {} : { reason: beforeTracking ? "before_tracking" : "partial" }),
        });
      } else if (to.getTime() < checkCutoff.getTime()) {
        sources.checks = state("expired", { complete: false, reason: "retention" });
      } else if (to.getTime() < affectedMonitor.createdAt.getTime()) {
        sources.checks = state("missing", { complete: false, reason: "before_tracking" });
      } else {
        sources.checks = state("missing", { reason: "no_checks_recorded" });
      }
    }
  }

  // ── redacted field-change history ───────────────────────────────────────────
  {
    if (!monitorIds.length) {
      sources.fieldChanges = state("missing", { reason: "not_applicable" });
    } else {
      const configured = monitors.filter((m) => m.changePaths?.length);
      const res = await repo.fieldChangeHistory(orgId, inc.projectId, monitorIds, from, to, anchor, INVESTIGATION_LIMITS.fieldChanges);
      const rows = res.items.slice(0, INVESTIGATION_LIMITS.fieldChanges);
      for (const row of rows) {
        const monitor = refs.get(row.monitorId);
        if (!monitor) continue;
        const secrets = secretsOfMonitor(row.monitorId);
        items.push({
          id: `field:${row.id}`, at: row.changedAt.toISOString(), source: "fieldChanges", kind: "field_change",
          monitor, changes: safeFieldChanges(row.changes, secrets), links: [investigationLinks.monitor(monitor)],
        });
      }
      const retentionCovers = to.getTime() >= fieldCutoff.getTime();
      const trackingCovers = configured.length > 0 && configured.every((m) => m.changeHistorySince && m.changeHistorySince.getTime() <= from.getTime());
      const anyTrackingInWindow = configured.some((m) => m.changeHistorySince && m.changeHistorySince.getTime() <= to.getTime());
      if (rows.length) {
        const complete = retentionCovers && from.getTime() >= fieldCutoff.getTime() && (configured.length === 0 || trackingCovers);
        sources.fieldChanges = state("available", {
          count: rows.length, truncated: res.truncated, complete,
          ...(complete ? {} : { reason: configured.length && !trackingCovers ? "before_tracking" : "partial" }),
        });
      } else if (to.getTime() < fieldCutoff.getTime()) {
        sources.fieldChanges = state("expired", { complete: false, reason: "retention" });
      } else if (!configured.length) {
        sources.fieldChanges = state("missing", { reason: "not_configured" });
      } else if (!configured.some((m) => m.changeHistorySince)) {
        sources.fieldChanges = state("missing", { complete: false, reason: "no_baseline" });
      } else if (!anyTrackingInWindow || !trackingCovers || from.getTime() < fieldCutoff.getTime()) {
        sources.fieldChanges = state("missing", { complete: false, reason: "before_tracking" });
      } else {
        sources.fieldChanges = state("empty", { complete: true });
      }
    }
  }

  // ── MCP contract change history ─────────────────────────────────────────────
  {
    const mcpMonitors = monitors.filter((m) => m.type === "mcp");
    if (!monitorIds.length) {
      sources.mcpContract = state("missing", { reason: "not_applicable" });
    } else if (mcpMonitors.length && !options.manager) {
      // Same rule as the monitor's own MCP history: withheld rather than reported as "no changes".
      sources.mcpContract = state("missing", { complete: false, reason: "not_authorized" });
    } else {
      const res = mcpMonitors.length
        ? await repo.mcpContractRows(orgId, inc.projectId, monitorIds, from, to, anchor, INVESTIGATION_LIMITS.mcpChanges)
        : { items: [], observed: false, truncated: false };
      const rows = res.items.slice(0, INVESTIGATION_LIMITS.mcpChanges);
      for (const row of rows) {
        const monitor = refs.get(row.monitorId);
        const mcp = row.mcp;
        if (!monitor || !mcp) continue;
        const secrets = secretsOfMonitor(row.monitorId);
        const changes = (mcp.changes ?? []).slice(0, 20).map((c) => redactText(c, secrets).slice(0, 300));
        const drift = (mcp.drift ?? []).slice(0, 20).map((d) => safeDrift(d, secrets));
        if (!changes.length && !drift.length) continue;
        const severity: McpDrift["severity"] = changes.length || drift.some((d) => d.severity === "breaking")
          ? "breaking" : drift.some((d) => d.severity === "warning") ? "warning" : "info";
        items.push({
          id: `mcp:${row.id}`, at: row.checkedAt.toISOString(), source: "mcpContract", kind: "mcp_contract_change",
          monitor, severity, changes, drift, links: [investigationLinks.monitor(monitor)],
        });
      }
      const configured = mcpMonitors.filter((m) => m.mcpConfig?.schemaCheck);
      const complete = from.getTime() >= checkCutoff.getTime()
        && mcpMonitors.every((m) => from.getTime() >= m.createdAt.getTime());
      if (rows.length) {
        sources.mcpContract = state("available", {
          count: rows.length, truncated: res.truncated, complete,
          ...(complete ? {} : { reason: from.getTime() < checkCutoff.getTime() ? "partial" : "before_tracking" }),
        });
      } else if (to.getTime() < checkCutoff.getTime()) {
        sources.mcpContract = state("expired", { complete: false, reason: "retention" });
      } else if (!mcpMonitors.length) {
        sources.mcpContract = state("missing", { reason: "not_applicable" });
      } else if (!configured.length) {
        sources.mcpContract = state("missing", { reason: "not_configured" });
      } else if (!configured.some((m) => m.mcpBaseline)) {
        sources.mcpContract = state("missing", { complete: false, reason: "no_baseline" });
      } else if (res.observed) {
        sources.mcpContract = state("empty", {
          complete,
          ...(complete ? {} : { reason: from.getTime() < checkCutoff.getTime() ? "partial" : "before_tracking" }),
        });
      } else if (mcpMonitors.every((m) => m.createdAt.getTime() > to.getTime())) {
        sources.mcpContract = state("missing", { complete: false, reason: "before_tracking" });
      } else {
        sources.mcpContract = state("missing", { reason: "no_checks_recorded" });
      }
    }
  }

  // ── other incidents of the same project overlapping the window ──────────────
  {
    const res = await repo.incidentsOverlapping(orgId, inc.projectId, from, to, inc.id, INVESTIGATION_LIMITS.relatedIncidents);
    const rows = res.items.slice(0, INVESTIGATION_LIMITS.relatedIncidents);
    const otherIds = [...new Set(rows.map((i) => i.monitorId).filter((v): v is string => !!v && !refs.has(v)))];
    if (otherIds.length) {
      for (const m of await repo.monitorsByIds(otherIds)) {
        if (m.organizationId === orgId && m.projectId === inc.projectId) refs.set(m.id, refOf(m, "related"));
      }
    }
    for (const row of rows) {
      const monitor = row.monitorId ? refs.get(row.monitorId) ?? null : null;
      items.push({
        id: `incident:${row.id}`, at: row.startedAt.toISOString(), source: "relatedIncidents", kind: "related_incident",
        incident: {
          id: row.id, number: row.number, title: row.title.slice(0, 200), status: row.status, severity: row.severity,
          startedAt: row.startedAt.toISOString(), resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
        },
        monitor,
        links: [investigationLinks.incident(row), ...(monitor ? [investigationLinks.monitor(monitor)] : [])],
      });
    }
    sources.relatedIncidents = rows.length
      ? state("available", { count: rows.length, truncated: res.truncated })
      : state("empty", { truncated: false });
  }

  // ── server readings for explicitly linked servers ──────────────────────────
  {
    const ids = linkedServers.map(({ ref }) => ref.id);
    if (!ids.length) {
      sources.serverReadings = state("missing", { reason: "not_linked" });
    } else {
      const res = await repo.serverMetricReadings(orgId, inc.projectId, ids, from, to, anchor, INVESTIGATION_LIMITS.serverReadings);
      const rows = res.items.slice(0, INVESTIGATION_LIMITS.serverReadings);
      for (const reading of rows) {
        const serverRef = serverRefs.get(reading.serverId);
        if (!serverRef) continue;
        const monitor = refs.get(serverRef.monitorId);
        items.push({
          id: `server:${reading.serverId}:${reading.t.toISOString()}`, at: reading.t.toISOString(), source: "serverReadings",
          kind: "server_reading", server: serverRef, reading,
          links: [investigationLinks.server(serverRef), ...(monitor ? [investigationLinks.monitor(monitor)] : [])],
        });
      }
      if (rows.length) {
        const beforeTracking = linkedServers.some(({ server }) => from.getTime() < server.createdAt.getTime());
        const beforeRetention = from.getTime() < serverCutoff.getTime();
        const complete = !beforeTracking && !beforeRetention;
        sources.serverReadings = state("available", {
          count: rows.length, truncated: res.truncated, complete,
          ...(complete ? {} : { reason: beforeTracking ? "before_tracking" : "partial" }),
        });
      } else if (to.getTime() < serverCutoff.getTime()) {
        sources.serverReadings = state("expired", { complete: false, reason: "retention" });
      } else if (linkedServers.every(({ server }) => server.createdAt.getTime() > to.getTime())) {
        sources.serverReadings = state("missing", { complete: false, reason: "before_tracking" });
      } else {
        sources.serverReadings = state("missing", { reason: "no_readings" });
      }
    }
  }

  // ── provider status events (only from an authorized historical source) ──────
  {
    const provided = options.providerStatus;
    if (!provided) {
      sources.providerStatus = state("missing", { reason: "no_authorized_source" });
    } else {
      const inWindow = provided.events.filter((event) => {
        const ms = Date.parse(event.at);
        return ms >= from.getTime() && ms <= to.getTime();
      });
      const events = inWindow.slice(0, INVESTIGATION_LIMITS.providerStatus);
      let added = 0;
      for (const event of events) {
        const at = new Date(event.at);
        const url = safeExternal(event.url);
        const clean: InvestigationProviderEvent = {
          id: String(event.id).slice(0, 128), at: at.toISOString(), provider: String(event.provider).slice(0, 120),
          ...(event.component ? { component: String(event.component).slice(0, 160) } : {}),
          level: event.level,
          ...(event.title ? { title: String(event.title).slice(0, 200) } : {}),
          ...(event.summary ? { summary: String(event.summary).slice(0, 500) } : {}),
          ...(url ? { url } : {}),
        };
        items.push({
          id: `provider:${clean.id}`, at: clean.at, source: "providerStatus", kind: "provider_status", event: clean,
          links: url ? [{ kind: "external", label: clean.title ?? clean.provider, href: url }] : [],
        });
        added++;
      }
      const truncated = !!provided.truncated || inWindow.length > INVESTIGATION_LIMITS.providerStatus;
      sources.providerStatus = state(added ? "available" : "empty", { count: added, truncated });
    }
  }

  const sourceOrder: InvestigationSourceName[] = ["diagnostics", "checks", "fieldChanges", "mcpContract", "relatedIncidents", "serverReadings", "providerStatus"];
  const rank = new Map(sourceOrder.map((name, i) => [name, i]));
  items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (rank.get(a.source)! - rank.get(b.source)!) || a.id.localeCompare(b.id));

  // Stable scope ordering, regardless of database row order.
  const servers = linkedServers.map(({ ref }) => ref).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const truncated = sourceOrder.some((name) => sources[name]?.truncated);

  return {
    incidentId: inc.id,
    projectId: inc.projectId,
    window: { anchor: anchor.toISOString(), from: from.toISOString(), to: to.toISOString(), beforeMs: INVESTIGATION_BEFORE_MS, afterMs: INVESTIGATION_AFTER_MS },
    generatedAt: now.toISOString(),
    scope: { monitor: affectedRef, upstreamMonitors: upstreamRefs, servers },
    sources,
    items,
    truncated,
  };
}
