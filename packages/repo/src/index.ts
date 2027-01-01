/**
 * Storage contract of OpenUptime. `apps/api` talks to the database only through `Repo`; a backend
 * (`packages/db-pg` today) implements it and owns its schema, migrations and SQL dialect.
 * Entities are plain data: timestamps are `Date`, no ORM types leak through.
 */

export const DEFAULT_CHECK_RETENTION_DAYS = 90;
/** Hourly rollups are tiny (one row per monitor-hour) so they outlive the raw rows. */
export const ROLLUP_RETENTION_DAYS = 400;
/** Push devices not re-registered for this long are dropped by housekeeping. */
export const PUSH_DEVICE_STALE_DAYS = 180;
export const DEFAULT_ALERT_LOG_DAYS = 30;

export type MonitorType = "http" | "tcp" | "dns" | "heartbeat" | "postgres" | "mysql" | "redis" | "websocket" | "domain" | "mcp" | "evm" | "solana" | "ping";
export type MonitorStatus = "pending" | "up" | "degraded" | "down" | "paused";
export type IncidentStatus = "investigating" | "identified" | "monitoring" | "resolved";
export type IncidentSeverity = "minor" | "major";
/** "internal" incident updates are for the team only and never reach status pages, feeds or subscribers. */
export type UpdateVisibility = "public" | "internal";
export type ChannelType = "email" | "slack" | "telegram" | "webhook" | "pagerduty" | "lark" | "push" | "discord" | "teams" | "ntfy" | "bark" | "apprise" | "browser";
export const INBOUND_SOURCES = ["generic", "alertmanager", "grafana"] as const;
export type InboundSource = (typeof INBOUND_SOURCES)[number];
export type InboundAlertState = "firing" | "resolved";

/** Project ids a limited API key may touch; `null` = no limit (sessions and unrestricted keys). */
export type Scope = string[] | null;

export const ALERT_GROUPING_MODES = ["off", "project", "tag"] as const;
export type AlertGroupingMode = (typeof ALERT_GROUPING_MODES)[number];
/** Default interval between grouped updates while members are added or recover. */
export const DEFAULT_GROUP_UPDATE_MIN = 5;

export interface Project {
  id: string;
  organizationId: string;
  name: string;
  createdAt: Date;
  reminderIntervalMin: number | null;
  reminderEmail: boolean;
  escalation: EscalationStep[];
  /** How chat alerts are grouped for this project: off, by project, or by one monitor tag. */
  groupingMode: AlertGroupingMode;
  /** The monitor tag selected when groupingMode is "tag". */
  groupingTag: string | null;
  /** Minimum minutes between grouped update summaries when members arrive or recover. */
  groupingUpdateMin: number;
  /** Minutes between repeats of a still-failing group whose members have not changed; null = off. */
  groupingRepeatMin: number | null;
  /** true = the settings above apply; false = the project follows the workspace default */
  alertingCustom: boolean;
}
/** One escalation level: these channels are alerted when the incident is still unacknowledged `escalateAfterMin` minutes after it started. */
export interface EscalationStep {
  channelIds: string[];
  escalateAfterMin: number;
}
export type ProjectAlerting = Pick<Project, "reminderIntervalMin" | "reminderEmail" | "escalation" | "groupingMode" | "groupingTag" | "groupingUpdateMin" | "groupingRepeatMin">;
/** What a project's page shows: the rules in force, and whether they are the project's own or the workspace default. */
export type ProjectAlertingState = ProjectAlerting & { custom: boolean };
export const NO_FOLLOW_UPS: ProjectAlerting = {
  reminderIntervalMin: null, reminderEmail: false, escalation: [],
  groupingMode: "off", groupingTag: null, groupingUpdateMin: DEFAULT_GROUP_UPDATE_MIN, groupingRepeatMin: null,
};
/** Repeats stop after this many, whatever the interval. */
export const MAX_REMINDERS = 10;
export const REMINDER_INTERVALS = [5, 10, 15, 30, 60] as const;

export type DomainExpiry = { state: "valid" | "expiring" | "expired" | "unknown"; expiresAt: string | null; checkedAt: string; cacheUntil: string; source: string | null; error: string | null };
export type RdapCacheEntry = { value: unknown; expiresAt: Date };
/** MCP arguments and assertion values may contain credentials; expose configuration only to managers. */
export type McpConfig = {
  transport?: "auto" | "streamable-http" | "sse";
  listPrompts?: boolean;
  listResources?: boolean;
  driftPolicy?: "down" | "degraded" | "record";
  oauth?: { mode: "client_credentials" | "refresh_token"; issuer: string; clientId: string; clientSecret?: string; refreshToken?: string; scopes?: string[]; resource?: string; tokenAuthMethod?: "client_secret_basic" | "client_secret_post" } | null;
  requiredTools: string[];
  schemaCheck: boolean;
  toolCall: {
    enabled: boolean;
    name: string;
    arguments: Record<string, unknown>;
    assertions: { path: string; operator: "equals" | "contains" | "exists"; value?: unknown }[];
  } | null;
};
/**
 * http: one check on the JSON response body; `value` is ignored by exists and not_exists. `type` makes equals, not_equals and
 * contains strict about the JSON type (absent or "any" keeps the loose text match); `status` limits the check to responses
 * whose status matches that list (absent means every status the monitor accepts).
 */
export type JsonAssertion = { path: string; op: "equals" | "not_equals" | "contains" | "exists" | "not_exists" | "greater_than" | "less_than"; value: string; type?: "any" | "string" | "number" | "boolean" | "null"; status?: string };
export type McpToolSchema = { name: string; inputSchema: Record<string, unknown>; outputSchema?: Record<string, unknown>; description?: string; annotations?: Record<string, unknown> };
export type McpDrift = { severity: "breaking" | "warning" | "info"; kind: string; tool: string; path?: string; message: string };
/** Bounded diagnostics, never raw tool results or server error messages. */
export type McpObservation = {
  id?: string;
  schemaHash?: string;
  checkedAt?: string;
  regions?: { region: string; ok: boolean; stage: McpObservation["stage"]; timings: Record<string, number>; error?: string; degraded?: boolean }[];
  toolsComplete?: boolean;
  protocolVersion?: string;
  transport?: "streamable-http" | "sse";
  prompts?: { name: string }[];
  resources?: { uri: string; name: string }[];
  drift?: McpDrift[];
  stage: "server/discover" | "prompts/list" | "resources/list" | "oauth" | "initialize" | "initialized" | "tools/list" | "required-tools" | "schema" | "tools/call" | "assertions" | "complete";
  timings: Record<string, number>;
  tools: McpToolSchema[];
  changes: string[];
};
/** Historical diagnostics intentionally omit discovered schemas, credentials, tool arguments and results. */
export type McpCheckDiagnostics = Pick<McpObservation, "id" | "schemaHash" | "checkedAt" | "stage" | "timings" | "changes" | "drift" | "protocolVersion" | "transport" | "regions">;
export type McpCheckHistory = CheckResult & { mcp: McpCheckDiagnostics };
export type McpChangeEvent = { id: string; checkedAt: Date; severity: "breaking" | "warning" | "info"; changes: string[]; drift: McpDrift[] };
export type McpMetrics = { samples: number; p50: number | null; p95: number | null; stages: Record<string, { samples: number; p50: number | null; p95: number | null }> };
export type McpHistory = { results: McpCheckHistory[]; metrics: McpMetrics; changes: McpChangeEvent[] };
export type FieldValue = { found: boolean; value?: unknown; format?: "text" };
export type FieldChange = { path: string; previous: FieldValue; current: FieldValue };
export type McpAlertEvent = {
  kind: "incident.opened" | "incident.resolved" | "incident.reminder" | "incident.escalated";
  incident: { id: string; title: string; startedAt?: string; resolvedAt?: string | null };
  monitor: { id: string; projectId: string; name: string; target: string; type: "mcp" };
  reason?: string; slow?: true; schemaDrift?: true; reopened?: true; count?: number;
};
/** Independent HTTP change notification; no incident or status-page subscriber event. */
export type FieldAlertEvent = {
  kind: "monitor.changed";
  monitor: { id: string; projectId: string | null; name: string; target: string; type: "http" };
  changes: FieldChange[];
};

/** One sustained threshold of a numeric response field. A reading at the threshold counts as breaching it. */
export type MetricThresholdRule = {
  threshold: number;
  /** consecutive breaching readings that open a warning */
  consecutive: number;
  /** consecutive readings back on the safe side that clear it */
  recovery: number;
};
export type MetricDirection = "above" | "below";
/** A numeric JSON field of an HTTP response, charted per region and optionally alerted on. */
export type MonitorMetric = {
  path: string;
  name: string;
  unit?: string;
  above?: MetricThresholdRule;
  below?: MetricThresholdRule;
};
/** Mutable per-region rule state. `rule` is the configuration the streak belongs to; editing it starts the streak over. */
export type MetricRuleState = {
  breached: number;
  clear: number;
  active: boolean;
  activeSince?: string | null;
  rule: MetricThresholdRule;
};
export type MonitorMetricStates = Record<string, MetricRuleState>;
/** Independent HTTP metric threshold notification; no incident or status-page subscriber event. */
export type MetricAlertEvent = {
  kind: "monitor.metric" | "monitor.metric.recovered";
  monitor: { id: string; projectId: string | null; name: string; target: string; type: "http" };
  metric: { path: string; name: string; unit?: string };
  region: string;
  direction: MetricDirection;
  value: number;
  threshold: number;
  consecutive: number;
  recovery: number;
  at: string;
};
export type NewMcpAlertTask = { eventKey: string; organizationId: string; monitorId: string; recipient: string; channelId: string | null; event: McpAlertEvent };
export type McpAlertTask = NewMcpAlertTask & { id: string; deliveryId: string; sequence: number; leaseToken: string; attempts: number; quotaAttempted: boolean; quotaDecision: "granted" | "denied" | null; createdAt: Date };
export type NewFieldAlertTask = Omit<NewMcpAlertTask, "event"> & { event: FieldAlertEvent };
export type NewMetricAlertTask = Omit<NewMcpAlertTask, "event"> & { event: MetricAlertEvent };
export type DurableAlertTask = Omit<McpAlertTask, "event"> & { event: McpAlertEvent | FieldAlertEvent | MetricAlertEvent };

/** Key of one rule's state: metric path, region and direction are separate dimensions and never share a streak. */
export const metricStateKey = (path: string, region: string, direction: MetricDirection) => JSON.stringify([path, region, direction]);

/** Drop state for metrics or directions no longer configured. Unknown or malformed keys never survive an edit. */
export function pruneMetricStates(states: MonitorMetricStates | null | undefined, metrics: MonitorMetric[] | null | undefined, regions?: string[]): MonitorMetricStates | null {
  if (!states || !metrics) return null;
  const byPath = new Map(metrics.map(metric => [metric.path, metric]));
  const kept: MonitorMetricStates = {};
  for (const [key, state] of Object.entries(states)) {
    try {
      const parsed = JSON.parse(key) as unknown;
      if (!Array.isArray(parsed) || parsed.length !== 3) continue;
      const [path, region, direction] = parsed as [string, string, string];
      const metric = byPath.get(path);
      if (!metric || (regions && !regions.includes(region)) || (direction !== "above" && direction !== "below") || !metric[direction]) continue;
      kept[key] = state;
    } catch { /* malformed runtime state is discarded */ }
  }
  return Object.keys(kept).length ? kept : null;
}
export interface Monitor {
  /** Immutable import provenance; scoped to this organization and project. */
  importSource?: string | null;
  importSourceId?: string | null;
  domainExpiryWarnDays?: number;
  domainExpiry?: DomainExpiry | null;
  mcpConfig?: McpConfig | null;
  /** Approved server schemas. Probe-setting edits preserve these; endpoint/auth edits or an explicit reset clear them. */
  mcpBaseline?: McpToolSchema[] | null;
  mcpObservation?: McpObservation | null;
  /** Last accepted scheduled MCP observation, independent of coverage acceptance. */
  mcpGeneration?: number;
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  type: MonitorType;
  target: string;
  method: string;
  /** HTTP payload; may contain secrets, visible only to managers. */
  requestBody?: string | null;
  expectedStatus: number;
  /** http: statuses that count as healthy, such as "200-299,401"; when set it replaces expectedStatus */
  acceptedStatuses: string | null;
  intervalSec: number;
  timeoutMs: number;
  failureThreshold: number;
  recoveryThreshold?: number;
  consecutiveSuccesses?: number;
  regions: string[];
  status: MonitorStatus;
  consecutiveFailures: number;
  lastCheckedAt: Date | null;
  nextCheckAt: Date;
  /** Internal sequence assigned atomically when a scheduled run is claimed. */
  runGeneration?: number;
  /** Changes whenever configuration is edited; fences observations from old in-flight checks. */
  coverageRevision?: number;
  /** Successful-ping fence committed with coverage, independently of alert-state updates. */
  coverageHeartbeatVersion?: number;
  paused: boolean;
  heartbeatToken: string | null;
  keyword: string | null;
  keywordMode: string;
  expectedLocation: string | null;
  /** http: every assertion must hold on the JSON response body */
  jsonAssertions: JsonAssertion[];
  /** HTTP response fields to compare with the last valid response. */
  changePaths?: string[];
  /** HTTP numeric JSON fields charted per region, with optional threshold alerts. */
  metrics?: MonitorMetric[];
  /** Internal per-region metric alert state, never exported as monitor configuration. */
  metricStates?: MonitorMetricStates | null;
  /** Internal baseline, never exported as monitor configuration. */
  changeBaseline?: Record<string, FieldValue> | null;
  changeGeneration?: number;
  /** Start of complete field-change history after any eviction; null until a baseline is recorded. */
  changeHistorySince?: Date | null;
  /** http: further requests made after this one, using values read from earlier answers; null = a single request */
  apiFlow: ApiFlow | null;
  headers: Record<string, string>;
  /** websocket: text sent once the connection is open; null = only the handshake (and a greeting, with a keyword) */
  wsMessage: string | null;
  dnsRecordType?: "A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS";
  dnsExpectedValue?: string | null;
  dnsMatchMode?: "exact" | "contains";
  graceSec: number;
  channelIds: string[];
  tags: string[];
  slowThresholdMs: number;
  slowAlertAfter: number;
  consecutiveSlow: number;
  /** while that monitor is down, this one opens no incidents and sends no alerts */
  dependsOnMonitorId: string | null;
  /** several regions: how many must fail before the monitor goes down; 0 = a majority of those that answered */
  minRegionsFailing: number;
  createdAt: Date;
}

/** Fields a user can set when creating a monitor. */
export type MonitorInput = Pick<
  Monitor,
  | "name" | "type" | "target" | "method" | "mcpConfig" | "requestBody" | "domainExpiryWarnDays" | "expectedStatus" | "acceptedStatuses" | "intervalSec" | "timeoutMs" | "failureThreshold" | "recoveryThreshold" | "regions"
  | "dnsRecordType" | "dnsExpectedValue" | "dnsMatchMode" | "keyword" | "keywordMode" | "expectedLocation" | "jsonAssertions" | "changePaths" | "metrics" | "apiFlow" | "headers" | "wsMessage" | "graceSec" | "channelIds" | "tags" | "slowThresholdMs" | "slowAlertAfter"
  | "dependsOnMonitorId" | "minRegionsFailing"
>;
export type ImportMonitor = { source: string; sourceId: string; input: NewMonitor };
export type ImportResult = { source: string; sourceId: string; status: "ready" | "created" | "duplicate"; monitorId: string | null; /** For a duplicate: what already holds this identity. */ existing?: { name: string; target: string } };
export type ImportBatch = { reservedSource?: boolean; rows: ImportResult[]; limit: { active: number; max: number; requested: number } | null };
export type NewMonitor = MonitorInput & { heartbeatToken?: string | null; nextCheckAt?: Date };

/** A bounded HTTPS JSON inventory whose entries are synced into HTTP monitors under its own source namespace. */
export type MonitorInventory = {
  id: string;
  organizationId: string;
  projectId: string;
  source: string;
  name: string;
  url: string;
  headers: Record<string, string>;
  /** Opt-in periodic refresh of additions and managed fields; removals remain explicit. */
  refreshEnabled: boolean;
  refreshIntervalSec: number;
  lastAttemptAt: Date | null;
  lastFetchedAt: Date | null;
  /** Last successful apply or periodic refresh, kept across later failures. */
  lastSyncedAt: Date | null;
  /** Readable reason of the latest failed fetch, validation or sync, cleared by a later success. */
  lastError: string | null;
  lastErrorAt: Date | null;
  nextRefreshAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};
export type NewMonitorInventory = {
  source: string;
  name: string;
  url: string;
  headers: Record<string, string>;
  refreshEnabled: boolean;
  refreshIntervalSec: number;
  nextRefreshAt: Date | null;
};
export type MonitorInventoryPatch = Partial<Pick<MonitorInventory, "name" | "url" | "headers" | "refreshEnabled" | "refreshIntervalSec" | "nextRefreshAt">>;
export type InventoryCreate = { sourceId: string; input: NewMonitor };
export type InventoryUpdate = { id: string; sourceId: string; patch: MonitorPatch };
export type InventoryRemoval = { id: string; sourceId: string };
export type InventoryApplyInput = {
  source: string;
  expectedUpdatedAt: Date;
  refreshClaim?: Pick<MonitorInventory, "nextRefreshAt" | "lastSyncedAt">;
  expectedStateHash: string;
  create: InventoryCreate[];
  update: InventoryUpdate[];
  remove: InventoryRemoval[];
  maxActive: number | null;
  /** Hash of the locked managed monitors, computed by the caller so previews can reject stale state. */
  stateHash: (monitors: Monitor[]) => Promise<string>;
};
export type InventoryApplyResult =
  | { status: "applied"; created: number; updated: number; removed: number }
  | { status: "stale"; stateHash: string }
  | { status: "limit"; limit: MonitorCapLimit; requested: number }
  | { status: "conflict"; sourceId: string }
  | { status: "not_found" };
/** A plan's active-monitor cap refused a create or resume: `active` monitors counted against a `max` cap (null = no cap, never refused). */
export type MonitorCapLimit = { active: number; max: number };
/** One claimed `Idempotency-Key` for a create request: `scope` names the verified credential (never a secret), the rest pin the request. */
export type IdempotencyInput = { scope: string; organizationId: string; method: string; path: string; key: string; requestHash: string };
export type IdempotencyRecord = { state: "in_progress" | "completed"; requestHash: string; responseStatus: number | null; responseBody: string | null; responseContentType: string | null; createdAt: Date };
/** Only named fields change; the type is immutable. */
export type MonitorPatch = Partial<Omit<MonitorInput, "type">> & { paused?: boolean; status?: MonitorStatus; nextCheckAt?: Date };
/** Bookkeeping written by the checker and the heartbeat endpoint. */
export type MonitorState = Partial<Pick<Monitor, "status" | "consecutiveFailures" | "consecutiveSuccesses" | "consecutiveSlow" | "lastCheckedAt" | "nextCheckAt" | "domainExpiry" | "metricStates">>;

export type ProjectOverview = { id: string; name: string; monitors: number; down: number; openIncidents: number };

export interface MonitorListItem extends Monitor {
  uptime24h: number | null;
  avgLatency24h: number | null;
  /** last latency samples, oldest first */
  spark: (number | null)[];
  /** share of passed checks in each of the last 24 hours, oldest first, the current hour last; null without checks */
  hourly: (number | null)[];
}

export interface CheckResult {
  id: string;
  monitorId: string;
  region: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
  checkedAt: Date;
  mcp?: McpCheckDiagnostics | null;
  /** Numeric readings extracted from this response, keyed by their configured JSON path; null means a gap. */
  metrics?: Record<string, number | null> | null;
}
/** `region` is where the check ran from (default `auto`: the scheduler's own location). */
export type NewCheck = { monitorId: string; ok: boolean; statusCode?: number | null; latencyMs?: number | null; error?: string | null; region?: string; mcp?: McpCheckDiagnostics | null; metrics?: Record<string, number | null> | null };
/**
 * What a failed check saw, kept with the incident it opened. Only values safe to show are kept: request credentials,
 * cookies and anything that looks like a secret are removed before this is built.
 */
/** A value read from a step's answer, available to later steps as {{name}}. */
export type ApiExtract = { name: string; from: "json" | "header"; path: string };
/** One request of an API flow after the monitor's own. */
export type ApiStep = {
  name: string; method: string; url: string; headers: Record<string, string>; body: string | null;
  expectedStatus: number; jsonAssertions: JsonAssertion[]; extract: ApiExtract[];
};
/** An HTTP monitor's own request reads `extract`, then `steps` run in order, each failing the check when it fails. */
export type ApiFlow = { extract: ApiExtract[]; steps: ApiStep[] };
/** How each request of an API flow went. */
export type ApiStepResult = { name: string; ok: boolean; statusCode?: number; ms: number; error?: string };

export type CheckDiagnosis = {
  /** where it went wrong: name lookup, connection, TLS, timeout, an unexpected status, a failed content check */
  kind: "dns" | "connect" | "tls" | "timeout" | "http" | "assertion" | "blocked" | "other";
  /** milliseconds until the response headers arrived, and in all */
  timings?: { firstByteMs?: number; totalMs: number };
  /** every response on the way, the final one included */
  redirects?: { url: string; status: number; location: string | null; ms: number }[];
  /** a short allowlist of response headers (server, cache, CDN), never Set-Cookie */
  headers?: Record<string, string>;
  /** an API flow: every request that ran, up to and including the one that failed */
  steps?: ApiStepResult[];
  /** the start of the response body, as text, with likely secrets removed */
  body?: string;
};
/** One region's result of a run that was checked from several. */
export type RegionResult = { region: string; ok: boolean; statusCode?: number | null; latencyMs?: number | null; error?: string | null; diagnosis?: CheckDiagnosis; metricValues?: Record<string, number | null> };
/** What each region saw when an incident opened or reopened. */
export type IncidentDiagnostics = { checkedAt: string; regions: RegionResult[] };

/** Persisted, bounded operator record of one probe endpoint in a region. Null means unknown, never zero or healthy. */
export interface ProbeStatus {
  region: string;
  /** Digest of the probe's endpoint. */
  instance: string;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastFailureReason: string | null;
  version: string | null;
  capabilities: string[] | null;
  /** When version and capabilities were last learned from a capability answer. */
  infoObservedAt: Date | null;
  updatedAt: Date;
}
/** One observation to merge into a probe's status. Each timestamp is newest-wins on its own fields. */
export type ProbeStatusUpdate = {
  region: string;
  instance: string;
  attemptedAt?: Date;
  succeededAt?: Date;
  failedAt?: Date;
  failureReason?: string | null;
  info?: { observedAt: Date; version: string | null; capabilities: string[] | null };
};
/** Recent check workload from one region, scoped to the projects the caller may read. */
export interface RegionWorkload {
  region: string;
  checks: number;
  failed: number;
  lastCheckAt: Date | null;
}

/** A monitor's last day from one region, for the regions it has been checked from. */
export interface RegionStat {
  region: string;
  checks24h: number;
  uptime24h: number | null;
  avgLatency24h: number | null;
  /** the most recent result from this region */
  last: Pick<CheckResult, "ok" | "statusCode" | "latencyMs" | "error" | "checkedAt"> | null;
}

export type MonitorMetricPoint = {
  region: string;
  checkedAt: Date;
  ok: boolean;
  /** null means the sample was unavailable or the check failed; a null value inside it is a missing/nonnumeric reading */
  values: Record<string, number | null> | null;
};
export type MonitorMetricHistory = { points: MonitorMetricPoint[]; truncated: boolean };

export interface MonitorDetail {
  results: CheckResult[];
  incidents: Incident[];
  stats: { uptime24h: number | null; uptime7d: number | null; avg24h: number | null; p95: number | null };
  /** per-region view of the last day; empty until a result exists */
  regionStats: RegionStat[];
}

export interface Incident {
  id: string;
  organizationId: string;
  monitorId: string | null;
  projectId: string;
  /** sequential inside the project, shown as INC-<number> */
  number: number | null;
  title: string;
  status: IncidentStatus;
  severity: IncidentSeverity;
  auto: boolean;
  assigneeId: string | null;
  startedAt: Date;
  acknowledgedAt: Date | null;
  resolvedAt: Date | null;
  /** why an automatic incident opened or was reopened, in a few words */
  evaluationNote: string | null;
  /** what the failing check saw from each region, for automatic incidents; never shown publicly */
  diagnostics?: IncidentDiagnostics | null;
  nextReminderAt: Date | null;
  reminderCount: number;
  escalationLevel: number;
  nextEscalationAt: Date | null;
  rootCause: string | null;
  postmortem: string | null;
  /** When a person published the root cause and postmortem on the status page; null keeps them private. */
  postmortemPublishedAt: Date | null;
  /** When a person marked it as a false alarm; its failed checks no longer count against uptime and it is left off status pages. */
  falseAlarmAt: Date | null;
  falseAlarmReason: string | null;
  falseAlarmById: string | null;
}
/** Why an incident could not be marked (or un-marked) as a false alarm. */
export type FalseAlarmFailure = "not_found" | "open" | "no_monitor" | "already" | "not_marked";
export type FalseAlarmResult = { ok: true; incident: Incident; checks: number } | { ok: false; error: FalseAlarmFailure };
export interface IncidentUpdate {
  id: string;
  incidentId: string;
  status: IncidentStatus;
  body: string;
  visibility: UpdateVisibility;
  authorId: string | null;
  createdAt: Date;
}
export type NewIncident = {
  organizationId: string;
  monitorId?: string | null;
  /** the project that numbers the incident; taken from the monitor when there is one */
  projectId?: string;
  title: string;
  severity?: IncidentSeverity;
  auto?: boolean;
  assigneeId?: string | null;
  evaluationNote?: string | null;
  diagnostics?: IncidentDiagnostics | null;
};
export type NewIncidentUpdate = { status: IncidentStatus; body: string; authorId?: string | null; visibility?: UpdateVisibility };
export type IncidentWriteUp = { rootCause?: string | null; postmortem?: string | null; /** true publishes the write-up on the status page (once resolved), false takes it back */ publish?: boolean };
export type IncidentWithMonitor = Incident & { monitorName: string | null };
export type IncidentWithUpdates = Incident & { updates: IncidentUpdate[] };
export interface IncidentDetail {
  incident: Incident;
  updates: IncidentUpdate[];
  monitor: Pick<Monitor, "id" | "name" | "status" | "target" | "type"> | null;
  assignee: { name: string; email: string } | null;
  /** failed checks inside the incident window, newest first */
  checks: (Pick<CheckResult, "id" | "ok" | "statusCode" | "latencyMs" | "error" | "checkedAt"> & { falseAlarm?: boolean })[];
}

// ── incident investigation ───────────────────────────────────────────────────
/** The fixed investigation window around the first failure: before and after the incident's startedAt. */
export const INVESTIGATION_BEFORE_MS = 15 * 60_000;
export const INVESTIGATION_AFTER_MS = 60 * 60_000;
/** Field-change history is kept separately of notifications, capped per monitor and by age. */
export const FIELD_CHANGE_HISTORY_RETENTION_DAYS = 30;
export const FIELD_CHANGE_HISTORY_MAX_PER_MONITOR = 500;
/** Per-source caps on what one investigation returns; anything beyond is reported as truncated. */
export const INVESTIGATION_LIMITS = {
  diagnostics: 20,
  checks: 100,
  fieldChanges: 50,
  mcpChanges: 50,
  relatedIncidents: 20,
  serverReadings: 120,
  providerStatus: 50,
} as const;

export type InvestigationSourceName = "diagnostics" | "checks" | "fieldChanges" | "mcpContract" | "relatedIncidents" | "serverReadings" | "providerStatus";
export type InvestigationAvailability = "available" | "empty" | "missing" | "expired";
export type InvestigationReason =
  | "not_applicable" | "not_configured" | "not_linked" | "no_baseline" | "before_tracking"
  | "retention" | "partial" | "no_checks_recorded" | "no_readings" | "no_authorized_source" | "not_authorized";
export interface InvestigationWindow {
  /** The first failure the incident records; the window never moves when the incident is opened later. */
  anchor: string;
  from: string;
  to: string;
  beforeMs: number;
  afterMs: number;
}
export interface InvestigationSourceState {
  status: InvestigationAvailability;
  /** False when retention, tracking start or observation start does not cover the whole window. */
  complete: boolean;
  truncated: boolean;
  count: number;
  reason?: InvestigationReason;
}
export type InvestigationLink =
  | { kind: "monitor"; id: string; label: string; href: string }
  | { kind: "server"; id: string; label: string; href: string }
  | { kind: "incident"; id: string; label: string; href: string }
  | { kind: "external"; label: string; href: string };
export interface InvestigationMonitorRef {
  id: string;
  name: string;
  type: MonitorType;
  role: "affected" | "upstream" | "related";
}
export interface InvestigationServerRef {
  id: string;
  name: string;
  monitorId: string;
  monitorRole: "affected" | "upstream";
}
/** A field value reduced to redacted, bounded display text; no raw response values are kept in history. */
export interface RedactedFieldValue {
  found: boolean;
  text?: string;
}
export interface RedactedFieldChange {
  path: string;
  previous: RedactedFieldValue;
  current: RedactedFieldValue;
}
export interface FieldChangeEvent {
  id: string;
  organizationId: string;
  projectId: string;
  monitorId: string;
  changedAt: Date;
  generation: number;
  changes: RedactedFieldChange[];
}
export interface ServerMetricReading {
  serverId: string;
  t: Date;
  cpu: number;
  memUsed: number;
  memCached: number;
  swapUsed: number;
  diskUsed: number;
  diskTotal: number;
  diskReadBps: number;
  diskWriteBps: number;
  netRxBps: number;
  netTxBps: number;
  load1: number;
  load5: number;
  load15: number;
}
export interface InvestigationProviderEvent {
  id: string;
  at: string;
  provider: string;
  component?: string | null;
  level: "operational" | "degraded" | "outage" | "maintenance";
  title?: string;
  summary?: string;
  url?: string;
}
interface InvestigationItemBase {
  id: string;
  at: string;
  links: InvestigationLink[];
}
export type InvestigationItem =
  | (InvestigationItemBase & { source: "diagnostics"; kind: "diagnostic"; monitor: InvestigationMonitorRef; regions: RegionResult[] })
  | (InvestigationItemBase & {
      source: "checks"; kind: "check"; monitor: InvestigationMonitorRef; region: string; ok: boolean;
      statusCode: number | null; latencyMs: number | null; error: string | null;
    })
  | (InvestigationItemBase & { source: "fieldChanges"; kind: "field_change"; monitor: InvestigationMonitorRef; changes: RedactedFieldChange[] })
  | (InvestigationItemBase & { source: "mcpContract"; kind: "mcp_contract_change"; monitor: InvestigationMonitorRef; severity: McpDrift["severity"]; changes: string[]; drift: McpDrift[] })
  | (InvestigationItemBase & {
      source: "relatedIncidents"; kind: "related_incident";
      incident: { id: string; number: number | null; title: string; status: IncidentStatus; severity: IncidentSeverity; startedAt: string; resolvedAt: string | null };
      monitor: InvestigationMonitorRef | null;
    })
  | (InvestigationItemBase & { source: "serverReadings"; kind: "server_reading"; server: InvestigationServerRef; reading: ServerMetricReading })
  | (InvestigationItemBase & { source: "providerStatus"; kind: "provider_status"; event: InvestigationProviderEvent });
/**
 * One incident's correlated evidence. The timeline is raw evidence in timestamp order; ordering is not a causality
 * claim and this model never sets, suggests or changes a root cause.
 */
export interface IncidentInvestigation {
  incidentId: string;
  projectId: string;
  window: InvestigationWindow;
  generatedAt: string;
  scope: {
    monitor: InvestigationMonitorRef | null;
    upstreamMonitors: InvestigationMonitorRef[];
    servers: InvestigationServerRef[];
  };
  sources: Record<InvestigationSourceName, InvestigationSourceState>;
  items: InvestigationItem[];
  truncated: boolean;
}

export interface AlertChannel {
  id: string;
  organizationId: string;
  projectId: string | null;
  type: ChannelType;
  name: string;
  config: Record<string, unknown>;
  enabled: boolean;
  /** New monitors of the project start out alerting this channel. */
  autoEnable: boolean;
  createdAt: Date;
}
export type NewChannel = Pick<AlertChannel, "type" | "name" | "config" | "enabled"> & Partial<Pick<AlertChannel, "autoEnable">>;
export type ChannelPatch = Partial<Pick<AlertChannel, "name" | "config" | "enabled" | "autoEnable">>;

export interface AlertDelivery {
  id: string;
  organizationId: string;
  projectId: string | null;
  channelId: string | null;
  channelName: string;
  channelType: string;
  /** incident.opened | incident.resolved | incident.reminder | incident.escalated | incident.group | incident.group.recovered | incident.muted | test | subscribers */
  kind: string;
  incidentId: string | null;
  monitorName: string | null;
  ok: boolean;
  error: string | null;
  /** Preformatted message of a grouped chat summary, kept so retries send the same text. */
  groupMessage?: string | null;
  /** Incidents a grouped chat summary covered, so the delivery log shows its members. */
  groupedIncidents?: GroupedIncident[] | null;
  /** null on rows written before delivery states existed; read those through `ok` */
  status: DeliveryStatus | null;
  /** the reason in words, e.g. "failed: HTTP 500", "skipped: channel disabled" */
  statusMessage: string | null;
  claimedAt: Date | null;
  /** Persisted before routed email quota is attempted; interrupted retries must not charge again. */
  emailQuotaAttempted?: boolean;
  /** when the incident was acknowledged after this alert went out */
  acknowledgedAt: Date | null;
  /** how many times delivery was tried (failed incident alerts are retried a few times) */
  attempts: number;
  createdAt: Date;
}
export type DeliveryStatus = "pending" | "sending" | "sent" | "failed" | "skipped";
export type NewDelivery = Omit<AlertDelivery, "id" | "createdAt" | "attempts" | "projectId" | "channelId" | "incidentId" | "monitorName" | "error" | "status" | "statusMessage" | "claimedAt" | "acknowledgedAt" | "emailQuotaAttempted"> &
  Partial<Pick<AlertDelivery, "projectId" | "channelId" | "incidentId" | "monitorName" | "error" | "status" | "statusMessage">>;

/** A repeat alert whose claim this worker won: the incident, its monitor and the project's settings. */
export interface ReminderDue {
  incident: Incident;
  monitor: Monitor;
  project: ProjectAlerting;
  /** which repeat this is, starting at 1 */
  number: number;
}
export interface EscalationDue {
  incident: Incident;
  monitor: Monitor;
  step: EscalationStep;
  /** which level this is, starting at 1 */
  level: number;
}

export type GroupedIncident = { id: string; monitorName: string; title: string; monitorId?: string | null; kind?: "incident.opened" | "incident.resolved" };

export interface DeliveryRetry {
  delivery: AlertDelivery;
  /** Null for grouped chat summaries, which cover several incidents. */
  incident: Incident | null;
  monitor: Monitor | null;
  channel: AlertChannel;
  /** External (inbound) alerts have no monitor; this is the alert state the retry is for. */
  inbound?: InboundAlert | null;
}

export interface InboundIntegration {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  source: InboundSource;
  /** Channels chosen by an operator; payloads cannot change them. */
  channelIds: string[];
  /** SHA-256 of the credential, never the credential itself. */
  tokenHash: string;
  /** Short non-secret prefix shown to operators to tell credentials apart. */
  tokenHint: string;
  enabled: boolean;
  revokedAt: Date | null;
  lastEventAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export type NewInboundIntegration = Pick<InboundIntegration, "name" | "source" | "channelIds" | "tokenHash" | "tokenHint"> & { enabled?: boolean };
export type InboundIntegrationPatch = Partial<Pick<InboundIntegration, "name" | "channelIds" | "enabled" | "tokenHash" | "tokenHint">>;
export interface InboundAlert {
  id: string;
  organizationId: string;
  projectId: string;
  integrationId: string;
  source: InboundSource;
  identity: string;
  state: InboundAlertState;
  startsAt: Date;
  endsAt: Date | null;
  summary: string;
  labels: Record<string, string>;
  lastEventAt: Date;
  incidentId: string | null;
  /** Maintenance held back the opening of the current occurrence; the first repeat after the window sends it. */
  openingSuppressed: boolean;
  createdAt: Date;
  updatedAt: Date;
}
export type NormalizedInboundAlert = {
  identity: string;
  state: InboundAlertState;
  startsAt: Date;
  endsAt: Date | null;
  /** The event's own state-change time: start for firing, end (or start) for resolved. */
  eventAt: Date;
  summary: string;
  labels: Record<string, string>;
};
export type InboundAlertTransition = {
  action: "opened" | "resolved" | "duplicate" | "ignored";
  reason?: string;
  alert: InboundAlert;
  incident: Incident | null;
  /** Set on a lifecycle transition that should notify the selected channels, and on the first repeat after a window that held the opening back. */
  notify: "opened" | "resolved" | null;
};
export type AlertGroupEventInput = {
  organizationId: string;
  projectId: string;
  channelId: string;
  /** "project" or "tag:<name>"; computed per authorized destination. */
  groupKey: string;
  label: string;
  incidentId: string;
  monitorId?: string | null;
  monitorName: string;
  incidentTitle: string;
  startedAt: Date;
  kind: "incident.opened" | "incident.resolved";
  updateIntervalMin: number;
  repeatIntervalMin: number | null;
  /** Reuse an existing delivery row when a first alert is re-evaluated after routing recovers. */
  firstDeliveryId?: string;
};
export type AlertGroupEventResult = {
  action: "first" | "added" | "recovered" | "duplicate" | "unmanaged";
  groupId: string;
  firstDeliveryId: string | null;
  /** Pending row created for a first failure, ready to claim and send now. */
  queued?: AlertDelivery;
};
export interface AlertGroup {
  id: string;
  organizationId: string;
  projectId: string;
  channelId: string;
  groupKey: string;
  label: string;
  status: "active" | "resolved";
  cycle: number;
  updateIntervalMin: number;
  repeatIntervalMin: number | null;
  startedAt: Date;
  lastSentAt: Date | null;
  nextUpdateAt: Date | null;
  nextRepeatAt: Date | null;
  closedAt: Date | null;
}
export interface AlertGroupMember {
  id: string;
  groupId: string;
  incidentId: string;
  monitorId: string | null;
  monitorName: string;
  incidentTitle: string;
  cycle: number;
  active: boolean;
  notifiedActive: boolean;
  firstDeliveryId: string | null;
}
export interface AlertGroupClaim {
  group: AlertGroup;
  members: AlertGroupMember[];
  channel: AlertChannel | null;
  now: Date;
}
export interface AlertGroupFlushPlan {
  /** Grouped summary rows to queue as pending deliveries. */
  deliveries: NewDelivery[];
  /** Final rows (for example skipped disabled channels) to write in the same transaction. */
  finished?: NewDelivery[];
  lastSentAt?: Date | null;
  nextUpdateAt: Date | null;
  nextRepeatAt: Date | null;
  close?: boolean;
  /** Current cycle members whose last-notified state changes. */
  notify?: { id: string; notifiedActive: boolean }[];
  /** Members this destination is no longer authorized to receive: keep them out of future summaries. */
  mute?: string[];
}

export interface WorkspaceSettings {
  alertLogRetentionDays: number;
  checkRetentionDays: number;
  /** email the owners a summary of the previous month */
  monthlyReport: boolean;
}

export type MaintenanceRecurrence = { frequency: "daily" | "weekly"; timeZone: string; until: string };

export interface MaintenanceWindow {
  seriesId?: string | null;
  recurrence?: MaintenanceRecurrence | null;
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  startsAt: Date;
  endsAt: Date;
  /** empty = every monitor in the project */
  monitorIds: string[];
  createdAt: Date;
}
export type NewMaintenance = Pick<MaintenanceWindow, "name" | "startsAt" | "endsAt" | "monitorIds" | "recurrence">;

export interface StatusPage {
  id: string;
  organizationId: string;
  projectId: string;
  slug: string;
  title: string;
  customDomain: string | null;
  theme: string;
  showLatency: boolean;
  /** optional website the page header links to (http/https) */
  externalUrl: string | null;
  /** the owner asked to leave OpenUptime's name and mark off the page and its mails (only honoured where the plan allows it) */
  hideBranding: boolean;
  /** uptime bars: green at or above `uptimeOkPct`, amber at or above `uptimeWarnPct`, red below (percent) */
  uptimeOkPct: number;
  uptimeWarnPct: number;
  /** the public MCP tools may serve this page */
  mcpEnabled: boolean;
  /** hours before maintenance starts that subscribers are reminded; 0 = never */
  maintenanceReminderHours: number;
  /** the owner's stylesheet for the public page; null = none */
  customCss: string | null;
  createdAt: Date;
}
export type NewStatusPage = { slug: string; title: string; theme?: string; showLatency?: boolean; externalUrl?: string | null; hideBranding?: boolean };
export type StatusPagePatch = Partial<Pick<StatusPage, "title" | "theme" | "showLatency" | "externalUrl" | "hideBranding" | "uptimeOkPct" | "uptimeWarnPct" | "mcpEnabled" | "maintenanceReminderHours" | "customCss">>;
export type PageComponentInput = { monitorId: string; groupName?: string };
export interface Subscriber {
  id: string;
  email: string;
  confirmedAt: Date | null;
  createdAt: Date;
}
export interface SubscriberTarget {
  email: string;
  locale: string | null;
  token: string;
  slug: string;
  title: string;
  /** the page asks to hide OpenUptime's branding; the plan decides whether that is honoured */
  hideBranding: boolean;
  /** components the subscriber chose; empty = everything on the page */
  monitorIds: string[];
}

/** A maintenance window whose subscribers are due a reminder; the reminder was claimed for the caller alone. */
export interface MaintenanceReminder {
  window: MaintenanceWindow;
  page: StatusPage;
  subscribers: SubscriberTarget[];
}

/** One component's month, for the monthly report. */
export interface MonthlyComponent {
  name: string;
  /** percent, null when nothing was checked */
  uptime: number | null;
  downtimeMinutes: number;
  incidents: number;
}
export interface StatusBoard {
  /** granularity of each component's `days` */
  bucket: "hour" | "day";
  components: {
    id: string;
    name: string;
    group: string;
    status: MonitorStatus | "unknown";
    uptime90d: number | null;
    /** uptime over the last 7 and 30 days, from the daily buckets; null while the history is hourly or empty */
    uptime7d: number | null;
    uptime30d: number | null;
    days: { day: string; uptime: number }[];
  }[];
  /** unresolved incidents of the page, newest first; `updates` holds the public ones only */
  incidents: IncidentWithUpdates[];
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  createdAt: Date;
  metadata: string | null;
}
export interface UserProfile {
  name: string;
  email: string;
  locale: string | null;
  emailVerified: boolean;
  twoFactorEnabled: boolean | null;
}
export interface OwnedWorkspace {
  id: string;
  name: string;
  /** number of members, owner included */
  members: number;
}
export interface AccountExport {
  user: { id: string; name: string; email: string; emailVerified: boolean; locale: string | null; twoFactorEnabled: boolean | null; createdAt: Date } | null;
  sessions: unknown[];
  workspaces: unknown[];
}
export interface PushDevice {
  id: string;
  userId: string;
  token: string;
  platform: string;
  environment: "sandbox" | "production";
  locale: string | null;
  name: string | null;
  /** the person opted in to critical alerts for this device */
  critical: boolean;
  /** browser subscriptions only (platform "web"): the token is the push endpoint, and these are its encryption keys */
  p256dh: string | null;
  auth: string | null;
  createdAt: Date;
  lastSeenAt: Date;
}
/** `critical` left out keeps the stored value (false for a new device). */
export type NewPushDevice = Pick<PushDevice, "token" | "platform" | "environment"> & { locale?: string | null; name?: string | null; critical?: boolean; p256dh?: string | null; auth?: string | null };

export interface Counts {
  monitors: number;
  incidents: number;
  "status-pages": number;
  alerting: number;
}

// ── servers (agent-reported metrics) ─────────────────────────────────────────
/** Report intervals an agent may use, in seconds. */
export const SERVER_INTERVALS = [30, 60, 120, 300] as const;
export const DEFAULT_SERVER_INTERVAL_SEC = 60;
/** Raw metric rows older than this are purged. */
export const SERVER_METRIC_RETENTION_DAYS = 7;

export interface ServerMetrics {
  /** percent of all cores, 0-100 */
  cpu: number;
  memUsed: number;
  memCached: number;
  swapUsed: number;
  load1: number;
  load5: number;
  load15: number;
  diskReadBps: number;
  diskWriteBps: number;
  netRxBps: number;
  netTxBps: number;
}
export interface ServerDisk { device: string; mount: string; fs: string; total: number; used: number }
export interface ServerInterface { name: string; mac: string; ipv4: string[]; ipv6: string[]; rxBps: number; txBps: number }
/** What the latest report said, kept whole on the server row. */
export interface ServerSnapshot {
  at: string;
  /** names the report, so a retry of it is recognised; agents before 0.1.9 send none */
  reportId?: string;
  platformVersion?: string;
  uptimeSec?: number;
  metrics: ServerMetrics;
  disks: ServerDisk[];
  interfaces: ServerInterface[];
}
export interface ServerHost {
  hostname: string;
  os: string;
  platform: string;
  kernel: string;
  arch: string;
  cpuModel: string;
  cores: number;
  memTotal: number;
  swapTotal: number;
  bootTime: Date | null;
  agentVersion: string;
}
export interface Server extends ServerHost {
  id: string;
  organizationId: string;
  projectId: string;
  monitorId: string | null;
  machineId: string;
  name: string;
  tags: string[];
  intervalSec: number;
  lastSeenAt: Date | null;
  snapshot: ServerSnapshot | null;
  createdAt: Date;
}
export type ServerPatch = Partial<Pick<Server, "name" | "tags" | "intervalSec" | "monitorId">>;
export type ServerAlertMetric = "cpu" | "memory" | "disk";
/** A per-server usage rule: warn when a reading stays at or above the threshold for consecutive reports. */
export interface ServerAlertRule {
  id: string;
  serverId: string;
  metric: ServerAlertMetric;
  /** the mount for disk rules, empty for CPU and memory */
  mount: string;
  /** percentage at or above which a report counts as high */
  threshold: number;
  /** consecutive high reports that open a warning */
  consecutiveReports: number;
  /** consecutive low reports that clear an active warning */
  recoveryReports: number;
  /** empty = every channel of the project and workspace */
  channelIds: string[];
  aboveStreak: number;
  belowStreak: number;
  active: boolean;
  activeSince: Date | null;
  /** report identifier last evaluated for this rule */
  lastReportId: string | null;
  createdAt: Date;
}
export type ServerAlertRuleInput = Pick<ServerAlertRule, "metric" | "mount" | "threshold" | "consecutiveReports" | "recoveryReports" | "channelIds">;
/** A warning opened or recovered by one accepted report, returned with the report so it can be notified once. */
export interface ServerAlertTransition {
  rule: ServerAlertRule;
  kind: "triggered" | "recovered";
  /** the percentage reading that caused the transition */
  value: number;
  at: Date;
}
export interface ServerReportResult {
  /** false when the current snapshot or retained metric already held this reportId, so nothing was written or evaluated */
  stored: boolean;
  transitions: ServerAlertTransition[];
}
/** One point of a metric chart: averages over the bucket starting at `t`. */
export interface ServerMetricPoint {
  t: Date;
  cpu: number;
  memUsed: number;
  swapUsed: number;
  diskUsed: number;
  diskTotal: number;
  diskReadBps: number;
  diskWriteBps: number;
  netRxBps: number;
  netTxBps: number;
  load1: number;
}

// ── outbound probes (enrolled by a project, polling for private-network jobs) ─────────────────────────────
export interface EnrolledProbe {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  region: string;
  tokenHint: string;
  capabilities: string[];
  version: string;
  lastSeenAt: Date | null;
  lastClaimAt: Date | null;
  lastResultAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  rotatedAt: Date | null;
  revokedAt: Date | null;
}
export type NewEnrolledProbe = Pick<EnrolledProbe, "organizationId" | "projectId" | "name" | "region" | "tokenHint"> & { tokenHash: string };
export type ProbeJobState = "pending" | "leased" | "completed" | "expired" | "cancelled";
/**
 * The bounded outcome a probe may submit for a job; it never carries raw response bodies or credentials beyond
 * diagnostics, except for the small redacted preview explicitly requested by a one-shot HTTP response test.
 */
export type ProbeJobOutcome = {
  ok: boolean;
  statusCode?: number;
  latencyMs?: number;
  error?: string;
  inconclusive?: boolean;
  degraded?: boolean;
  diagnosis?: CheckDiagnosis;
  steps?: ApiStepResult[];
  fieldValues?: Record<string, FieldValue>;
  responsePreview?: { body: string; truncated: boolean };
};
export interface ProbeJob {
  id: string;
  probeId: string;
  organizationId: string;
  projectId: string;
  monitorId: string | null;
  region: string;
  payload: Record<string, unknown>;
  state: ProbeJobState;
  leaseToken: string | null;
  leaseUntil: Date | null;
  attempts: number;
  expiresAt: Date;
  result: ProbeJobOutcome | null;
  createdAt: Date;
  completedAt: Date | null;
}
export type NewProbeJob = Pick<ProbeJob, "probeId" | "organizationId" | "projectId" | "monitorId" | "region" | "payload" | "expiresAt">;
export type ProbeJobCompletion = "accepted" | "duplicate" | "stale" | "expired" | "revoked" | "not_found";
export type ProbeJobSnapshot = Pick<ProbeJob, "id" | "probeId" | "state" | "result" | "expiresAt" | "leaseUntil">;

export interface Repo {
  // ── workspaces, users, projects ──────────────────────────────────────────────
  isMember(userId: string, orgId: string): Promise<boolean>;
  /** Has this address been invited to a workspace and not answered yet (case-insensitive)? */
  hasPendingInvitation(email: string): Promise<boolean>;
  /** The member's role in the workspace (owner, admin, member), or null when they are not a member. */
  memberRole(userId: string, orgId: string): Promise<string | null>;
  /** The workspace a user belongs to (first found), for API keys without one. */
  anyWorkspaceOf(userId: string): Promise<string | null>;
  /** True while the user's grant to this OAuth client is on file (deleting it revokes the agent at once). */
  hasOAuthConsent(userId: string, clientId: string): Promise<boolean>;
  /** Registers an OAuth protected resource (identifier = its URL) if it is not there yet. */
  ensureOAuthResource(identifier: string, name: string, scopes: string[]): Promise<void>;
  /** Every workspace a user belongs to (for picking one when authorizing an agent). */
  workspacesOf(userId: string): Promise<{ id: string; name: string }[]>;
  organization(orgId: string): Promise<Organization | null>;
  userProfile(userId: string): Promise<UserProfile | null>;
  setUserLocale(userId: string, locale: string): Promise<void>;
  /** Stored language of the account with this e-mail, if any. */
  localeByEmail(email: string): Promise<string | null>;
  /** Language of the workspace owner. */
  ownerLocale(orgId: string): Promise<string | null>;
  exportAccount(userId: string): Promise<AccountExport>;
  counts(orgId: string, projectId: string): Promise<Counts>;
  /** Monitors of the workspace (every project) that are not paused: what a plan's monitor cap counts. */
  /** Monitors that are not paused, leaving out the ones that back a server: those count against the server cap instead. */
  activeMonitorCount(orgId: string): Promise<number>;
  cachedRdap(key: string, load: () => Promise<RdapCacheEntry>, refreshAheadMs?: number): Promise<RdapCacheEntry>;

  /** Workspaces this user owns (for the account-deletion guard). */
  ownedWorkspaces(userId: string): Promise<OwnedWorkspace[]>;
  deleteWorkspaces(ids: string[]): Promise<void>;
  /** A personal workspace with its default project. */
  createPersonalWorkspace(w: { id: string; name: string; slug: string; ownerId: string }): Promise<void>;
  /** Workspace to activate on sign-in: the previous session's if still a member, else the most recently joined. */
  preferredWorkspace(userId: string): Promise<string | null>;

  listProjects(orgId: string, scope: Scope): Promise<Pick<Project, "id" | "name" | "createdAt">[]>;
  countProjects(orgId: string): Promise<number>;
  /** Per project (within the key's scope): monitors, monitors that are down and unresolved incidents. */
  projectOverview(orgId: string, scope: Scope): Promise<ProjectOverview[]>;
  createProject(orgId: string, name: string): Promise<Project>;
  renameProject(orgId: string, id: string, name: string): Promise<Project | null>;
  deleteProject(orgId: string, id: string): Promise<void>;
  /** The requested project if it belongs to the workspace, else the oldest (created on first use). */
  resolveProject(orgId: string, wanted?: string): Promise<string>;

  // ── monitors ─────────────────────────────────────────────────────────────────
  /** One project, or several (the "All projects" view: the caller passes the ids it may see). */
  listMonitors(orgId: string, projectId: string | string[]): Promise<MonitorListItem[]>;
  exportMonitors(orgId: string, projectId: string): Promise<Monitor[]>;
  getMonitor(orgId: string, id: string, scope: Scope): Promise<Monitor | null>;
  monitorDetail(orgId: string, monitorId: string, scope: Scope): Promise<MonitorDetail | null>;
  createMonitor(orgId: string, projectId: string, input: NewMonitor): Promise<Monitor>;
  /**
   * Create one monitor only while it fits the active-monitor cap (`maxActive` null = no cap), counted and inserted in
   * one transaction behind a per-workspace advisory lock shared with import and resume, so concurrent creates cannot
   * both slip past the cap. A refusal writes nothing and answers the count it saw.
   */
  createMonitorWithinCap(orgId: string, projectId: string, input: NewMonitor, maxActive: number | null): Promise<Monitor | { limit: MonitorCapLimit }>;
  importMonitors(orgId: string, projectId: string, inputs: ImportMonitor[], options: { preview: boolean; maxActive: number | null }): Promise<ImportBatch>;

  // ── JSON inventories ─────────────────────────────────────────────────────────
  listInventories(orgId: string, projectId: string | string[], scope: Scope): Promise<MonitorInventory[]>;
  getInventory(orgId: string, id: string, scope: Scope): Promise<MonitorInventory | null>;
  inventoryBySource(orgId: string, projectId: string, source: string): Promise<MonitorInventory | null>;
  /** True when a monitor already uses this source namespace in the project. */
  monitorSourceExists(orgId: string, projectId: string, source: string): Promise<boolean>;
  /** Source namespaces reserved by inventories or existing monitors in the project. */
  reservedInventorySources(orgId: string, projectId: string): Promise<string[]>;
  /** Source namespaces owned by inventory connections in the project. */
  inventorySources(orgId: string, projectId: string): Promise<string[]>;
  /** Returns null when another inventory of the project already uses the source namespace, the limit when the workspace is full. */
  createInventory(orgId: string, projectId: string, input: NewMonitorInventory, maxPerWorkspace: number): Promise<MonitorInventory | { limit: number } | null>;
  updateInventory(orgId: string, id: string, scope: Scope, patch: MonitorInventoryPatch, expectedUpdatedAt: Date): Promise<MonitorInventory | null>;
  deleteInventory(orgId: string, id: string, scope: Scope): Promise<boolean>;
  /** Record a retrieval/validation/sync attempt without changing the connection's configuration timestamp. */
  recordInventoryAttempt(orgId: string, id: string, attempt: { at: Date; expectedUpdatedAt: Date; fetched?: boolean; synced?: boolean; error?: string | null }): Promise<MonitorInventory | null>;
  /** Atomically lease due periodic refreshes, advancing each row's next due time by its interval. */
  claimDueInventories?(limit: number): Promise<MonitorInventory[]>;
  /** Apply creates, edits and explicit removals atomically, re-checking capacity and the previewed state under lock. */
  applyInventory(orgId: string, projectId: string, inventoryId: string, input: InventoryApplyInput): Promise<InventoryApplyResult>;
  updateMonitor(orgId: string, id: string, scope: Scope, patch: MonitorPatch): Promise<Monitor | null>;
  /**
   * `updateMonitor` with the active-monitor cap re-checked in the same transaction (same per-workspace lock as
   * create/import) when the patch would count a monitor that does not count yet, such as a resume. A refusal writes
   * nothing; null means no such monitor in scope, as with `updateMonitor`.
   */
  updateMonitorWithinCap(orgId: string, id: string, scope: Scope, patch: MonitorPatch, maxActive: number | null): Promise<Monitor | { limit: MonitorCapLimit } | null>;
  deleteMonitor(orgId: string, id: string, scope: Scope): Promise<void>;
  /** Which of `ids` belong to the workspace (and the key's projects). */
  ownedMonitorIds(orgId: string, ids: string[], scope: Scope): Promise<string[]>;
  monitorByHeartbeatToken(token: string): Promise<Monitor | null>;
  /** Count a completed result against the latest stored streak, not its pre-check snapshot. */
  recordRecoveryProgress(m: Monitor, ok: boolean): Promise<{ successes: number; ready: boolean } | null>;
  /** Lock and verify the latest recovery streak, then resolve outage incidents and change state atomically. */
  completeRecovery(m: Monitor, status: "up" | "degraded", consecutiveSlow: number): Promise<Incident[] | null>;

  // ── checking ─────────────────────────────────────────────────────────────────
  /**
   * Atomically lease due monitors; concurrent callers never get the same monitor. The next due time moves one interval past
   * the previous *scheduled* time (not the time the check finished), so a fixed cron tick never skips a whole interval.
   */
  claimDue(limit: number): Promise<Monitor[]>;
  monitorsByIds(ids: string[]): Promise<Monitor[]>;
  /**
   * Mark claimed runs as started by their monotonic generation. Older generations are discarded, even after a newer
   * run; `token` is the leased deadline, retained for old messages and heartbeat validation.
   */
  beginRuns(runs: { id: string; token: Date; generation?: number }[]): Promise<string[]>;
  /** Hand claimed monitors back, due right now, when their work could not be queued. Monitors that moved on since are left alone. */
  releaseClaims(runs: { id: string; token: Date }[]): Promise<void>;
  /** Atomically accept a ping using current configuration and renew its deadline; null if paused or deleted. */
  recordHeartbeatObservation(m: Monitor): Promise<Monitor | null>;
  /** Persist a bounded observation independently of mutable alert/incident state. False rejects a stale or duplicate run. */
  recordObservation(m: Monitor, result: { ok: boolean; latencyMs?: number | null; degraded?: boolean }, options?: { generation?: number; heartbeatPing?: boolean }): Promise<boolean>;
  /** All durations are milliseconds; unknown is never implicitly counted as healthy. */
  timeCoverage(orgId: string, monitorId: string, scope: Scope, days: 7 | 30, now?: Date): Promise<TimeCoverage | null>;
  /** Store a raw result and fold it into its hourly rollup. */
  recordCheck(r: NewCheck): Promise<void>;
  /** Merge one probe contact or capability observation into the bounded shared record. */
  recordProbeStatus(update: ProbeStatusUpdate): Promise<void>;
  /** The stored observations of the probes in the named regions; probes without a row are absent. */
  listProbeStatus(regions: string[]): Promise<ProbeStatus[]>;
  /** Check results per probe region since `since`, for the given projects only. */
  regionWorkload(orgId: string, projectId: string | string[], since: Date): Promise<RegionWorkload[]>;
  /**
   * Store one raw result per region of a run checked from several, and fold the run into the hourly rollup once, as
   * `summary` (the verdict across regions), so uptime counts runs and not regions.
   */
  recordRegionResults(monitorId: string, results: RegionResult[], summary: { ok: boolean; latencyMs?: number | null }): Promise<void>;
  acceptDomainExpiry(snapshot: Monitor, expiry: DomainExpiry): Promise<boolean>;
  /**
   * Run one OAuth refresh for this monitor at a time under a short-lived lease, outside any transaction (the token
   * request may be slow). Returns null when another refresh holds the lease or the configuration changed.
   */
  withMcpOAuth<T>(snapshot: Monitor, apply: (repo: Repo, current: Monitor) => Promise<T>): Promise<T | null>;
  /** Serialize result application on its monitor row; external notifications must wait for commit. */
  withMonitorResult<T>(snapshot: Monitor, apply: (repo: Repo, current: Monitor) => Promise<T>): Promise<T | null>;
  /** Serialize field baselines and durable notification tasks against edits and concurrent results. */
  withFieldResult<T>(snapshot: Monitor, apply: (repo: Repo, current: Monitor) => Promise<T>): Promise<T | null>;
  setFieldBaseline(id: string, values: Record<string, FieldValue>, generation: number): Promise<void>;
  /** Serialize MCP result application on its monitor row, with its configuration fences; external notifications must wait for commit. */
  withMcpResult<T>(snapshot: Monitor, apply: (repo: Repo, current: Monitor) => Promise<T>): Promise<T | null>;
  /** Accept bounded MCP diagnostics and, once, the discovery baseline, only for the current configuration. */
  acceptMcpObservation(snapshot: Monitor, observation: McpObservation, options?: { generation?: number; ok?: boolean }): Promise<boolean>;
  /** Accept exactly the reviewed discovery by observation ID and schema hash; invalidates in-flight checks. */
  acceptMcpBaseline(orgId: string, id: string, scope: Scope, expected: { observationId: string; schemaHash: string }): Promise<{ status: "accepted"; monitor: Monitor } | { status: "not_found" | "stale" | "incomplete" }>;
  /** Compatibility name: still requires the exact reviewed snapshot; never approves a future discovery. */
  resetMcpBaseline(orgId: string, id: string, scope: Scope, expected: { observationId: string; schemaHash: string }): Promise<Monitor | null>;
  rotateMcpRefreshToken(snapshot: Monitor, oldToken: string, newToken: string): Promise<boolean>;
  mcpHistory(orgId: string, id: string, scope: Scope, options?: { days?: 7 | 30; limit?: number; before?: Date }): Promise<McpHistory | null>;
  /** Raw numeric metric points of one HTTP monitor, oldest first. Retention is the raw-check retention of its workspace. */
  metricHistory(orgId: string, id: string, scope: Scope, options?: { days?: 1 | 7 | 30; limit?: number; before?: Date }): Promise<MonitorMetricHistory | null>;
  enqueueMcpAlerts(tasks: NewMcpAlertTask[]): Promise<void>;
  enqueueFieldAlerts(tasks: (NewFieldAlertTask | NewMetricAlertTask)[]): Promise<void>;
  /** An expired lease counts as an attempt; once that uses up `maxAttempts` (default 3) the task fails for good instead of being leased again. */
  claimMcpAlerts(limit: number, monitorId?: string, options?: { maxAttempts?: number }): Promise<DurableAlertTask[]>;
  /** "failed" is terminal: the task stops blocking later alerts to the same recipient and its log row ages out normally. */
  finishMcpAlert(id: string, leaseToken: string, result: { status: "sent" | "skipped" | "retry" | "failed"; error?: string; retryInSec?: number }): Promise<boolean>;
  renewMcpAlertLease(id: string, leaseToken: string): Promise<boolean>;
  settleMcpAlertQuota(id: string, leaseToken: string, decision: "granted" | "denied"): Promise<boolean>;
  markMcpAlertQuota(id: string, leaseToken: string): Promise<boolean>;
  setMonitorState(id: string, state: MonitorState): Promise<void>;
  /** Is a maintenance window of the monitor's project covering it right now? */
  underMaintenance(m: Pick<Monitor, "id" | "organizationId" | "projectId">): Promise<boolean>;
  /** Delete raw results and alert history past each workspace's retention, and old rollups. */
  purgeExpired(): Promise<void>;
  /**
   * Lease a named periodic task once per `windowSec` across workers. A worker that disappears while holding it
   * makes it available again after `leaseSec`; call `finishPeriodicWork` on success. Without it the work
   * runs again once the lease ends.
   */
  claimPeriodicWork(key: string, o: { windowSec: number; leaseSec: number }): Promise<boolean>;
  /** End a periodic-work lease: success starts the next window now, failure makes the work due again right away. */
  finishPeriodicWork(key: string, ok: boolean): Promise<void>;
  /** Fixed-window counter shared across isolates; true while within `limit`. */
  withinLimit(key: string, limit: number, windowSec: number): Promise<boolean>;

  // ── incidents ────────────────────────────────────────────────────────────────
  /** One project, or several (the "All projects" view): the newest 100, newest first, then any older open ones (up to 500). */
  listIncidents(orgId: string, projectId: string | string[]): Promise<IncidentWithMonitor[]>;
  /** Is the incident in one of the projects the key may read? */
  incidentVisible(orgId: string, id: string, scope: Scope): Promise<boolean>;
  incidentDetail(orgId: string, id: string, scope: Scope): Promise<IncidentDetail | null>;
  /** Bounded, redacted field-change history for monitors in one project and time window: the ones closest to `anchor`, oldest first. */
  fieldChangeHistory(orgId: string, projectId: string, monitorIds: string[], from: Date, to: Date, anchor: Date, limit: number): Promise<{ items: FieldChangeEvent[]; truncated: boolean }>;
  /** Store one redacted field-change event; keeps the per-monitor cap and retention bounded. */
  recordFieldChange(orgId: string, projectId: string, monitorId: string, changedAt: Date, generation: number, changes: RedactedFieldChange[]): Promise<void>;
  /** Recorded check results of the project's monitors in a time window: the ones closest to `anchor`, oldest first, bounded. */
  windowChecks(orgId: string, projectId: string, monitorIds: string[], from: Date, to: Date, anchor: Date, limit: number): Promise<{ items: CheckResult[]; truncated: boolean }>;
  /** MCP checks in a time window: whether any were observed, and the ones closest to `anchor` that recorded a contract change, oldest first. */
  mcpContractRows(orgId: string, projectId: string, monitorIds: string[], from: Date, to: Date, anchor: Date, limit: number): Promise<{ items: CheckResult[]; observed: boolean; truncated: boolean }>;
  /** Other incidents of the project overlapping a time window, oldest first, bounded. */
  incidentsOverlapping(orgId: string, projectId: string, from: Date, to: Date, excludeId: string, limit: number): Promise<{ items: Incident[]; truncated: boolean }>;
  /** Raw server readings of the project's servers in a time window: the ones closest to `anchor`, oldest first, bounded. */
  serverMetricReadings(orgId: string, projectId: string, serverIds: string[], from: Date, to: Date, anchor: Date, limit: number): Promise<{ items: ServerMetricReading[]; truncated: boolean }>;
  createIncident(inc: NewIncident, firstUpdate?: NewIncidentUpdate): Promise<Incident>;
  /**
   * Opens an automatic incident unless the monitor already has an open one of that kind (outage or latency): then
   * nothing is written and null comes back, so only the check that really opened it sends the alert.
   */
  openAutoIncident(inc: NewIncident, firstUpdate: NewIncidentUpdate): Promise<Incident | null>;
  /** Set the status (stamping `resolvedAt` when resolved) and append an update. */
  postIncidentUpdate(orgId: string, id: string, u: NewIncidentUpdate): Promise<{ incident: Incident; update: IncidentUpdate } | null>;
  acknowledgeIncident(orgId: string, id: string, userId: string): Promise<Incident | null>;
  /**
   * Mark a resolved incident as a false alarm: the failed runs of its monitor from the last healthy run before the
   * incident up to its resolution are counted as healthy in the check history and the hourly rollup, and the incident
   * is left off status pages. `checks` is how many runs were corrected. Reversible with `clearIncidentFalseAlarm`.
   */
  markIncidentFalseAlarm(orgId: string, id: string, userId: string, reason: string): Promise<FalseAlarmResult>;
  /** Undo `markIncidentFalseAlarm`: the corrected runs count as failed again and the incident is public again. */
  clearIncidentFalseAlarm(orgId: string, id: string): Promise<FalseAlarmResult>;
  /** Sets or clears the root cause and postmortem; fields left out stay as they are. */
  updateIncidentWriteUp(orgId: string, id: string, w: IncidentWriteUp): Promise<Incident | null>;
  /** An unresolved incident of the monitor: an automatic latency one with `slow`, otherwise any other (outage or manual) one. */
  hasOpenIncident(monitorId: string, slow: boolean): Promise<boolean>;
  hadIncidentSince(monitorId: string, since: Date): Promise<boolean>;
  /**
   * Reopens the monitor's automatic outage incident that was resolved at or after `since` (the latest one), appending
   * `body` as an update and replacing its evaluation note (and its diagnostics, when given); acknowledgement, reminders and escalation start over. Incidents a
   * person resolved are left alone. Null when there is none, or when another check reopened it first.
   */
  reopenIncident(monitorId: string, since: Date, body: string, evaluationNote: string, diagnostics?: IncidentDiagnostics | null): Promise<Incident | null>;
  /** Did a person resolve one of the monitor's outage incidents during its current failing streak (since the last passing check)? */
  outageHandledByPerson(monitorId: string): Promise<boolean>;
  /** Unresolved incidents of the monitor: its outage ones, or with `slow` only the automatic latency ones. */
  openIncidents(monitorId: string, slow: boolean): Promise<Incident[]>;
  /** Resolves an open incident; false when it was already resolved (another check got there first). */
  resolveIncident(id: string, body: string): Promise<boolean>;

  // ── alerting ─────────────────────────────────────────────────────────────────
  listChannels(orgId: string, projectId: string | string[]): Promise<AlertChannel[]>;
  getChannel(orgId: string, id: string, scope: Scope): Promise<AlertChannel | null>;
  /** `projectId` null = a workspace-wide channel, shared by every project. */
  createChannel(orgId: string, projectId: string | null, c: NewChannel): Promise<AlertChannel>;
  updateChannel(orgId: string, id: string, scope: Scope, patch: ChannelPatch): Promise<AlertChannel | null>;
  deleteChannel(orgId: string, id: string, scope: Scope): Promise<boolean>;
  /** Enabled channels (the project's own and the workspace-wide ones) that new monitors of the project start out with. */
  autoEnabledChannelIds(orgId: string, projectId: string): Promise<string[]>;
  /** Monitors that list the channel explicitly (a monitor with no list alerts every channel, so it does not count). */
  monitorsUsingChannel(orgId: string, channelId: string, scope: Scope): Promise<{ id: string; name: string }[]>;
  /** Servers whose usage rules list the channel explicitly. */
  serversUsingChannel(orgId: string, channelId: string, scope: Scope): Promise<{ id: string; name: string }[]>;
  /** Enabled channels to alert: the listed ones, or (no list) the project's own plus workspace-wide ones. */
  /** Registers a device for the user; a token that belonged to someone else moves to this user. */
  upsertPushDevice(userId: string, d: NewPushDevice): Promise<PushDevice>;
  listPushDevices(userId: string): Promise<PushDevice[]>;
  /** Removes the user's own device; false when they have no such token. */
  deletePushDevice(userId: string, token: string): Promise<boolean>;
  /** Devices of every member of the workspace. */
  pushDevicesForOrganization(orgId: string): Promise<PushDevice[]>;
  /** APNs said the token is dead: forget it, whoever owns it. */
  deletePushDeviceByToken(token: string): Promise<void>;
  /** Workspaces where the user is owner or admin and that have no push channel yet. */
  managedOrgsWithoutPushChannel(userId: string, type?: "push" | "browser"): Promise<string[]>;
  /**
   * Give workspaces that have no alert channel at all an email channel to the owner's account address, on for new
   * monitors. Only owners whose address is verified, so nobody is mailed because someone else typed their address.
   * Limit it to one owner or one workspace; with neither it covers every workspace. Returns how many were added.
   */
  addDefaultEmailChannels(o?: { ownerId?: string; orgId?: string }): Promise<number>;
  /** Channels to alert; with `withDisabled` the switched-off ones are listed too, so the skip can be recorded. */
  channelsToAlert(orgId: string, o: { channelIds: string[]; projectId?: string | null; withDisabled?: boolean }): Promise<AlertChannel[]>;
  /** Write rows that are already final (skipped, muted, test). Best effort. */
  logDeliveries(rows: NewDelivery[]): Promise<void>;
  /** Write rows as `pending`, ready to be claimed; returns the rows that were stored (none when the log is unavailable). */
  queueDeliveries(rows: NewDelivery[]): Promise<AlertDelivery[]>;
  /** One conditional UPDATE: pending -> sending. Null when another worker holds the row or it is not due. */
  claimDelivery(id: string): Promise<AlertDelivery | null>;
  /** Checkpoint only the current sending attempt; false means this worker no longer owns the claim. */
  markDeliveryEmailQuotaAttempt(id: string, attempts: number): Promise<boolean>;
  /**
   * Close a claimed row. `retryInSec` puts a failed row back to pending for another attempt; null leaves it failed.
   * Only a row still in `sending` is touched, so a late finisher cannot overwrite a sweep's decision.
   */
  finishDelivery(id: string, r: { status: "sent" | "failed" | "skipped"; error: string | null; message: string | null; retryInSec?: number | null; /** the attempt did not reach the provider (routing policy unavailable): do not use up the attempt budget */ keepAttempts?: boolean }): Promise<void>;
  /** Claim failed incident alerts that are due a retry (a few attempts, with backoff). */
  claimRetries(limit: number): Promise<DeliveryRetry[]>;
  /** Housekeeping: hand rows stuck in `sending` back to pending, or fail them after `maxAttempts`. Returns how many moved. */
  sweepStuckDeliveries(o: { stuckSec: number; maxAttempts: number }): Promise<number>;
  /**
   * Which kinds of scheduler housekeeping could have work, in one cheap read. Each flag may be true when there turns out to
   * be nothing to do, never false when there is. Optional: without it every housekeeping step runs on every tick.
   */
  pendingHousekeeping?(): Promise<{ mcpAlerts: boolean; deliveries: boolean; followUps: boolean; alertGroups?: boolean; inventories?: boolean }>;
  /**
   * End this app's database sessions whose transaction has been open longer than `transactionSec` (a worker that died
   * mid-transaction keeps its row locks, and claims skip locked monitors). Returns how many it ended, or null when the
   * database does not let the app see its sessions. Optional: a backend without sessions leaves it out.
   */
  endStuckSessions?(transactionSec: number): Promise<number | null>;
  /** How many unpaused monitors are overdue by more than `overdueSec`. */
  overdueMonitors(overdueSec: number): Promise<number>;
  /** All alerts of one incident, oldest first and including the grouped summaries that covered it, when the incident is in the key's projects. */
  incidentDeliveries(orgId: string, incidentId: string, scope: Scope): Promise<AlertDelivery[]>;
  /** Those of `ids` that are unresolved incidents of the workspace. */
  openIncidentIds(orgId: string, ids: string[]): Promise<string[]>;
  /** Replace what a claimed grouped summary says and covers, when a retry leaves out members that no longer belong in it. */
  rewriteGroupDelivery(id: string, v: { groupMessage: string; groupedIncidents: GroupedIncident[] }): Promise<void>;
  channelsByIds(orgId: string, ids: string[]): Promise<AlertChannel[]>;
  /** Start the incident's repeat and escalation clocks from the project's settings. */
  scheduleFollowUps(incident: Pick<Incident, "id" | "startedAt">, projectId: string): Promise<void>;
  /** Claim up to `limit` repeats that are due; each is returned to exactly one caller, and only the latest missed one is sent. Monitors for which `skip` answers true are left unclaimed (and uncounted). */
  claimReminders(limit: number, skip?: (monitor: Monitor) => Promise<boolean>): Promise<ReminderDue[]>;
  claimEscalations(limit: number): Promise<EscalationDue[]>;
  /**
   * Record an incident open or recovery for one authorized destination's alert group. Serializes concurrent events for
   * the same destination and group key, and creates the immediate delivery row for the first failure in a cycle.
   */
  recordAlertGroupEvent(input: AlertGroupEventInput): Promise<AlertGroupEventResult>;
  /**
   * Lock due groups, let `plan` decide what to send, update group/member state and queue summary rows in one
   * transaction. Concurrent workers each receive different groups. Members are first brought in line with their
   * incidents, so a recovery or reopening that sent no alert event still reaches the next summary.
   */
  flushAlertGroups(limit: number, plan: (claim: AlertGroupClaim) => AlertGroupFlushPlan | Promise<AlertGroupFlushPlan>): Promise<AlertDelivery[]>;
  /** The rules in force for the project: its own when it has them, otherwise the workspace default. */
  getProjectAlerting(orgId: string, projectId: string): Promise<ProjectAlertingState | null>;
  /** `custom: false` puts the project back on the workspace default (the values are then ignored); omitted means true. */
  saveProjectAlerting(orgId: string, projectId: string, v: ProjectAlerting & { custom?: boolean }): Promise<ProjectAlertingState | null>;
  /** Repeat and escalation for projects without settings of their own. */
  getDefaultAlerting(orgId: string): Promise<ProjectAlerting>;
  saveDefaultAlerting(orgId: string, v: ProjectAlerting): Promise<ProjectAlerting>;
  /** Deliveries of the project (and workspace-wide ones), newest first. */
  listDeliveries(orgId: string, projectId: string | string[], o: { limit: number; before?: Date }): Promise<AlertDelivery[]>;

  // ── inbound alerts ───────────────────────────────────────────────────────────
  listInboundIntegrations(orgId: string, projectId: string | string[]): Promise<InboundIntegration[]>;
  getInboundIntegration(orgId: string, id: string, scope: Scope): Promise<InboundIntegration | null>;
  /** Public credential lookup by SHA-256 hash; includes revoked and disabled rows so the caller can refuse them. */
  inboundIntegrationByTokenHash(tokenHash: string): Promise<InboundIntegration | null>;
  createInboundIntegration(orgId: string, projectId: string, input: NewInboundIntegration): Promise<InboundIntegration>;
  updateInboundIntegration(orgId: string, id: string, scope: Scope, patch: InboundIntegrationPatch): Promise<InboundIntegration | null>;
  /** Revoke the credential for good and close the incidents the source left open, without alerting anyone. */
  revokeInboundIntegration(orgId: string, id: string, scope: Scope): Promise<InboundIntegration | null>;
  /** Delete the source with its alert states, closing the incidents it left open. */
  deleteInboundIntegration(orgId: string, id: string, scope: Scope): Promise<boolean>;
  /** Sources that still alert through this channel. A revoked source can never send again, so it does not count. */
  inboundUsingChannel(orgId: string, channelId: string, scope: Scope): Promise<{ id: string; name: string }[]>;
  /** The source behind each of these incidents, for those that are the latest occurrence of an external alert. */
  inboundSourcesOf(orgId: string, incidentIds: string[]): Promise<{ incidentId: string; active: boolean; channelIds: string[] }[]>;
  touchInboundIntegration(id: string, at: Date): Promise<void>;
  /** Current state of every external alert of one integration, newest activity first. */
  listInboundAlerts(orgId: string, integrationId: string, scope: Scope): Promise<InboundAlert[]>;
  /**
   * Apply one normalized inbound event atomically: replay-safe state transitions, internal incident creation
   * and resolution, and current alert state. Returns whether a lifecycle transition happened, or null when the source
   * was revoked or deleted meanwhile. `suppressed` is whether maintenance holds notifications back right now.
   */
  recordInboundAlert(integration: Pick<InboundIntegration, "id" | "organizationId" | "projectId" | "source">, alert: NormalizedInboundAlert, o: { suppressed: boolean }): Promise<InboundAlertTransition | null>;
  /** Delivery rows of the incidents of the integration's current alert states, grouped summaries included, newest first. */
  inboundIntegrationDeliveries(orgId: string, integrationId: string, scope: Scope, limit: number): Promise<AlertDelivery[]>;
  /** Is a project-wide maintenance window (no monitors selected) active now? */
  projectUnderMaintenance(orgId: string, projectId: string): Promise<boolean>;
  /**
   * Confirmed subscribers of the pages showing this monitor. For an incident without a monitor (`monitorId` null) they are
   * those of the pages of `projectId`.
   */
  subscribersFor(orgId: string, monitorId: string | null | undefined, projectId?: string): Promise<SubscriberTarget[]>;
  getSettings(orgId: string): Promise<WorkspaceSettings>;
  saveSettings(orgId: string, patch: Partial<WorkspaceSettings>): Promise<WorkspaceSettings>;

  listMaintenance(orgId: string, projectId: string): Promise<MaintenanceWindow[]>;
  createMaintenance(orgId: string, projectId: string, w: NewMaintenance): Promise<MaintenanceWindow>;
  deleteMaintenance(orgId: string, id: string, scope: Scope): Promise<void>;
  endMaintenance(orgId: string, id: string, scope: Scope): Promise<void>;
  cancelMaintenanceSeries(orgId: string, seriesId: string, scope: Scope): Promise<void>;

  // ── status pages ─────────────────────────────────────────────────────────────
  listStatusPages(orgId: string, projectId: string | string[]): Promise<StatusPage[]>;
  getStatusPage(orgId: string, id: string, scope: Scope): Promise<StatusPage | null>;
  slugTaken(slug: string): Promise<boolean>;
  /** Null when the slug was taken by a concurrent writer. */
  createStatusPage(orgId: string, projectId: string, p: NewStatusPage): Promise<StatusPage | null>;
  updateStatusPage(orgId: string, id: string, scope: Scope, patch: StatusPagePatch): Promise<boolean>;
  deleteStatusPage(orgId: string, id: string, scope: Scope): Promise<boolean>;
  pageComponents(pageId: string): Promise<{ monitorId: string; groupName: string }[]>;
  /** Replace the page's components; monitors not in the workspace (or the key's projects) are dropped. False when the page is outside the workspace or scope. */
  setPageComponents(pageId: string, orgId: string, comps: PageComponentInput[], scope: Scope): Promise<boolean>;
  listSubscribers(orgId: string, pageId: string, scope: Scope): Promise<Subscriber[]>;
  deleteSubscriber(orgId: string, pageId: string, subscriberId: string, scope: Scope): Promise<void>;

  // public read model + subscriptions (no workspace context)
  statusPageBySlug(slug: string): Promise<StatusPage | null>;
  statusBoard(page: StatusPage): Promise<StatusBoard>;
  /** Incidents shown on a page (its monitors', plus manual ones of its project), newest first. */
  pageIncidents(page: StatusPage, o: { limit: number; before?: Date; overlapping?: { from: Date; to: Date } }): Promise<IncidentWithUpdates[]>;
  subscriberCount(pageId: string): Promise<number>;
  /**
   * Adds the address, or finds the row it already has. `token` is the stored one (the given token only for a new row).
   * A pending row takes the newest locale and component choice; a confirmed row is never changed, whoever asks again.
   */
  addSubscriber(s: { pageId: string; email: string; token: string; locale: string; monitorIds?: string[] }): Promise<{ locale: string | null; token: string; confirmed: boolean; created: boolean }>;
  /** Maintenance windows of the page's project that end after `since`, active/upcoming first, closest to now first. */
  pageMaintenance(page: StatusPage, o: { since?: Date; limit: number }): Promise<MaintenanceWindow[]>;
  /** Windows that start within their page's reminder lead time, each claimed once per page; claimed rows come back with their subscribers. */
  claimMaintenanceReminders(limit: number): Promise<MaintenanceReminder[]>;
  /** Gives a claim back, so the next tick sends the reminder again (nothing could be sent). */
  releaseMaintenanceReminder(maintenanceId: string, statusPageId: string): Promise<void>;
  /** Workspaces that want a report for `month` (YYYY-MM) and had none yet; each is claimed once. */
  claimMonthlyReports(month: string, limit: number): Promise<string[]>;
  /** Per-component uptime, downtime and incident count between the two instants. */
  monthlyReport(orgId: string, from: Date, to: Date): Promise<MonthlyComponent[]>;
  /** Emails and locales of the workspace owners. */
  ownerContacts(orgId: string): Promise<{ email: string; locale: string | null }[]>;
  /** Marks the token confirmed; returns the page slug it belongs to (null for unknown tokens). */
  confirmSubscriber(token: string): Promise<string | null>;
  removeSubscriber(token: string): Promise<string | null>;

  // ── servers ──────────────────────────────────────────────────────────────────
  /** The project's agent install key, created on first use. */
  serverAgentKey(orgId: string, projectId: string): Promise<string>;
  /** Replaces the key; agents using the old one are refused from now on. */
  rotateServerAgentKey(orgId: string, projectId: string, key: string): Promise<string>;
  /** Workspace and project an agent key reports into, or null for an unknown key. */
  serverAgentKeyOwner(key: string): Promise<{ orgId: string; projectId: string } | null>;
  serverByMachine(projectId: string, machineId: string): Promise<Server | null>;
  /** Registers a machine; when another report won the race, returns that row and `created: false`. */
  createServer(orgId: string, projectId: string, s: { machineId: string; name: string; tags?: string[]; intervalSec: number; monitorId: string | null; host: ServerHost }): Promise<{ server: Server; created: boolean }>;
  /**
   * Stores a report: host details and snapshot on the row, one metric row for the charts, both or neither, and advances
   * the server's usage rules in the same transaction. `muted` holds alert rules still while a maintenance window covers
   * the server. False (`stored`) when the snapshot or a retained metric already holds this `reportId`; nothing is written then.
   */
  recordServerReport(serverId: string, host: ServerHost, snapshot: ServerSnapshot, diskUsed: number, diskTotal: number, muted?: boolean): Promise<ServerReportResult>;
  /** Usage rules of one server, oldest first. */
  serverAlertRules(serverId: string): Promise<ServerAlertRule[]>;
  /** Replaces a server's usage rules, keeping the state of unchanged targets; null when the server is not in scope. */
  replaceServerAlertRules(orgId: string, projectId: string, serverId: string, rules: ServerAlertRuleInput[]): Promise<ServerAlertRule[] | null>;
  /** Servers of one project, or of several for the "All projects" view. */
  listServers(orgId: string, projectId: string | string[]): Promise<Server[]>;
  /** Servers registered in the workspace, across its projects. */
  serverCount(orgId: string): Promise<number>;
  /** How many of the workspace's servers were registered before this one; a plan's server cap keeps the oldest. */
  serverRank(orgId: string, serverId: string): Promise<number>;
  /** Which of these monitors back a server. */
  serverMonitorIds(orgId: string, monitorIds: string[]): Promise<string[]>;
  /** CPU of each server over the last `minutes`, oldest first, for list sparklines. */
  serverCpuSeries(serverIds: string[], minutes: number): Promise<Record<string, number[]>>;
  server(orgId: string, projectId: string, id: string): Promise<Server | null>;
  updateServer(orgId: string, projectId: string, id: string, patch: ServerPatch): Promise<Server | null>;
  /** Removes the server and its metrics; returns the removed row. */
  deleteServer(orgId: string, projectId: string, id: string): Promise<Server | null>;
  /** Chart points since `from`, averaged per `stepSec` bucket, oldest first. */
  serverMetrics(serverId: string, from: Date, stepSec: number): Promise<ServerMetricPoint[]>;

  // ── outbound probes ──────────────────────────────────────────────────────────
  /** Enrolled probes of one project, or of several for the "All projects" view, revoked ones included. */
  listEnrolledProbes(orgId: string, projectId: string | string[]): Promise<EnrolledProbe[]>;
  /** Registers a probe; null when its region is already in use by an active probe or its token hash collides. */
  createEnrolledProbe(input: NewEnrolledProbe): Promise<EnrolledProbe | null>;
  enrolledProbe(orgId: string, id: string, scope: Scope): Promise<EnrolledProbe | null>;
  /** A probe by its project's region. Revoked rows are only returned with `includeRevoked`. */
  enrolledProbeByRegion(orgId: string, projectId: string, region: string, options?: { includeRevoked?: boolean }): Promise<EnrolledProbe | null>;
  /** The active probe the token belongs to, or null for an unknown, rotated or revoked token. */
  enrolledProbeByTokenHash(tokenHash: string): Promise<EnrolledProbe | null>;
  revokeEnrolledProbe(orgId: string, id: string, scope: Scope, now?: Date): Promise<EnrolledProbe | null>;
  rotateEnrolledProbeToken(orgId: string, id: string, scope: Scope, tokenHash: string, tokenHint: string, now?: Date): Promise<EnrolledProbe | null>;
  /** Records a claim/heartbeat from a probe and its advertised capabilities. Returns false when it was revoked meanwhile. */
  touchEnrolledProbe(probeId: string, info: { at: Date; capabilities: string[]; version: string; claimed?: boolean }): Promise<boolean>;
  /** Records a result or refusal from a probe; never fails a check when the probe was revoked meanwhile. */
  recordEnrolledProbeResult(probeId: string, info: { at: Date; error?: string | null }): Promise<void>;
  createProbeJob(input: NewProbeJob): Promise<ProbeJob>;
  /** Leases pending jobs or jobs whose lease expired, up to `limit`, for this probe only. */
  claimProbeJobs(probeId: string, limit: number, leaseSec: number, now?: Date, runGraceMs?: number): Promise<ProbeJob[]>;
  /**
   * Accepts a result only from the current lease of an unexpired job of an active probe. A duplicate answer, an old
   * lease token, an expired lease/job, a revoked probe and an unknown/wrong-probe job are all refused distinctly.
   */
  completeProbeJob(input: { probeId: string; jobId: string; leaseToken: string; result: ProbeJobOutcome; now?: Date }): Promise<ProbeJobCompletion>;
  probeJob(jobId: string): Promise<ProbeJobSnapshot | null>;
  /** Cancels a job the coordinator no longer waits for and clears its payload; late results are refused. */
  expireProbeJob(jobId: string, now?: Date): Promise<void>;

  // ── idempotency ──────────────────────────────────────────────────────────────────
  /**
   * Claim an `Idempotency-Key` for one create request. The first caller wins and runs the request; a later caller
   * sees the winner's record (a completed response to replay, or `in_progress`). A completed claim older than a day
   * and an `in_progress` claim abandoned for over five minutes can be claimed again.
   */
  claimIdempotencyKey(input: IdempotencyInput): Promise<{ claimed: true; claimId: string } | { claimed: false; record: IdempotencyRecord }>;
  /** Store the finished response on the claim this caller owns (by `claimId`); anything else is left alone. */
  completeIdempotencyKey(input: IdempotencyInput, claimId: string, result: { status: number; body: string; contentType: string | null }): Promise<void>;
  /** Drop the caller's own `in_progress` claim (the request failed or its response could not be stored), so a retry runs again. */
  releaseIdempotencyKey(input: IdempotencyInput, claimId: string): Promise<void>;
}

/** An open database: the repo plus the pieces that are tied to a specific backend. */
export interface Database {
  /** SQL dialect for backend-specific authentication queries; omitted means PostgreSQL. */
  dialect?: "postgres" | "sqlite";
  repo: Repo;
  /** The `database` option of Better Auth, built for this backend. */
  authDatabase: unknown;
  /** Apply the embedded schema migrations; returns the tags applied. */
  migrate(): Promise<string[]>;
  /**
   * Run a parameterised SQL statement ($1, $2, …) and return its rows. For editions that keep their own tables next to
   * ours (the hosted edition's subscriptions and usage) so they need neither a second connection nor changes to `Repo`.
   */
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  close(timeoutSec?: number): Promise<void>;
}
export interface OpenDatabaseOptions {
  max?: number;
  /** Use named prepared statements. On only where everything between us and the database supports them. */
  prepare?: boolean;
}
export type OpenDatabase = (connectionString: string, opts?: OpenDatabaseOptions) => Database;

/** Time inferred from bounded observations, not exact outage duration or a contractual SLA. */
export interface TimeCoverage {
  from: string;
  to: string;
  totalMs: number;
  states: { up: number; down: number; degraded: number; paused: number; unknown: number };
  observedMaintenanceMs: number;
  policy: "bounded-observation-v1";
}
