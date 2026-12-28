import { resolveRoute } from "./routes";
import { errorMessage } from "./errors";
import { go } from "./locale-path";
import { loginRedirectPath } from "./next-path";
import { t } from "./i18n";

/** contains/absent: plain text; matches/not_matches: an RE2 regular expression */
export type KeywordMode = "contains" | "absent" | "matches" | "not_matches";
export type McpAssertion = { path: string; operator: "equals" | "contains" | "exists"; value?: unknown };
export type McpOAuth = { mode: "client_credentials" | "refresh_token"; issuer: string; clientId: string; clientSecret?: string; refreshToken?: string; scopes?: string[]; resource?: string; tokenAuthMethod?: "client_secret_basic" | "client_secret_post" };
export type McpConfig = { requiredTools: string[]; schemaCheck: boolean; transport?: "auto" | "streamable-http" | "sse"; listPrompts?: boolean; listResources?: boolean; driftPolicy?: "down" | "degraded" | "record"; oauth?: McpOAuth | null; toolCall: { enabled: boolean; name: string; arguments: Record<string, unknown>; assertions: McpAssertion[] } | null };
export type McpToolSchema = { name: string; inputSchema: Record<string, unknown>; outputSchema?: Record<string, unknown>; description?: string; annotations?: Record<string, unknown> };
export type McpDrift = { severity: "breaking" | "warning" | "info"; kind: string; tool: string; path?: string; message: string };
export type McpObservation = { toolsComplete?: boolean; id?: string; schemaHash?: string; checkedAt?: string; protocolVersion?: string; transport?: string; stage: string; timings: Record<string, number>; tools: McpToolSchema[]; changes: string[]; drift?: McpDrift[]; prompts?: { name: string }[]; resources?: { uri: string; name: string }[] };
export type McpCheckDiagnostics = Pick<McpObservation, "id" | "schemaHash" | "checkedAt" | "stage" | "timings" | "changes" | "drift" | "protocolVersion" | "transport">;
export type McpHistory = { results: (CheckResult & { mcp: McpCheckDiagnostics })[]; metrics: { samples: number; p50: number | null; p95: number | null; stages: Record<string, { samples: number; p50: number | null; p95: number | null }> }; changes: { id: string; checkedAt: string; severity: "breaking" | "warning" | "info"; changes: string[]; drift: McpDrift[] }[] };
export type McpPreview = { ok: boolean; latencyMs?: number; error?: string; mcp: McpObservation };
export type JsonAssertion = { path: string; op: "equals" | "not_equals" | "contains" | "exists" | "not_exists" | "greater_than" | "less_than"; value: string; type?: "any" | "string" | "number" | "boolean" | "null"; status?: string };
export type HttpResponsePreview = { body: string; truncated: boolean };
export type HttpPreview = { ok: true; region: string; result: { ok: boolean; statusCode?: number; latencyMs?: number; error?: string; responsePreview?: HttpResponsePreview } };
export type ApiExtract = { name: string; from: "json" | "header"; path: string };
export type ApiStep = { name: string; method: string; url: string; headers: Record<string, string>; body: string | null; expectedStatus: number; jsonAssertions: JsonAssertion[]; extract: ApiExtract[] };
export type ApiFlow = { extract: ApiExtract[]; steps: ApiStep[] };
export type ApiStepResult = { name: string; ok: boolean; statusCode?: number; ms: number; error?: string };
export type Monitor = {
  id: string; name: string; type: "http" | "tcp" | "dns" | "heartbeat" | "postgres" | "mysql" | "redis" | "websocket" | "domain" | "mcp" | "evm" | "solana" | "ping"; target: string; method: string; requestBody?: string | null;
  mcpConfig?: McpConfig | null;
  mcpConfigRedacted?: boolean;
  mcpBaseline?: McpToolSchema[] | null;
  mcpObservation?: McpObservation | null;
  domainExpiryWarnDays?: number;
  domainExpiry?: { state: "valid" | "expiring" | "expired" | "unknown"; expiresAt: string | null; checkedAt: string; cacheUntil: string; source: string | null; error: string | null } | null;
  expectedStatus: number; acceptedStatuses?: string | null; intervalSec: number; timeoutMs: number; failureThreshold: number; recoveryThreshold?: number; consecutiveSuccesses?: number;
  status: "pending" | "up" | "degraded" | "down" | "paused"; paused: boolean;
  lastCheckedAt: string | null; heartbeatToken: string | null;
  uptime24h?: number | null; avgLatency24h?: number | null; spark?: (number | null)[];
  dnsRecordType?: "A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS"; dnsExpectedValue?: string | null; dnsMatchMode?: "exact" | "contains";
  keyword?: string | null; keywordMode?: KeywordMode; expectedLocation?: string | null; jsonAssertions?: JsonAssertion[]; changePaths?: string[]; metrics?: MonitorMetric[]; apiFlow?: ApiFlow | null; wsMessage?: string | null; graceSec?: number; channelIds?: string[]; headers?: Record<string, string>;
  /** the project the monitor belongs to (the lists of the "All projects" view mix several) */
  projectId?: string | null;
  tags?: string[]; slowThresholdMs?: number; slowAlertAfter?: number;
  /** where checks run from: `auto` (this deployment) or ids from `api.regions()` */
  regions?: string[];
  /** another monitor of the project; while it is down this one opens no incidents and sends no alerts */
  dependsOnMonitorId?: string | null;
  /** several regions: how many must fail before it goes down; 0 = a majority of those that answered */
  minRegionsFailing?: number;
};
export type Inventory = {
  id: string; organizationId: string; projectId: string; source: string; name: string; url: string; headers: Record<string, string>;
  refreshEnabled: boolean; refreshIntervalSec: number;
  lastAttemptAt: string | null; lastFetchedAt: string | null; lastSyncedAt: string | null;
  lastError: string | null; lastErrorAt: string | null; nextRefreshAt: string | null; createdAt: string; updatedAt: string;
};
export type InventoryChange = { field: string; from: unknown; to: unknown };
export type InventoryReport = {
  additions: { sourceId: string; name: string; type: "http"; target: string; intervalSec: number; regions: string[]; fields: string[]; warnings: string[] }[];
  edits: { sourceId: string; monitorId: string; name: string; target: string; changes: InventoryChange[]; warnings: string[] }[];
  missing: { sourceId: string; monitorId: string; name: string; target: string }[];
  conflicts: { index: number; sourceId: string; monitorId?: string; name?: string; error: string }[];
  skipped: { index: number; sourceId?: string; name?: string | null; error: string }[];
  unchanged: { sourceId: string; monitorId: string; name: string }[];
  capacity: { active: number; max: number; requested: number } | null;
  canApply: boolean;
};
export type InventoryPreview = InventoryReport & {
  inventory: Inventory;
  destination: { organizationId: string; projectId: string; projectName: string | null };
  preview: boolean; previewToken: string; fetchedAt: string; autoChannelCount: number;
};
export type InventoryApplyResult = InventoryReport & {
  inventory: Inventory;
  destination: { organizationId: string; projectId: string; projectName: string | null };
  preview: false; applied: true; created: number; updated: number; removed: number; unchangedCount?: number;
};
export type MonitorTemplateText = { en: string; zh: string };
export type MonitorTemplateInput = {
  key: string; type: "string" | "number" | "boolean" | "url" | "secret" | "string-list";
  label: MonitorTemplateText; description?: MonitorTemplateText; required: boolean; default?: unknown; placeholder?: MonitorTemplateText;
};
export type MonitorTemplate = {
  version: number; id: string; name: MonitorTemplateText; description: MonitorTemplateText;
  privateReachability?: boolean; listOnly?: boolean;
  inputs: MonitorTemplateInput[]; supportedSettings: string[]; monitor?: Record<string, unknown>;
};
export type MonitorTemplateDraft = Partial<Monitor> & { name: string; type: Monitor["type"]; target: string };
export type MonitorTemplateList = { version: number; templates: MonitorTemplate[] };

export type Project = { id: string; name: string };
/** One project's line in the "All projects" overview. */
export type ProjectOverview = Project & { monitors: number; down: number; openIncidents: number };
export type Subscriber = { id: string; email: string; confirmedAt: string | null; createdAt: string };
export type Maintenance = { seriesId?: string | null; recurrence?: { frequency: "daily" | "weekly"; timeZone: string; until: string } | null; id: string; name: string; startsAt: string; endsAt: string; monitorIds: string[] };
export type CheckResult = { id: string; ok: boolean; statusCode: number | null; latencyMs: number | null; error: string | null; checkedAt: string; region?: string; /** failed, then marked as a false alarm: counted as healthy */ falseAlarm?: boolean };
export type RegionStat = {
  region: string; checks24h: number; uptime24h: number | null; avgLatency24h: number | null;
  last: { ok: boolean; statusCode: number | null; latencyMs: number | null; error: string | null; checkedAt: string } | null;
};
export type RegionList = { regions: { id: string; name: string; private?: boolean; outbound?: boolean }[]; types: string[]; maxPerMonitor: number | null; ping?: boolean };
export type EnrolledProbe = {
  id: string; name: string; region: string; projectId: string;
  connection: "connected" | "disconnected" | "revoked"; connected: boolean;
  tokenHint: string; capabilities: string[]; version: string;
  lastSeenAt: string | null; lastClaimAt: string | null; lastResultAt: string | null; lastError: string | null;
  createdAt: string; rotatedAt: string | null; revokedAt: string | null;
};
export type ProbeEnrollment = { probe: EnrolledProbe; token: string };
export type ProbeBlocker = { monitorId: string; monitorName: string; monitorType: string; reason: string };
export type ProbeHealthItem = {
  region: string; name: string;
  state: "new" | "idle" | "healthy" | "degraded" | "stale" | "unreachable" | "not_ready" | "unsupported" | "unknown";
  reason: string | null;
  readiness: "ready" | "not_ready" | "unknown";
  version: string | null;
  capabilities: string[] | null;
  metadataObservedAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
  live: { checkedAt: string; reachable: boolean; error: string | null };
  observedAt: string;
  stale: boolean;
  selectedMonitors: number;
  workload: { windowSec: number; checks: number; ok: number; failed: number; lastCheckAt: string | null };
  blocked: ProbeBlocker[];
  blockedCount: number;
  /** contact with this region is stale after this long */
  staleAfterMs: number;
  /** each probe of the region; the fields above sum them up */
  instances: ProbeInstanceHealth[];
};
export type ProbeInstanceHealth = Pick<ProbeHealthItem, "reason" | "readiness" | "version" | "capabilities" | "metadataObservedAt" | "lastAttemptAt" | "lastSuccessAt" | "lastFailureAt" | "lastFailureReason" | "live" | "stale"> & {
  id: string; state: "new" | "healthy" | "stale" | "unreachable" | "not_ready" | "unknown";
};
export type ProbeHealth = {
  observedAt: string;
  staleAfterMs: number;
  workloadWindowSec: number;
  scope: { workspaceId: string; projectId: string | null; allProjects: boolean; projectIds: string[] };
  probes: ProbeHealthItem[];
  /** outbound probes enrolled in the listed projects */
  enrolled: EnrolledProbe[];
  /** the caller may enroll, rotate and revoke here: an owner or admin with one project selected */
  canManage: boolean;
};
export type SpotCheck = { ok: true; region?: string; result?: { ok: boolean; statusCode?: number; latencyMs?: number; error?: string } };
export type DiagnosisKind = "dns" | "connect" | "tls" | "timeout" | "http" | "assertion" | "blocked" | "other";
export type CheckDiagnosis = {
  kind: DiagnosisKind;
  timings?: { firstByteMs?: number; totalMs: number };
  redirects?: { url: string; status: number; location: string | null; ms: number }[];
  headers?: Record<string, string>;
  body?: string;
  /** a multi-step API check: each request in order, up to the one that failed */
  steps?: ApiStepResult[];
};
export type IncidentDiagnostics = {
  checkedAt: string;
  regions: { region: string; ok: boolean; statusCode?: number | null; latencyMs?: number | null; error?: string | null; diagnosis?: CheckDiagnosis }[];
};
export type Incident = {
  id: string; title: string; status: "investigating" | "identified" | "monitoring" | "resolved";
  /** sequential inside the project, shown as INC-<number> */
  number?: number | null;
  projectId?: string | null;
  rootCause?: string | null;
  postmortem?: string | null;
  /** set once a person published the write-up to the status page */
  postmortemPublishedAt?: string | null;
  /** set once a person marked the incident as a false alarm */
  falseAlarmAt?: string | null;
  falseAlarmReason?: string | null;
  severity: string; startedAt: string; resolvedAt: string | null; acknowledgedAt: string | null; monitorName?: string | null;
  updates?: { id: string; status: Incident["status"]; body: string; visibility?: "public" | "internal"; createdAt: string }[];
  auto?: boolean;
  /** why an automatic incident opened, e.g. "3 consecutive failed checks; 3 of 3 regions failed" */
  evaluationNote?: string | null;
  /** what each region saw on the check that opened (or last reopened) the incident; private to the workspace */
  diagnostics?: IncidentDiagnostics | null;
  monitorId?: string | null;
  monitor?: { id: string; name: string; status: string; target: string; type: string } | null;
  assignee?: { name: string; email: string } | null;
  checks?: CheckResult[];
  deliveries?: AlertDelivery[];
};

export type InvestigationSourceName = "diagnostics" | "checks" | "fieldChanges" | "mcpContract" | "relatedIncidents" | "serverReadings" | "providerStatus";
export type InvestigationAvailability = "available" | "empty" | "missing" | "expired";
export type InvestigationReason = "not_applicable" | "not_configured" | "not_linked" | "no_baseline" | "before_tracking" | "retention" | "partial" | "no_checks_recorded" | "no_readings" | "no_authorized_source" | "not_authorized";
export type InvestigationSourceState = { status: InvestigationAvailability; complete: boolean; truncated: boolean; count: number; reason?: InvestigationReason };
export type InvestigationLink =
  | { kind: "monitor" | "server" | "incident"; id: string; label: string; href: string }
  | { kind: "external"; label: string; href: string };
export type InvestigationMonitorRef = { id: string; name: string; type: Monitor["type"]; role: "affected" | "upstream" | "related" };
export type InvestigationServerRef = { id: string; name: string; monitorId: string; monitorRole: "affected" | "upstream" };
export type RedactedFieldValue = { found: boolean; text?: string };
export type RedactedFieldChange = { path: string; previous: RedactedFieldValue; current: RedactedFieldValue };
export type ServerMetricReading = {
  serverId: string; t: string; cpu: number; memUsed: number; memCached: number; swapUsed: number; diskUsed: number; diskTotal: number;
  diskReadBps: number; diskWriteBps: number; netRxBps: number; netTxBps: number; load1: number; load5: number; load15: number;
};
export type InvestigationProviderEvent = { id: string; at: string; provider: string; component?: string | null; level: "operational" | "degraded" | "outage" | "maintenance"; title?: string; summary?: string; url?: string };
export type InvestigationItem =
  | { id: string; at: string; links: InvestigationLink[]; source: "diagnostics"; kind: "diagnostic"; monitor: InvestigationMonitorRef; regions: { region: string; ok: boolean; statusCode?: number | null; latencyMs?: number | null; error?: string | null; diagnosis?: CheckDiagnosis }[] }
  | { id: string; at: string; links: InvestigationLink[]; source: "checks"; kind: "check"; monitor: InvestigationMonitorRef; region: string; ok: boolean; statusCode: number | null; latencyMs: number | null; error: string | null }
  | { id: string; at: string; links: InvestigationLink[]; source: "fieldChanges"; kind: "field_change"; monitor: InvestigationMonitorRef; changes: RedactedFieldChange[] }
  | { id: string; at: string; links: InvestigationLink[]; source: "mcpContract"; kind: "mcp_contract_change"; monitor: InvestigationMonitorRef; severity: McpDrift["severity"]; changes: string[]; drift: McpDrift[] }
  | { id: string; at: string; links: InvestigationLink[]; source: "relatedIncidents"; kind: "related_incident"; incident: { id: string; number: number | null; title: string; status: Incident["status"]; severity: "minor" | "major"; startedAt: string; resolvedAt: string | null }; monitor: InvestigationMonitorRef | null }
  | { id: string; at: string; links: InvestigationLink[]; source: "serverReadings"; kind: "server_reading"; server: InvestigationServerRef; reading: ServerMetricReading }
  | { id: string; at: string; links: InvestigationLink[]; source: "providerStatus"; kind: "provider_status"; event: InvestigationProviderEvent };
export type IncidentInvestigation = {
  incidentId: string; projectId: string;
  window: { anchor: string; from: string; to: string; beforeMs: number; afterMs: number };
  generatedAt: string;
  scope: { monitor: InvestigationMonitorRef | null; upstreamMonitors: InvestigationMonitorRef[]; servers: InvestigationServerRef[] };
  sources: Record<InvestigationSourceName, InvestigationSourceState>;
  items: InvestigationItem[];
  truncated: boolean;
};

export type ChatTemplates = { opened?: string; resolved?: string };
export type ChannelMessagePreview = { opened: string; resolved: string };
export type Channel = { id: string; type: "slack" | "webhook" | "email" | "telegram" | "pagerduty" | "lark" | "push" | "discord" | "teams" | "ntfy" | "bark" | "apprise" | "browser"; name: string; config: { url?: string; secret?: string; to?: string; chatId?: string; botToken?: string; routingKey?: string; topic?: string; token?: string; priority?: string; deviceKey?: string; tag?: string; method?: string; headers?: Record<string, string>; events?: string[]; template?: string; contentType?: string; templates?: ChatTemplates }; enabled: boolean; autoEnable?: boolean; projectId?: string | null };
export type WorkspaceSettings = { alertLogRetentionDays: number; checkRetentionDays: number; monthlyReport: boolean };
export type StatusPage = { id: string; projectId?: string | null; slug: string; title: string; theme: "light" | "dark" | "auto"; showLatency: boolean; externalUrl?: string | null; hideBranding?: boolean; uptimeOkPct?: number; uptimeWarnPct?: number; mcpEnabled?: boolean; maintenanceReminderHours?: number; customCss?: string | null; branding?: { allowed: boolean; upgradeUrl?: string }; monitorIds?: string[]; components?: { monitorId: string; groupName: string | null }[] };

// Requests started as soon as the page's HTML is parsed (lib/boot.ts), in parallel with the JS bundles loading:
// the first GET for a path is answered by that in-flight request, so a page load is HTML (static) + one parallel API round.
// Entries expire after a few seconds and any mutation drops them, so a prefetched page never shows stale data.
const EARLY_TTL = 10_000;
const early = new Map<string, { at: number; p: Promise<unknown> }>();
function takeEarly(path: string): Promise<unknown> | undefined {
  const e = early.get(path);
  return e && Date.now() - e.at < EARLY_TTL ? e.p : undefined;
}
export type Quota = { limit: number; used: number; periodStart: string; periodEnd: string };
export type Usage =
  | { metered: false }
  | {
      metered: true;
      credits: Quota | null;
      emails: Quota | null;
      activeMonitors: number;
      servers: number;
      plan: { id: string; name: string; maxActiveMonitors: number | null; minIntervalSec: number; maxRegions?: number | null; maxServers?: number | null; upgradeUrl?: string; manageUrl?: string } | null;
    };

/** Starts the shell's reads and the data of the route at `pathname` right away. */
export function prefetch(pathname: string) {
  const hit = resolveRoute(pathname);
  for (const path of ["/me", "/counts", "/projects", ...(hit ? hit.route.data(hit.params) : [])]) {
    if (early.has(path)) continue;
    const p = fetchJson<unknown>(path);
    p.catch(() => {});
    early.set(path, { at: Date.now(), p });
  }
}

// Revisits: every GET is remembered, and the first read of a path right after a route change is answered from memory
// (instant paint) while a background request checks it. A mutation drops everything so edits are never shown stale.
const STORE_TTL = 60_000;
const store = new Map<string, { at: number; data: unknown }>();
let armedUntil = 0;
/** Called by the router on every navigation: the page's mount-time reads may use remembered data. */
export const armCache = () => { armedUntil = Date.now() + 1500; };

// Switching workspace or project changes what every path returns: forget everything, and let no read that was already
// in flight for the old scope be remembered.
let scope = 0;
export function resetCache() {
  scope++;
  armedUntil = 0;
  store.clear();
  early.clear();
}

/** An API refusal: `code` and the rest of the body let the UI explain plan limits (HTTP 402) instead of just printing the message. */
export class ApiError extends Error {
  status: number;
  code?: string;
  upgradeUrl?: string;
  constructor(message: string, status: number, body: { code?: string; upgradeUrl?: string } | null) {
    super(message);
    this.status = status;
    this.code = body?.code;
    this.upgradeUrl = body?.upgradeUrl;
  }
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    credentials: "include",
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (res.status === 401) {
    go(loginRedirectPath(location.pathname, location.search));
    throw new Error("Unauthorized");
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string; code?: string; upgradeUrl?: string } | null;
    throw new ApiError(errorMessage({ code: body?.code, message: body?.error ?? res.statusText }), res.status, body);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  if (init?.method && init.method !== "GET") {
    store.clear();
    early.clear();
    return fetchJson<T>(path, init);
  }
  const asked = scope;
  const keep = (data: unknown) => { if (asked === scope) store.set(path, { at: Date.now(), data }); };
  const pending = takeEarly(path);
  if (pending) {
    try {
      const data = await pending;
      keep(data);
      return data as T;
    } catch { /* fall through to a fresh request */ }
  }
  const hit = store.get(path);
  if (hit && Date.now() < armedUntil && Date.now() - hit.at < STORE_TTL) {
    store.delete(path);
    fetchJson<T>(path, init).then((fresh) => {
      if (asked !== scope) return;
      keep(fresh);
      if (JSON.stringify(fresh) !== JSON.stringify(hit.data)) window.dispatchEvent(new Event("ou:stale"));
    }).catch(() => {});
    return hit.data as T;
  }
  const data = await fetchJson<T>(path, init);
  keep(data);
  return data;
}

export type AlertDelivery = {
  id: string; channelId: string | null; channelName: string; channelType: string;
  kind: "incident.opened" | "incident.resolved" | "incident.reminder" | "incident.escalated" | "test" | string;
  monitorName: string | null; ok: boolean; error: string | null; createdAt: string; projectId?: string | null;
  /** null on rows written before delivery states existed */
  status?: "pending" | "sending" | "sent" | "failed" | "skipped" | null;
  /** why a delivery was skipped or failed, in words */
  statusMessage?: string | null;
  /** when the incident was acknowledged after this alert went out */
  acknowledgedAt?: string | null;
  /** preformatted grouped chat summary text */
  groupMessage?: string | null;
  /** incidents a grouped summary covered */
  groupedIncidents?: { id: string; monitorName: string; title: string }[] | null;
};

export type ProjectAlerting = {
  reminderIntervalMin: number | null;
  reminderEmail: boolean;
  escalation: { channelIds: string[]; escalateAfterMin: number }[];
  /** chat alert grouping: off, by project, or by one monitor tag */
  groupingMode?: "off" | "project" | "tag";
  groupingTag?: string | null;
  groupingUpdateMin?: number;
  groupingRepeatMin?: number | null;
  /** a project's rules: true when it has its own, false when it follows the workspace default */
  custom?: boolean;
};

export type InboundSource = "generic" | "alertmanager" | "grafana";
export type InboundIntegration = {
  id: string; organizationId: string; projectId: string; name: string; source: InboundSource;
  channelIds: string[]; tokenHint: string; enabled: boolean; revokedAt: string | null;
  lastEventAt: string | null; createdAt: string; updatedAt: string;
};
export type InboundAlert = {
  id: string; identity: string; state: "firing" | "resolved"; startsAt: string; endsAt: string | null;
  summary: string; labels: Record<string, string>; lastEventAt: string; incidentId: string | null; openingSuppressed: boolean;
};
export type InboundIntegrationDetail = {
  integration: InboundIntegration;
  alerts: InboundAlert[];
  deliveries: AlertDelivery[];
};

export type TimeCoverage = {
  from: string; to: string; totalMs: number;
  states: Record<"up" | "down" | "degraded" | "paused" | "unknown", number>;
  observedMaintenanceMs: number; policy: "bounded-observation-v1";
};

/** A machine running the server agent: host details, and the last report in `snapshot`. */
export type ServerSnapshot = {
  at: string; platformVersion?: string; uptimeSec?: number;
  metrics: { cpu: number; memUsed: number; memCached: number; swapUsed: number; load1: number; load5: number; load15: number; diskReadBps: number; diskWriteBps: number; netRxBps: number; netTxBps: number };
  disks: { device: string; mount: string; fs: string; total: number; used: number }[];
  interfaces: { name: string; mac: string; ipv4: string[]; ipv6: string[]; rxBps: number; txBps: number }[];
};
export type Server = {
  id: string; name: string; tags: string[]; hostname: string; os: string; platform: string; kernel: string; arch: string; cpuModel: string;
  cores: number; memTotal: number; swapTotal: number; bootTime: string | null; agentVersion: string; machineId: string; intervalSec: number;
  lastSeenAt: string | null; createdAt: string; monitorId: string | null; snapshot: ServerSnapshot | null;
  /** reported within the last three intervals */
  online: boolean;
};
/** A numeric field read from an HTTP response, with its optional warning rules. */
export type MonitorMetricThreshold = { threshold: number; consecutive: number; recovery: number };
export type MonitorMetric = { path: string; name: string; unit?: string; above?: MonitorMetricThreshold; below?: MonitorMetricThreshold };
export type MonitorMetricPoint = { region: string; checkedAt: string; ok: boolean; values: Record<string, number | null> | null };
export type MonitorMetricHistory = { points: MonitorMetricPoint[]; truncated: boolean };

/** `maxServers` is the plan's cap across the workspace (null: none) and `serverCount` the servers counted against it. */
export type ServerList = { servers: (Server & { cpuSeries: number[] })[]; minIntervalSec: number; intervals: number[]; upgradeUrl: string | null; maxServers: number | null; serverCount: number | null };
export type ServerMetricPoint = { t: string; cpu: number; memUsed: number; swapUsed: number; diskUsed: number; diskTotal: number; diskReadBps: number; diskWriteBps: number; netRxBps: number; netTxBps: number; load1: number };
export type ServerRange = "1h" | "6h" | "24h" | "7d";
/** Offline alerts of a server: its heartbeat monitor's switch and channels (empty = the project's), and any mute in force. */
export type ServerAlerts = { enabled: boolean; channelIds: string[]; mutedUntil: string | null; mutedByMaintenance: boolean };
export type ServerMute = Pick<ServerAlerts, "mutedUntil" | "mutedByMaintenance">;
export type ServerAlertMetric = "cpu" | "memory" | "disk";
/** A per-server usage rule with its current state and reading from the latest report. */
export type ServerResourceRule = {
  id: string; metric: ServerAlertMetric; mount: string; threshold: number; consecutiveReports: number; recoveryReports: number;
  channelIds: string[]; active: boolean; activeSince: string | null; current: number | null;
};
export type ServerResourceRuleInput = Pick<ServerResourceRule, "metric" | "mount" | "threshold" | "consecutiveReports" | "recoveryReports" | "channelIds">;
export type ServerDetail = Server & { points: ServerMetricPoint[]; stepSec: number; monitorStatus: Monitor["status"] | null; alerts: ServerAlerts | null; resourceRules: ServerResourceRule[]; minIntervalSec: number; intervals: number[]; upgradeUrl: string | null };

export const api = {
  timeCoverage: (id: string, days: 7 | 30) => req<TimeCoverage>(`/monitors/${id}/time-coverage?days=${days}`),
  monitors: () => req<Monitor[]>("/monitors"),
  monitor: (id: string) => req<Monitor & { results: CheckResult[]; regionStats: RegionStat[] }>(`/monitors/${id}`),
  regions: () => req<RegionList>("/regions"),
  inventories: () => req<Inventory[]>("/monitors/inventories"),
  createInventory: (b: { name: string; source: string; url: string; headers?: Record<string, string>; refreshEnabled?: boolean; refreshIntervalSec?: number }) =>
    req<Inventory>("/monitors/inventories", { method: "POST", body: JSON.stringify(b) }),
  updateInventory: (id: string, b: Partial<Pick<Inventory, "name" | "url" | "headers" | "refreshEnabled" | "refreshIntervalSec">>) =>
    req<Inventory>(`/monitors/inventories/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  deleteInventory: (id: string) => req<void>(`/monitors/inventories/${id}`, { method: "DELETE" }),
  previewInventory: (id: string) => req<InventoryPreview>(`/monitors/inventories/${id}/preview`, { method: "POST" }),
  applyInventory: (id: string, b: { destination: { organizationId: string; projectId: string }; previewToken: string; remove?: string[] }) =>
    req<InventoryApplyResult>(`/monitors/inventories/${id}/apply`, { method: "POST", body: JSON.stringify(b) }),
  probes: () => req<ProbeHealth>("/probes"),
  createMonitor: (b: Partial<Monitor> & { name: string }) => req<Monitor>("/monitors", { method: "POST", body: JSON.stringify(b) }),
  listMonitorTemplates: () => req<MonitorTemplateList>("/monitor-templates"),
  getMonitorTemplate: (id: string) => req<MonitorTemplate>(`/monitor-templates/${encodeURIComponent(id)}`),
  prepareMonitorTemplate: (id: string, inputs: Record<string, unknown>) => req<{ template: MonitorTemplate; draft: MonitorTemplateDraft }>(`/monitor-templates/${encodeURIComponent(id)}/draft`, { method: "POST", body: JSON.stringify({ inputs }) }),
  updateMonitor: (id: string, b: Partial<Monitor>) => req<Monitor>(`/monitors/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  deleteMonitor: (id: string) => req<void>(`/monitors/${id}`, { method: "DELETE" }),
  bulkMonitors: (b: { ids: string[]; action: "pause" | "resume" | "delete" | "add_channels" | "remove_channels"; channelIds?: string[] }) =>
    req<{ action: string; done: string[]; failed: { id: string; error: string }[] }>("/monitors/bulk", { method: "POST", body: JSON.stringify(b) }),
  previewMcp: (body: { region?: string; monitorId?: string; target: string; headers: Record<string, string>; timeoutMs: number; mcpConfig: McpConfig }) => req<McpPreview>("/monitors/mcp/preview", { method: "POST", body: JSON.stringify(body) }),
  previewHttp: (body: { region: string; monitorId?: string; target: string; headers: Record<string, string>; timeoutMs: number; expectedStatus: number; acceptedStatuses: string | null; expectedLocation: string | null; keyword: string | null; keywordMode: KeywordMode; jsonAssertions: JsonAssertion[] }) => req<HttpPreview>("/monitors/http/preview", { method: "POST", body: JSON.stringify(body) }),
  mcpHistory: (id: string, days: 7 | 30) => req<McpHistory>(`/monitors/${id}/mcp-history?days=${days}&limit=120`),
  metricHistory: (id: string, days: 1 | 7 | 30) => req<MonitorMetricHistory>(`/monitors/${id}/metric-history?days=${days}&limit=5000`),
  acceptMcpBaseline: (id: string, observationId: string, schemaHash: string) => req<{ ok: true }>(`/monitors/${id}/mcp-baseline/accept`, { method: "POST", body: JSON.stringify({ observationId, schemaHash }) }),
  /** Without `region` the monitor's own check runs and is recorded; with it one request is sent from there and only returned. */
  checkNow: (id: string, region?: string) => req<SpotCheck>(`/monitors/${id}/check`, { method: "POST", ...(region ? { body: JSON.stringify({ region }) } : {}) }),
  me: () => req<{ userId: string; organization: { id: string; name: string }; projectId: string; user: { name: string; email: string; locale: string | null; emailVerified?: boolean; twoFactorEnabled?: boolean | null } | null }>("/me"),
  setLocale: (locale: "en" | "zh-CN") => req<{ locale: string }>("/me/locale", { method: "PATCH", body: JSON.stringify({ locale }) }),
  counts: () => req<Record<string, number>>("/counts"),
  usage: () => req<Usage>("/usage"),
  projects: () => req<Project[]>("/projects"),
  projectOverview: () => req<ProjectOverview[]>("/projects/overview"),
  createWorkspace: (name: string) => req<{ id: string; name: string }>("/workspaces", { method: "POST", body: JSON.stringify({ name }) }),
  createProject: (name: string) => req<Project>("/projects", { method: "POST", body: JSON.stringify({ name }) }),
  renameProject: (id: string, name: string) => req<Project>(`/projects/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  deleteProject: (id: string) => req<void>(`/projects/${id}`, { method: "DELETE" }),
  createProbe: (b: { name: string; region: string }) => req<ProbeEnrollment>("/probes", { method: "POST", body: JSON.stringify(b) }),
  rotateProbe: (id: string) => req<ProbeEnrollment>(`/probes/${id}/rotate`, { method: "POST" }),
  revokeProbe: (id: string) => req<void>(`/probes/${id}`, { method: "DELETE" }),
  servers: () => req<ServerList>("/servers"),
  server: (id: string, range: ServerRange) => req<ServerDetail>(`/servers/${id}?range=${range}`),
  updateServer: (id: string, b: Partial<Pick<Server, "name" | "tags" | "intervalSec">>) => req<Server>(`/servers/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  updateServerResourceRules: (id: string, rules: ServerResourceRuleInput[]) =>
    req<{ rules: ServerResourceRule[] }>(`/servers/${id}/alert-rules`, { method: "PUT", body: JSON.stringify({ rules }) }),
  deleteServer: (id: string) => req<void>(`/servers/${id}`, { method: "DELETE" }),
  muteServer: (id: string, minutes = 60) => req<ServerMute>(`/servers/${id}/mute`, { method: "POST", body: JSON.stringify({ minutes }) }),
  unmuteServer: (id: string) => req<ServerMute>(`/servers/${id}/mute`, { method: "DELETE" }),
  serverAgentKey: () => req<{ key: string }>("/servers/agent-key"),
  rotateServerAgentKey: () => req<{ key: string }>("/servers/agent-key/rotate", { method: "POST" }),
  maintenance: () => req<Maintenance[]>("/maintenance"),
  createMaintenance: (b: Omit<Maintenance, "id">) => req<Maintenance>("/maintenance", { method: "POST", body: JSON.stringify(b) }),
  endMaintenance: (id: string) => req<{ ok: boolean }>(`/maintenance/${id}/end`, { method: "POST" }),
  cancelMaintenanceSeries: (id: string) => req<void>(`/maintenance/series/${id}`, { method: "DELETE" }),
  deleteMaintenance: (id: string) => req<void>(`/maintenance/${id}`, { method: "DELETE" }),
  /** What this deployment can do (public). */
  config: () => req<{ push?: { apns: boolean; web?: boolean; webKey?: string | null } }>("/config"),
  pushDevices: () => req<{ id: string; token: string; platform: string }[]>("/push/devices"),
  subscribeBrowser: (b: { endpoint: string; keys: { p256dh: string; auth: string }; locale: "en" | "zh-CN"; name?: string }) => req<{ id: string }>("/push/devices", { method: "PUT", body: JSON.stringify({ platform: "web", ...b }) }),
  unsubscribeBrowser: (endpoint: string) => req<void>("/push/devices/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint }) }),
  channels: () => req<Channel[]>("/channels"),
  projectAlerting: (projectId: string) => req<ProjectAlerting>(`/projects/${projectId}/alerting`),
  saveProjectAlerting: (projectId: string, b: ProjectAlerting) => req<ProjectAlerting>(`/projects/${projectId}/alerting`, { method: "PUT", body: JSON.stringify(b) }),
  defaultAlerting: () => req<ProjectAlerting>("/settings/alerting"),
  saveDefaultAlerting: (b: ProjectAlerting) => req<ProjectAlerting>("/settings/alerting", { method: "PUT", body: JSON.stringify({ reminderIntervalMin: b.reminderIntervalMin, reminderEmail: b.reminderEmail, escalation: b.escalation, groupingMode: b.groupingMode ?? "off", groupingTag: b.groupingTag ?? null, groupingUpdateMin: b.groupingUpdateMin ?? 5, groupingRepeatMin: b.groupingRepeatMin ?? null }) }),
  alertLog: (limit = 30) => req<AlertDelivery[]>(`/alert-log?limit=${limit}`),
  inboundIntegrations: () => req<InboundIntegration[]>("/inbound"),
  inboundIntegration: (id: string) => req<InboundIntegrationDetail>(`/inbound/${id}`),
  createInboundIntegration: (b: { source: InboundSource; name: string; channelIds: string[] }) =>
    req<InboundIntegration & { token: string }>("/inbound", { method: "POST", body: JSON.stringify(b) }),
  updateInboundIntegration: (id: string, b: { name?: string; channelIds?: string[]; enabled?: boolean }) =>
    req<InboundIntegration>(`/inbound/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  rotateInboundToken: (id: string) => req<InboundIntegration & { token: string }>(`/inbound/${id}/rotate-token`, { method: "POST" }),
  revokeInboundIntegration: (id: string) => req<InboundIntegration>(`/inbound/${id}/revoke`, { method: "POST" }),
  deleteInboundIntegration: (id: string) => req<void>(`/inbound/${id}`, { method: "DELETE" }),
  settings: () => req<WorkspaceSettings>("/settings"),
  updateSettings: (b: Partial<WorkspaceSettings>) =>
    req<WorkspaceSettings>("/settings", { method: "PATCH", body: JSON.stringify(b) }),
  createChannel: (b: { type: Channel["type"]; name: string; config: Record<string, unknown>; autoEnable?: boolean }) =>
    req<Channel>("/channels", { method: "POST", body: JSON.stringify(b) }),
  updateChannel: (id: string, b: { name?: string; enabled?: boolean; autoEnable?: boolean; config?: Record<string, unknown> }) => req<Channel>(`/channels/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  rotateChannelSecret: (id: string) => req<Channel>(`/channels/${id}/rotate-secret`, { method: "POST" }),
  testChannel: (id: string) => req<{ ok: boolean }>(`/channels/${id}/test`, { method: "POST" }),
  previewChannel: (b: { type: "slack" | "lark"; templates: ChatTemplates }) => req<ChannelMessagePreview>("/channels/preview", { method: "POST", body: JSON.stringify(b) }),
  previewChannelMessages: (id: string, b: { templates?: ChatTemplates } = {}) => req<ChannelMessagePreview>(`/channels/${id}/preview`, { method: "POST", body: JSON.stringify(b) }),
  deleteChannel: (id: string) => req<void>(`/channels/${id}`, { method: "DELETE" }),
  statusPages: () => req<StatusPage[]>("/status-pages"),
  subscribers: (pageId: string) => req<Subscriber[]>(`/status-pages/${pageId}/subscribers`),
  deleteSubscriber: (pageId: string, id: string) => req<void>(`/status-pages/${pageId}/subscribers/${id}`, { method: "DELETE" }),
  statusPage: (id: string) => req<StatusPage>(`/status-pages/${id}`),
  createStatusPage: (b: { slug: string; title: string; monitorIds: string[] }) =>
    req<StatusPage>("/status-pages", { method: "POST", body: JSON.stringify(b) }),
  updateStatusPage: (id: string, b: Partial<StatusPage>) => req(`/status-pages/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  deleteStatusPage: (id: string) => req<void>(`/status-pages/${id}`, { method: "DELETE" }),
  incidents: () => req<Incident[]>("/incidents"),
  declareIncident: (b: { title: string; body?: string; severity?: "minor" | "major"; monitorId?: string | null; visibility?: "public" | "internal" }) =>
    req<Incident>("/incidents", { method: "POST", body: JSON.stringify(b) }),
  incident: (id: string) => req<Incident>(`/incidents/${id}`),
  incidentInvestigation: (id: string) => req<IncidentInvestigation>(`/incidents/${id}/investigation`),
  postUpdate: (id: string, b: { status: Incident["status"]; body: string; visibility?: "public" | "internal" }) =>
    req(`/incidents/${id}/updates`, { method: "POST", body: JSON.stringify(b) }),
  markFalseAlarm: (id: string, reason: string) =>
    req<Incident & { correctedChecks: number }>(`/incidents/${id}/false-alarm`, { method: "POST", body: JSON.stringify({ reason }) }),
  clearFalseAlarm: (id: string) => req<Incident & { correctedChecks: number }>(`/incidents/${id}/false-alarm`, { method: "DELETE" }),
  saveWriteUp: (id: string, b: { rootCause?: string | null; postmortem?: string | null; publishPostmortem?: boolean }) =>
    req<Incident>(`/incidents/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  ack: (id: string) => req(`/incidents/${id}/ack`, { method: "POST" }),
};

/** A check interval in its shortest form: 30s, 5m, 2h, 1d (45m stays 45m; 90 s stays 90s). */
export const everyShort = (sec: number) => {
  for (const [unit, size] of [["d", 86400], ["h", 3600], ["m", 60]] as const) if (sec >= size && sec % size === 0) return `${sec / size}${unit}`;
  return `${sec}s`;
};

export const ago = (iso: string | null) => {
  if (!iso) return "—";
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  const [unit, size] = s < 60 ? ["{n}s", 1] as const : s < 3600 ? ["{n}m", 60] as const : s < 86400 ? ["{n}h", 3600] as const : ["{n}d", 86400] as const;
  return t("{d} ago").replace("{d}", t(unit).replace("{n}", String(Math.floor(s / size))));
};
