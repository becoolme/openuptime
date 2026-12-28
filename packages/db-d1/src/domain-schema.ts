import { relations, sql } from "drizzle-orm";
import { type AnySQLiteColumn, sqliteTable, integer, real, text, index, uniqueIndex, primaryKey, foreignKey, check } from "drizzle-orm/sqlite-core";
import type { AlertGroupingMode, ApiFlow, GroupedIncident, InboundSource, RedactedFieldChange, ServerAlertMetric, ServerSnapshot, DomainExpiry, IncidentDiagnostics, JsonAssertion, McpConfig, McpToolSchema, McpObservation, McpCheckDiagnostics, McpAlertEvent, MetricAlertEvent, MonitorMetric, MonitorMetricStates } from "@openuptime/repo";
import { organization, user } from "./auth-schema";

export const monitorType = (name: string) => text(name, { enum: ["http", "tcp", "dns", "heartbeat", "postgres", "mysql", "redis", "websocket", "domain", "mcp", "evm", "solana", "ping"] });
export const monitorStatus = (name: string) => text(name, { enum: ["pending", "up", "degraded", "down", "paused"] });
export const incidentStatus = (name: string) => text(name, { enum: ["investigating", "identified", "monitoring", "resolved"] });
export const incidentUpdateVisibility = (name: string) => text(name, { enum: ["public", "internal"] });
export const incidentSeverity = (name: string) => text(name, { enum: ["minor", "major"] });
export const channelType = (name: string) => text(name, { enum: ["email", "slack", "telegram", "webhook", "pagerduty", "lark", "push", "discord", "teams", "ntfy", "bark", "apprise", "browser"] });

/** A project groups monitors, status pages, channels and maintenance inside one workspace (organization). */
export const project = sqliteTable(
  "project",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    /** Repeat a push alert every N minutes until the incident is acknowledged or resolved; null = off. */
    reminderIntervalMin: integer("reminder_interval_min"),
    /** Whether repeats also go to email channels (push channels always get them when repeats are on). */
    reminderEmail: integer("reminder_email", { mode: "boolean" }).notNull().default(false),
    /** Ordered escalation steps: [{ channelIds, escalateAfterMin }], minutes counted from the start of the incident. */
    escalation: text("escalation", { mode: "json" }).$type<{ channelIds: string[]; escalateAfterMin: number }[]>().notNull().default([]),
    /** Chat alert grouping, its monitor tag, and the minutes between updates and repeats (null = off). */
    groupingMode: text("grouping_mode").$type<AlertGroupingMode>().notNull().default("off"),
    groupingTag: text("grouping_tag"),
    groupingUpdateMin: integer("grouping_update_min").notNull().default(5),
    groupingRepeatMin: integer("grouping_repeat_min"),
    /** true = the three settings above apply; false = the project follows the workspace default in workspace_setting. */
    alertingCustom: integer("alerting_custom", { mode: "boolean" }).notNull().default(false),
    /** Last incident number handed out in this project; bumped atomically when an incident is created. */
    incidentSeq: integer("incident_seq").notNull().default(0),
  },
  (t) => [uniqueIndex("project_org_id_unique").on(t.organizationId, t.id), index("project_org_idx").on(t.organizationId, t.createdAt, t.id)],
);

const projectRef = () => text("project_id");

export const monitor = sqliteTable(
  "monitor",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef().notNull(),
    importSource: text("import_source"),
    importSourceId: text("import_source_id"),
    name: text("name").notNull(),
    type: monitorType("type").notNull().default("http"),
    /** URL for http, ws(s):// URL for websocket, host:port for tcp / postgres / mysql / redis, hostname for dns. */
    target: text("target").notNull(),
    method: text("method").notNull().default("GET"),
    requestBody: text("request_body"),
    domainExpiryWarnDays: integer("domain_expiry_warn_days").notNull().default(30),
    domainExpiry: text("domain_expiry", { mode: "json" }).$type<DomainExpiry>(),
    mcpConfig: text("mcp_config", { mode: "json" }).$type<McpConfig>(),
    mcpBaseline: text("mcp_baseline", { mode: "json" }).$type<McpToolSchema[]>(),
    mcpObservation: text("mcp_observation", { mode: "json" }).$type<McpObservation>(),
    mcpGeneration: integer("mcp_generation").notNull().default(0),
    expectedStatus: integer("expected_status").notNull().default(200),
    /** http: statuses that count as healthy, such as "200-299,401" or "!5xx"; when set it replaces expected_status */
    acceptedStatuses: text("accepted_statuses"),
    intervalSec: integer("interval_sec").notNull().default(60),
    timeoutMs: integer("timeout_ms").notNull().default(10000),
    /** consecutive failures before an incident is opened */
    failureThreshold: integer("failure_threshold").notNull().default(3),
    recoveryThreshold: integer("recovery_threshold").notNull().default(1),
    consecutiveSuccesses: integer("consecutive_successes").notNull().default(0),
    regions: text("regions", { mode: "json" }).$type<string[]>().notNull().default(["auto"]),
    status: monitorStatus("status").notNull().default("pending"),
    /** When `status` last changed: the start of the current streak, which bounds what counts as handled during it. */
    statusChangedAt: integer("status_changed_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastCheckedAt: integer("last_checked_at", { mode: "timestamp_ms" }),
    nextCheckAt: integer("next_check_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    /** due time the claim of the run that started last had assigned; a redelivered queue message carries the same one */
    lastRunToken: integer("last_run_token", { mode: "timestamp_ms" }),
    /** Claim order is independent of the interval and heartbeat deadline. */
    runGeneration: integer("run_generation").notNull().default(0),
    coverageRevision: integer("coverage_revision").notNull().default(0),
    coverageGeneration: integer("coverage_generation").notNull().default(0),
    coverageHeartbeatVersion: integer("coverage_heartbeat_version").notNull().default(0),
    lastRunGeneration: integer("last_run_generation").notNull().default(0),
    paused: integer("paused", { mode: "boolean" }).notNull().default(false),
    heartbeatToken: text("heartbeat_token"),
    /** http: response body must contain (or, with keywordMode "absent", must not contain) this text, or with "matches"/"not_matches" match this RE2 pattern; websocket: the first message back */
    keyword: text("keyword"),
    keywordMode: text("keyword_mode").notNull().default("contains"),
    /** http, with a redirect status expected: where the redirect must lead (absolute URL, or a path on the target's site) */
    expectedLocation: text("expected_location"),
    /** http: assertions on the JSON response body, all of which must hold */
    changePaths: text("change_paths", { mode: "json" }).$type<string[]>().notNull().default([]),
    changeBaseline: text("change_baseline", { mode: "json" }).$type<Record<string, import("@openuptime/repo").FieldValue>>(),
    /** http: numeric JSON response fields charted per region, with optional threshold alerts */
    metrics: text("metrics", { mode: "json" }).$type<MonitorMetric[]>().notNull().default([]),
    /** Internal per-region metric threshold state; never monitor configuration. */
    metricStates: text("metric_states", { mode: "json" }).$type<MonitorMetricStates>(),
    /** When field-change history started for the current baseline; null until a baseline is recorded. */
    changeHistorySince: integer("change_history_since", { mode: "timestamp_ms" }),
    changeGeneration: integer("change_generation").notNull().default(0),
    jsonAssertions: text("json_assertions", { mode: "json" }).$type<JsonAssertion[]>().notNull().default([]),
    /** http: further requests made after the first one, using values read from earlier answers */
    apiFlow: text("api_flow", { mode: "json" }).$type<ApiFlow>(),
    /** http: extra request headers (also used for bearer / basic auth) */
    headers: text("headers", { mode: "json" }).$type<Record<string, string>>().notNull().default({}),
    /** websocket: text sent once the connection is open; a reply must then come back */
    wsMessage: text("ws_message"),
    dnsRecordType: text("dns_record_type").$type<"A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS">().notNull().default("A"),
    dnsExpectedValue: text("dns_expected_value"),
    dnsMatchMode: text("dns_match_mode").$type<"exact" | "contains">().notNull().default("exact"),
    /** heartbeat: how long after the expected ping we wait before declaring it missed */
    graceSec: integer("grace_sec").notNull().default(0),
    /** alert only these channels; empty = every enabled channel in the org */
    channelIds: text("channel_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** free-form labels for grouping and filtering */
    tags: text("tags", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** a successful check slower than this marks the monitor "degraded" */
    slowThresholdMs: integer("slow_threshold_ms").notNull().default(1500),
    /** open a "slow" incident after this many consecutive slow checks; 0 = never alert on latency */
    slowAlertAfter: integer("slow_alert_after").notNull().default(0),
    consecutiveSlow: integer("consecutive_slow").notNull().default(0),
    /** while this monitor is down, a failure of this one opens no incident and sends no alert (same project, never a cycle) */
    dependsOnMonitorId: text("depends_on_monitor_id").references((): AnySQLiteColumn => monitor.id, { onDelete: "set null" }),
    /** several regions: this many must fail before the monitor goes down; 0 = a majority of the regions that answered */
    minRegionsFailing: integer("min_regions_failing").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [foreignKey({ name: "monitor_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"), index("monitor_org_idx").on(t.organizationId), index("monitor_due_idx").on(t.nextCheckAt).where(sql`not ${t.paused}`), index("monitor_project_idx").on(t.organizationId, t.projectId, t.name), uniqueIndex("monitor_heartbeat_token_idx").on(t.heartbeatToken), uniqueIndex("monitor_import_source_unique").on(t.organizationId, t.projectId, t.importSource, t.importSourceId)],
);

/**
 * One OAuth refresh at a time per MCP monitor, without holding a database connection during the token request.
 * A row is a lease: whoever inserted it (or replaced an expired one) may refresh until `leaseUntil`.
 */
export const mcpOAuthLease = sqliteTable("mcp_oauth_lease", {
  monitorId: text("monitor_id").primaryKey().references(() => monitor.id, { onDelete: "cascade" }),
  leaseToken: text("lease_token").notNull(),
  leaseUntil: integer("lease_until", { mode: "timestamp_ms" }).notNull(),
});

/** Append-only observations and configuration fences. No historical backfill from mutable status or incidents. */
export const monitorObservation = sqliteTable("monitor_observation", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  monitorId: text("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  observedAt: integer("observed_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  state: text("state").$type<"up" | "down" | "degraded" | "paused" | "unknown">().notNull(),
  validUntil: integer("valid_until", { mode: "timestamp_ms" }),
  maintenanceUntil: integer("maintenance_until", { mode: "timestamp_ms" }),
  revision: integer("revision").notNull(),
  generation: integer("generation"),
  intervalSec: integer("interval_sec"),
  graceSec: integer("grace_sec"),
  timeoutMs: integer("timeout_ms"),
}, (t) => [index("monitor_observation_time_idx").on(t.monitorId, t.observedAt, t.id)]);

export const rdapCache = sqliteTable("rdap_cache", { key: text("key").primaryKey(), value: text("value", { mode: "json" }).$type<unknown>().notNull(), expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull() }, (t) => [index("rdap_cache_expiry_idx").on(t.expiresAt)]);

export const checkResult = sqliteTable(
  "check_result",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    monitorId: text("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    region: text("region").notNull().default("auto"),
    ok: integer("ok", { mode: "boolean" }).notNull(),
    statusCode: integer("status_code"),
    latencyMs: integer("latency_ms"),
    error: text("error"),
    mcp: text("mcp", { mode: "json" }).$type<McpCheckDiagnostics>(),
    /** Numeric readings extracted from this response, keyed by configured JSON path; null means a gap. */
    metrics: text("metrics", { mode: "json" }).$type<Record<string, number | null>>(),
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    /** Set when a person marked the incident this failed check belonged to as a false alarm: `ok` was then turned on, and this lets it be turned back. */
    falseAlarmIncidentId: text("false_alarm_incident_id"),
  },
  (t) => [
    index("check_result_monitor_time_idx").on(t.monitorId, t.checkedAt, t.id), index("check_result_expiry_idx").on(t.checkedAt), index("check_result_pass_idx").on(t.monitorId, t.checkedAt).where(sql`${t.ok}`), index("check_result_fail_idx").on(t.monitorId, t.checkedAt).where(sql`not ${t.ok}`),
    index("check_result_false_alarm_idx").on(t.falseAlarmIncidentId).where(sql`${t.falseAlarmIncidentId} is not null`),
  ],
);

/** Pre-aggregated check results per monitor and hour: uptime and latency stats read this instead of scanning check_result. */
export const checkRollup = sqliteTable(
  "check_rollup",
  {
    monitorId: text("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    bucket: integer("bucket", { mode: "timestamp_ms" }).notNull(),
    total: integer("total").notNull().default(0),
    ok: integer("ok").notNull().default(0),
    latencySum: integer("latency_sum").notNull().default(0),
    latencyN: integer("latency_n").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.bucket] }), index("check_rollup_expiry_idx").on(t.bucket)],
);

export const incident = sqliteTable(
  "incident",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    monitorId: text("monitor_id").references(() => monitor.id, { onDelete: "set null" }),
    /** The project the incident belongs to; it keeps it when its monitor is deleted. */
    projectId: projectRef().notNull(),
    /** Sequential number inside the project (INC-12). */
    number: integer("number"),
    title: text("title").notNull(),
    status: incidentStatus("status").notNull().default("investigating"),
    severity: incidentSeverity("severity").notNull().default("major"),
    auto: integer("auto", { mode: "boolean" }).notNull().default(false),
    assigneeId: text("assignee_id").references(() => user.id, { onDelete: "set null" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    acknowledgedAt: integer("acknowledged_at", { mode: "timestamp_ms" }),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
    /** short human-readable reason an automatic incident opened or was reopened ("3 of 3 regions failed") */
    evaluationNote: text("evaluation_note"),
    /** What the failing check saw from each region when an automatic incident opened or reopened. Never public. */
    diagnostics: text("diagnostics", { mode: "json" }).$type<IncidentDiagnostics>(),
    /** When the next repeat alert is due; null once acknowledged, resolved, capped or when repeats are off. */
    nextReminderAt: integer("next_reminder_at", { mode: "timestamp_ms" }),
    reminderCount: integer("reminder_count").notNull().default(0),
    /** How many escalation steps have fired, and when the next one is due (null = none left). */
    escalationLevel: integer("escalation_level").notNull().default(0),
    nextEscalationAt: integer("next_escalation_at", { mode: "timestamp_ms" }),
    /** Short cause, written once it is known. Public once the incident is resolved and the write-up is published. */
    rootCause: text("root_cause"),
    /** Longer write-up (markdown or plain text). Public once the incident is resolved and the write-up is published. */
    postmortem: text("postmortem"),
    /** When a person chose to show the root cause and postmortem on the status page; null keeps them private. */
    postmortemPublishedAt: integer("postmortem_published_at", { mode: "timestamp_ms" }),
    /** When a person marked this incident as a false alarm: its failed checks no longer count against uptime and it is left off status pages. */
    falseAlarmAt: integer("false_alarm_at", { mode: "timestamp_ms" }),
    falseAlarmReason: text("false_alarm_reason"),
    falseAlarmById: text("false_alarm_by_id").references(() => user.id, { onDelete: "set null" }),
  },
  (t) => [foreignKey({ name: "incident_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
    index("incident_org_idx").on(t.organizationId, t.startedAt), index("incident_project_idx").on(t.projectId, t.startedAt), index("incident_reminder_idx").on(t.nextReminderAt).where(sql`${t.resolvedAt} is null and ${t.acknowledgedAt} is null`), index("incident_escalation_idx").on(t.nextEscalationAt).where(sql`${t.resolvedAt} is null and ${t.acknowledgedAt} is null`),
    // the flap, reopen and "handled by a person" lookups all start from one monitor's recent incidents
    index("incident_monitor_idx").on(t.monitorId, t.startedAt), index("incident_open_monitor_idx").on(t.monitorId).where(sql`${t.resolvedAt} is null`), index("incident_resolved_monitor_idx").on(t.monitorId, t.resolvedAt).where(sql`${t.resolvedAt} is not null`),
    uniqueIndex("incident_project_number_idx").on(t.projectId, t.number),
    // at most one open automatic outage and one open automatic latency incident per monitor, even when two checks race
    uniqueIndex("incident_open_auto_idx")
      .on(t.monitorId, sql`(${t.severity} = 'minor')`)
      .where(sql`${t.auto} and ${t.resolvedAt} is null and ${t.monitorId} is not null`),
  ],
);

export const incidentUpdate = sqliteTable(
  "incident_update",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    incidentId: text("incident_id").notNull().references(() => incident.id, { onDelete: "cascade" }),
    status: incidentStatus("status").notNull(),
    body: text("body").notNull(),
    /** "internal" updates are visible to the team only: never on status pages, feeds or subscriber emails. */
    visibility: incidentUpdateVisibility("visibility").notNull().default("public"),
    authorId: text("author_id").references(() => user.id, { onDelete: "set null" }),
    /** Written by a person (session, API key or agent), as opposed to the checks. Survives the author's account being deleted. */
    byPerson: integer("by_person", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [index("incident_update_incident_idx").on(t.incidentId, t.createdAt)],
);

export const alertChannel = sqliteTable("alert_channel", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  projectId: projectRef(),
  type: channelType("type").notNull(),
  name: text("name").notNull(),
  config: text("config", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** New monitors (of the channel's project, or of every project for a workspace-wide channel) start out alerting this channel. */
  autoEnable: integer("auto_enable", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
}, t => [foreignKey({ name: "alert_channel_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"), index("channel_org_project_idx").on(t.organizationId, t.projectId)]);

/** A phone registered for push alerts. Belongs to a user, not to a channel: a `push` channel reaches every member's devices. */
export const pushDevice = sqliteTable(
  "push_device",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    /** the APNs device token (hex), or a browser's push endpoint URL; one device is one row, whoever registered it last owns it */
    token: text("token").notNull(),
    platform: text("platform").notNull().default("ios"),
    /** sandbox | production: which APNs host the token belongs to */
    environment: text("environment").notNull().default("production"),
    locale: text("locale"),
    name: text("name"),
    /** opted in to critical alerts: a "down" push may break through Do Not Disturb */
    critical: integer("critical", { mode: "boolean" }).notNull().default(false),
    /** browser subscriptions (platform "web"): `token` holds the push endpoint URL, these its encryption keys (base64url) */
    p256dh: text("p256dh"),
    auth: text("auth"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [uniqueIndex("push_device_token_idx").on(t.token), index("push_device_user_idx").on(t.userId), index("push_device_expiry_idx").on(t.lastSeenAt)],
);

/** One row per attempt to notify a channel (or the subscribers of a status page), kept for the workspace's retention window. */
export const alertDelivery = sqliteTable(
  "alert_delivery",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    /** no foreign key: the log outlives a removed channel, so the name and type are snapshotted */
    channelId: text("channel_id"),
    channelName: text("channel_name").notNull(),
    channelType: text("channel_type").notNull(),
    /** incident.opened | incident.resolved | test | subscribers */
    kind: text("kind").notNull(),
    incidentId: text("incident_id"),
    monitorName: text("monitor_name"),
    ok: integer("ok", { mode: "boolean" }).notNull(),
    error: text("error"),
    /** pending | sending | sent | failed | skipped; null on rows written before delivery states existed */
    status: text("status").$type<"pending" | "sending" | "sent" | "failed" | "skipped">(),
    /** human reason shown next to the status, e.g. "failed: HTTP 500" or "skipped: channel disabled" */
    statusMessage: text("status_message"),
    /** set when a worker took the row (pending -> sending); a row stuck in sending is handed back after a few minutes */
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    emailQuotaAttempted: integer("email_quota_attempted", { mode: "boolean" }).notNull().default(false),
    /** set when the incident was acknowledged after this alert went out */
    acknowledgedAt: integer("acknowledged_at", { mode: "timestamp_ms" }),
    attempts: integer("attempts").notNull().default(1),
    /** set while a failed incident alert is waiting for another attempt */
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }),
    /** Preformatted grouped chat summary, kept so retries send the same text. */
    groupMessage: text("group_message"),
    /** Incidents a grouped summary covered, shown in the delivery log. */
    groupedIncidents: text("grouped_incidents", { mode: "json" }).$type<GroupedIncident[]>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [foreignKey({ name: "alert_delivery_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"), index("alert_delivery_org_time_idx").on(t.organizationId, t.createdAt), index("alert_delivery_retry_idx").on(t.nextAttemptAt), index("alert_delivery_status_idx").on(t.status, t.claimedAt), index("alert_delivery_incident_idx").on(t.incidentId)],
);

/** Persistent recipient-specific MCP notifications, committed with the incident transition. */
export const mcpAlertOutbox = sqliteTable("mcp_alert_outbox", {
  id: text("id").notNull().unique().$defaultFn(() => crypto.randomUUID()),
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  eventKey: text("event_key").notNull(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  monitorId: text("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  deliveryId: text("delivery_id").notNull().references(() => alertDelivery.id, { onDelete: "cascade" }),
  recipient: text("recipient").notNull(),
  channelId: text("channel_id"),
  event: text("event", { mode: "json" }).$type<McpAlertEvent | import("@openuptime/repo").FieldAlertEvent | MetricAlertEvent>().notNull(),
  status: text("status").$type<"pending" | "leased" | "sent" | "skipped" | "failed">().notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  quotaAttempted: integer("quota_attempted", { mode: "boolean" }).notNull().default(false),
  quotaDecision: text("quota_decision").$type<"granted" | "denied">(),
  leaseToken: text("lease_token"),
  leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
  nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
}, t => [uniqueIndex("mcp_alert_outbox_event_recipient_idx").on(t.eventKey, t.recipient), index("mcp_alert_outbox_due_idx").on(t.status, t.nextAttemptAt), index("mcp_alert_outbox_delivery_idx").on(t.deliveryId), index("mcp_alert_outbox_lease_idx").on(t.status, t.leaseUntil), index("mcp_alert_outbox_order_idx").on(t.monitorId, t.recipient, t.sequence)]);

/** Per-workspace preferences; a missing row means defaults. */
export const workspaceSetting = sqliteTable("workspace_setting", {
  organizationId: text("organization_id").primaryKey().references(() => organization.id, { onDelete: "cascade" }),
  alertLogRetentionDays: integer("alert_log_retention_days").notNull().default(30),
  /** raw check results older than this are deleted (hourly rollups are kept for a year regardless) */
  checkRetentionDays: integer("check_retention_days").notNull().default(90),
  /** opt-in: email the owners a summary of the previous month on the first days of each month */
  monthlyReport: integer("monthly_report", { mode: "boolean" }).notNull().default(false),
  /** the month (YYYY-MM) a report was last claimed for, so each month is sent once */
  lastReportMonth: text("last_report_month"),
  /** Default repeat and escalation for projects that have no settings of their own (project.alerting_custom = false). */
  reminderIntervalMin: integer("reminder_interval_min"),
  reminderEmail: integer("reminder_email", { mode: "boolean" }).notNull().default(false),
  /** Only workspace-wide channels: the default applies to every project. */
  escalation: text("escalation", { mode: "json" }).$type<{ channelIds: string[]; escalateAfterMin: number }[]>().notNull().default([]),
  groupingMode: text("grouping_mode").$type<AlertGroupingMode>().notNull().default("off"),
  groupingTag: text("grouping_tag"),
  groupingUpdateMin: integer("grouping_update_min").notNull().default(5),
  groupingRepeatMin: integer("grouping_repeat_min"),
});

/** While a window is active, monitors it covers keep being checked but open no incidents and send no alerts. */
export const maintenanceWindow = sqliteTable(
  "maintenance_window",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef().notNull(),
    name: text("name").notNull(),
    seriesId: text("series_id"),
    recurrence: text("recurrence", { mode: "json" }).$type<import("@openuptime/repo").MaintenanceRecurrence>(),
    startsAt: integer("starts_at", { mode: "timestamp_ms" }).notNull(),
    endsAt: integer("ends_at", { mode: "timestamp_ms" }).notNull(),
    /** empty = all monitors in the project */
    monitorIds: text("monitor_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [foreignKey({ name: "maintenance_window_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"), index("maintenance_org_idx").on(t.organizationId, t.startsAt), index("maintenance_series_idx").on(t.organizationId, t.seriesId)],
);

export const statusPage = sqliteTable(
  "status_page",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef().notNull(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    customDomain: text("custom_domain"),
    theme: text("theme").notNull().default("light"),
    showLatency: integer("show_latency", { mode: "boolean" }).notNull().default(true),
    externalUrl: text("external_url"),
    hideBranding: integer("hide_branding", { mode: "boolean" }).notNull().default(false),
    /** uptime bars are green at or above this percentage, amber at or above `uptimeWarnPct`, red below */
    uptimeOkPct: real("uptime_ok_pct").notNull().default(99.9),
    uptimeWarnPct: real("uptime_warn_pct").notNull().default(98),
    /** whether the public MCP tools may serve this page */
    mcpEnabled: integer("mcp_enabled", { mode: "boolean" }).notNull().default(true),
    /** subscribers get a reminder this many hours before maintenance starts; 0 turns it off */
    maintenanceReminderHours: integer("maintenance_reminder_hours").notNull().default(24),
    /** the owner's stylesheet for the public page, checked on save so it cannot load anything or leave its <style> */
    customCss: text("custom_css"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [foreignKey({ name: "status_page_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"), uniqueIndex("status_page_slug_idx").on(t.slug)],
);

/** Fixed-window counters for public endpoints; shared across Worker isolates via Postgres. */
export const rateLimit = sqliteTable("rate_limit", {
  key: text("key").primaryKey(),
  windowStart: integer("window_start", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  count: integer("count").notNull().default(0),
}, t => [index("rate_limit_expiry_idx").on(t.windowStart)]);

export const statusSubscriber = sqliteTable(
  "status_subscriber",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    statusPageId: text("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    /** doubles as the confirm and unsubscribe secret */
    token: text("token").notNull(),
    confirmedAt: integer("confirmed_at", { mode: "timestamp_ms" }),
    /** language of the subscribe request, used for the emails they get */
    locale: text("locale"),
    /** components (monitors) the subscriber wants mail about; empty = all of the page */
    monitorIds: text("monitor_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [uniqueIndex("status_subscriber_page_email_idx").on(t.statusPageId, t.email), uniqueIndex("status_subscriber_token_idx").on(t.token)],
);

/** One row per maintenance window and status page whose subscribers were reminded; inserting it first is the claim. */
export const maintenanceReminder = sqliteTable(
  "maintenance_reminder",
  {
    maintenanceId: text("maintenance_id").notNull().references(() => maintenanceWindow.id, { onDelete: "cascade" }),
    statusPageId: text("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
    sentAt: integer("sent_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [primaryKey({ columns: [t.maintenanceId, t.statusPageId] })],
);

export const statusPageComponent = sqliteTable("status_page_component", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  statusPageId: text("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
  monitorId: text("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  groupName: text("group_name").notNull().default("Services"),
  position: integer("position").notNull().default(0),
  visible: integer("visible", { mode: "boolean" }).notNull().default(true),
});

/** The install key of a project's server agents: it can only report metrics, and is shown again in the dashboard. */
export const serverAgentKey = sqliteTable("server_agent_key", {
  projectId: text("project_id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  key: text("key").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  rotatedAt: integer("rotated_at", { mode: "timestamp_ms" }),
}, (t) => [foreignKey({ name: "server_agent_key_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade")]);

/** A machine running the agent; registered by its first report. */
export const server = sqliteTable(
  "server",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    /** heartbeat monitor that turns missed reports into incidents; null = no offline alerts */
    monitorId: text("monitor_id").references(() => monitor.id, { onDelete: "set null" }),
    machineId: text("machine_id").notNull(),
    name: text("name").notNull(),
    tags: text("tags", { mode: "json" }).$type<string[]>().notNull().default([]),
    hostname: text("hostname").notNull().default(""),
    os: text("os").notNull().default(""),
    platform: text("platform").notNull().default(""),
    kernel: text("kernel").notNull().default(""),
    arch: text("arch").notNull().default(""),
    cpuModel: text("cpu_model").notNull().default(""),
    cores: integer("cores").notNull().default(0),
    memTotal: integer("mem_total").notNull().default(0),
    swapTotal: integer("swap_total").notNull().default(0),
    bootTime: integer("boot_time", { mode: "timestamp_ms" }),
    agentVersion: text("agent_version").notNull().default(""),
    intervalSec: integer("interval_sec").notNull().default(60),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    /** the latest report: metrics, every disk and mount, every interface with its addresses */
    snapshot: text("snapshot", { mode: "json" }).$type<ServerSnapshot>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [foreignKey({ name: "server_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"), uniqueIndex("server_machine_unique").on(t.projectId, t.machineId), index("server_org_idx").on(t.organizationId)],
);

/** One report's numbers; raw rows are kept for a week. */
export const serverMetric = sqliteTable(
  "server_metric",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serverId: text("server_id").notNull().references(() => server.id, { onDelete: "cascade" }),
    ts: integer("ts", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    cpu: real("cpu").notNull().default(0),
    memUsed: integer("mem_used").notNull().default(0),
    memCached: integer("mem_cached").notNull().default(0),
    swapUsed: integer("swap_used").notNull().default(0),
    diskUsed: integer("disk_used").notNull().default(0),
    diskTotal: integer("disk_total").notNull().default(0),
    diskReadBps: real("disk_read_bps").notNull().default(0),
    diskWriteBps: real("disk_write_bps").notNull().default(0),
    netRxBps: real("net_rx_bps").notNull().default(0),
    netTxBps: real("net_tx_bps").notNull().default(0),
    load1: real("load1").notNull().default(0),
    load5: real("load5").notNull().default(0),
    load15: real("load15").notNull().default(0),
    /** Deduplicate delayed retries for as long as the metric is retained. Older agents omit this id. */
    reportId: text("report_id"),
  },
  // the second index serves the retention purge, which deletes by age across all servers
  (t) => [index("server_metric_server_ts_idx").on(t.serverId, t.ts), index("server_metric_expiry_idx").on(t.ts), index("server_metric_ts_idx").on(t.ts),
    uniqueIndex("server_metric_report_idx").on(t.serverId, t.reportId).where(sql`${t.reportId} is not null`)],
);

/**
 * A bounded HTTPS JSON inventory of HTTP monitors. Each connection owns a dedicated source namespace in its project;
 * its monitors keep their usual import source/id identity. Periodic refresh only adds rows or edits fields the
 * inventory supplies, never removes anything.
 */
export const monitorInventory = sqliteTable(
  "monitor_inventory",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef().notNull(),
    source: text("source").notNull(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    headers: text("headers", { mode: "json" }).$type<Record<string, string>>().notNull().default({}),
    refreshEnabled: integer("refresh_enabled", { mode: "boolean" }).notNull().default(false),
    refreshIntervalSec: integer("refresh_interval_sec").notNull().default(3600),
    lastAttemptAt: integer("last_attempt_at", { mode: "timestamp_ms" }),
    lastFetchedAt: integer("last_fetched_at", { mode: "timestamp_ms" }),
    lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    lastErrorAt: integer("last_error_at", { mode: "timestamp_ms" }),
    nextRefreshAt: integer("next_refresh_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [
    uniqueIndex("monitor_inventory_source_unique").on(t.organizationId, t.projectId, t.source),
    index("monitor_inventory_refresh_idx").on(t.nextRefreshAt).where(sql`${t.refreshEnabled} = 1`),
    foreignKey({ name: "monitor_inventory_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** Redacted, bounded history of watched HTTP field changes, recorded independently of notification delivery. */
export const fieldChangeEvent = sqliteTable(
  "field_change_event",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef().notNull(),
    monitorId: text("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    changedAt: integer("changed_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    /** The monitor's change generation this event belongs to; makes concurrent records idempotent. */
    generation: integer("generation").notNull(),
    changes: text("changes", { mode: "json" }).$type<RedactedFieldChange[]>().notNull(),
  },
  (t) => [
    uniqueIndex("field_change_event_monitor_generation_idx").on(t.monitorId, t.generation),
    index("field_change_event_monitor_time_idx").on(t.monitorId, t.changedAt),
    index("field_change_event_project_time_idx").on(t.organizationId, t.projectId, t.changedAt),
    foreignKey({ name: "field_change_event_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/**
 * Bounded operator record for remote probes: one row per configured probe endpoint (the configured set bounds the table).
 * `instance` is a digest of the endpoint, so a row follows its probe when the list is reordered and never holds a URL.
 * Written by whichever API process or Worker ran the check, with per-field newest-wins merges so out-of-order workers
 * cannot replace a newer contact time, failure or capability answer with an older one. No target, payload or credential
 * ever reaches this table.
 */
export const probeStatus = sqliteTable("probe_status", {
  region: text("region").notNull(),
  instance: text("instance").notNull(),
  lastAttemptAt: integer("last_attempt_at", { mode: "timestamp_ms" }),
  lastSuccessAt: integer("last_success_at", { mode: "timestamp_ms" }),
  lastFailureAt: integer("last_failure_at", { mode: "timestamp_ms" }),
  lastFailureReason: text("last_failure_reason"),
  version: text("version"),
  capabilities: text("capabilities", { mode: "json" }).$type<string[] | null>(),
  infoObservedAt: integer("info_observed_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
}, (t) => [primaryKey({ columns: [t.region, t.instance] })]);

/** Optional per-server rules that warn when CPU, memory or a disk mount stays above a threshold. */
export const serverAlertRule = sqliteTable(
  "server_alert_rule",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    serverId: text("server_id").notNull().references(() => server.id, { onDelete: "cascade" }),
    metric: text("metric").$type<ServerAlertMetric>().notNull(),
    /** the mount for disk rules, empty for CPU and memory */
    mount: text("mount").notNull().default(""),
    /** percentage at or above which a report counts as high */
    threshold: integer("threshold").notNull(),
    /** consecutive high reports that open a warning */
    consecutiveReports: integer("consecutive_reports").notNull().default(1),
    /** consecutive low reports that clear an active warning */
    recoveryReports: integer("recovery_reports").notNull().default(1),
    /** empty = every channel of the project and workspace */
    channelIds: text("channel_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    aboveStreak: integer("above_streak").notNull().default(0),
    belowStreak: integer("below_streak").notNull().default(0),
    active: integer("active", { mode: "boolean" }).notNull().default(false),
    activeSince: integer("active_since", { mode: "timestamp_ms" }),
    /** report identifier last evaluated, so a replay cannot advance a streak */
    lastReportId: text("last_report_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [
    uniqueIndex("server_alert_rule_target_idx").on(t.serverId, t.metric, t.mount),
    index("server_alert_rule_server_idx").on(t.serverId),
  ],
);

/**
 * A probe that polls the API over an outbound HTTPS connection to claim checks for a private region. It belongs to one
 * project: its region and credential can only receive that project's jobs. A revoked row stays for connection history.
 */
export const enrolledProbe = sqliteTable(
  "enrolled_probe",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef().notNull(),
    name: text("name").notNull(),
    /** Region id monitors in its project select; private to that project while active. */
    region: text("region").notNull(),
    /** SHA-256 of the bearer token; the token itself is only shown once at enrollment or rotation. */
    tokenHash: text("token_hash").notNull(),
    tokenHint: text("token_hint").notNull(),
    capabilities: text("capabilities", { mode: "json" }).$type<string[]>().notNull().default([]),
    version: text("version").notNull().default(""),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    lastClaimAt: integer("last_claim_at", { mode: "timestamp_ms" }),
    lastResultAt: integer("last_result_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    rotatedAt: integer("rotated_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("enrolled_probe_token_idx").on(t.tokenHash),
    uniqueIndex("enrolled_probe_region_active_idx").on(t.organizationId, t.projectId, t.region).where(sql`${t.revokedAt} is null`),
    index("enrolled_probe_org_project_idx").on(t.organizationId, t.projectId),
    foreignKey({ name: "enrolled_probe_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/**
 * One check leased to an enrolled probe. A lease is time-limited; an expired lease may be claimed again, while a
 * result is accepted only for the current lease before expiry. The payload is cleared once the job finishes so
 * monitor headers and bodies are not kept longer than needed.
 */
export const probeJob = sqliteTable(
  "probe_job",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    probeId: text("probe_id").notNull().references(() => enrolledProbe.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").notNull(),
    projectId: projectRef().notNull(),
    monitorId: text("monitor_id").references(() => monitor.id, { onDelete: "set null" }),
    region: text("region").notNull(),
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    state: text("state").$type<"pending" | "leased" | "completed" | "expired" | "cancelled">().notNull().default("pending"),
    leaseToken: text("lease_token"),
    leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    result: text("result", { mode: "json" }).$type<Record<string, unknown> | null>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("probe_job_claim_idx").on(t.probeId, t.state, t.leaseUntil),
    index("probe_job_expiry_idx").on(t.expiresAt),
    foreignKey({ name: "probe_job_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** A project-scoped inbound alert source. Its credential is stored only as a SHA-256 hash and can be rotated or revoked. */
export const inboundIntegration = sqliteTable(
  "inbound_integration",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef().notNull(),
    name: text("name").notNull(),
    /** Which webhook format this credential accepts; a token never authorizes another source. */
    source: text("source").$type<InboundSource>().notNull(),
    /** Channels selected by an operator; a payload cannot add or change them. */
    channelIds: text("channel_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    tokenHash: text("token_hash").notNull(),
    /** A short non-secret hint so operators can tell credentials apart without viewing them. */
    tokenHint: text("token_hint").notNull().default(""),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    lastEventAt: integer("last_event_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [
    uniqueIndex("inbound_integration_token_hash_idx").on(t.tokenHash),
    index("inbound_integration_org_project_idx").on(t.organizationId, t.projectId),
    foreignKey({ name: "inbound_integration_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** Current state of one external alert identity, linked to the internal incident of its latest occurrence. */
export const inboundAlert = sqliteTable(
  "inbound_alert",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef().notNull(),
    integrationId: text("integration_id").notNull().references(() => inboundIntegration.id, { onDelete: "cascade" }),
    source: text("source").$type<InboundSource>().notNull(),
    identity: text("identity").notNull(),
    state: text("state").$type<"firing" | "resolved">().notNull(),
    startsAt: integer("starts_at", { mode: "timestamp_ms" }).notNull(),
    endsAt: integer("ends_at", { mode: "timestamp_ms" }),
    summary: text("summary").notNull().default(""),
    labels: text("labels", { mode: "json" }).$type<Record<string, string>>().notNull().default({}),
    lastEventAt: integer("last_event_at", { mode: "timestamp_ms" }).notNull(),
    /** The internal incident of the latest fired occurrence, kept for inspection and delivery retries. */
    incidentId: text("incident_id").references(() => incident.id, { onDelete: "set null" }),
    /** Maintenance held back the opening of the current occurrence: the first repeat after the window sends it. */
    openingSuppressed: integer("opening_suppressed", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [
    uniqueIndex("inbound_alert_identity_idx").on(t.integrationId, t.identity),
    index("inbound_alert_org_project_idx").on(t.organizationId, t.projectId),
    index("inbound_alert_incident_idx").on(t.incidentId),
    foreignKey({ name: "inbound_alert_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** One active (or recently closed) grouped alert per project, grouping key and destination channel. */
export const alertGroup = sqliteTable(
  "alert_group",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    channelId: text("channel_id").notNull(),
    /** "project" or "tag:<name>": groups never cross projects or destinations. */
    groupKey: text("group_key").notNull(),
    /** Human label shown in summaries (project name or tag). */
    label: text("label").notNull().default(""),
    status: text("status").$type<"active" | "resolved">().notNull().default("active"),
    /** Incremented whenever a closed group starts a new failure cycle. */
    cycle: integer("cycle").notNull().default(1),
    updateIntervalMin: integer("update_interval_min").notNull().default(5),
    repeatIntervalMin: integer("repeat_interval_min"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    lastSentAt: integer("last_sent_at", { mode: "timestamp_ms" }),
    nextUpdateAt: integer("next_update_at", { mode: "timestamp_ms" }),
    nextRepeatAt: integer("next_repeat_at", { mode: "timestamp_ms" }),
    closedAt: integer("closed_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [
    uniqueIndex("alert_group_destination_idx").on(t.organizationId, t.projectId, t.channelId, t.groupKey),
    index("alert_group_due_idx").on(t.status, t.nextUpdateAt, t.nextRepeatAt),
    foreignKey({ name: "alert_group_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** Incidents an alert group includes in its current cycle, and whether the last message reported them active. */
export const alertGroupMember = sqliteTable(
  "alert_group_member",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    groupId: text("group_id").notNull().references(() => alertGroup.id, { onDelete: "cascade" }),
    incidentId: text("incident_id").notNull(),
    monitorId: text("monitor_id"),
    monitorName: text("monitor_name").notNull(),
    incidentTitle: text("incident_title").notNull(),
    cycle: integer("cycle").notNull().default(1),
    /** currently failing as far as the latest event says */
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    /** active state the last sent first alert or summary reported */
    notifiedActive: integer("notified_active", { mode: "boolean" }).notNull().default(false),
    /** Immediate delivery row for the first failure of a cycle, reused by routing retries. */
    firstDeliveryId: text("first_delivery_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [
    uniqueIndex("alert_group_member_incident_idx").on(t.groupId, t.incidentId),
    index("alert_group_member_cycle_idx").on(t.groupId, t.cycle),
  ],
);

export const monitorRelations = relations(monitor, ({ many }) => ({
  results: many(checkResult),
  incidents: many(incident),
}));
export const checkResultRelations = relations(checkResult, ({ one }) => ({
  monitor: one(monitor, { fields: [checkResult.monitorId], references: [monitor.id] }),
}));
export const incidentRelations = relations(incident, ({ one, many }) => ({
  monitor: one(monitor, { fields: [incident.monitorId], references: [monitor.id] }),
  updates: many(incidentUpdate),
}));
export const incidentUpdateRelations = relations(incidentUpdate, ({ one }) => ({
  incident: one(incident, { fields: [incidentUpdate.incidentId], references: [incident.id] }),
}));
export const statusPageRelations = relations(statusPage, ({ many }) => ({ components: many(statusPageComponent) }));
export const statusPageComponentRelations = relations(statusPageComponent, ({ one }) => ({
  page: one(statusPage, { fields: [statusPageComponent.statusPageId], references: [statusPage.id] }),
  monitor: one(monitor, { fields: [statusPageComponent.monitorId], references: [monitor.id] }),
}));

/** Daily totals keep a public 90-day board bounded to 90 rows per monitor. */
export const checkDailyRollup = sqliteTable("check_daily_rollup", {
  monitorId: text("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  bucket: integer("bucket", { mode: "timestamp_ms" }).notNull(),
  total: integer("total").notNull().default(0), ok: integer("ok").notNull().default(0),
  latencySum: integer("latency_sum").notNull().default(0), latencyN: integer("latency_n").notNull().default(0),
}, t => [primaryKey({ columns: [t.monitorId, t.bucket] }), index("check_daily_expiry_idx").on(t.bucket)]);
export const checkRegionRollup = sqliteTable("check_region_rollup", {
  monitorId: text("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  region: text("region").notNull(), bucket: integer("bucket", { mode: "timestamp_ms" }).notNull(),
  total: integer("total").notNull().default(0), ok: integer("ok").notNull().default(0),
  latencySum: integer("latency_sum").notNull().default(0), latencyN: integer("latency_n").notNull().default(0),
}, t => [primaryKey({ columns: [t.monitorId, t.bucket, t.region] }), index("check_region_expiry_idx").on(t.bucket)]);
export const d1Assertion = sqliteTable("d1_assertion", { ok: integer("ok").notNull() }, () => [check("ok", sql`ok = 1`)]);

/** Conflict fence for a staged MCP result; indexed by monitor, never a history scan. */
export const d1MonitorRevision = sqliteTable("d1_monitor_revision", {
  monitorId: text("monitor_id").primaryKey().references(() => monitor.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull().default(0),
});
export const rdapLease = sqliteTable("rdap_lease", {
  key: text("key").primaryKey(), token: text("token").notNull(), until: integer("until", { mode: "timestamp_ms" }).notNull(),
}, t => [index("rdap_lease_expiry_idx").on(t.until)]);

/** Scratch rows exist only inside a false-alarm correction batch. */
export const falseAlarmRun = sqliteTable("d1_false_alarm_run", {
  operationId: text("operation_id").notNull(), checkedAt: integer("checked_at").notNull(),
}, t => [primaryKey({ columns: [t.operationId, t.checkedAt] })]);

export const idempotencyKey = sqliteTable(
  "idempotency_key",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    scope: text("scope").notNull(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    path: text("path").notNull(),
    key: text("key").notNull(),
    requestHash: text("request_hash").notNull(),
    state: text("state").$type<"in_progress" | "completed">().notNull().default("in_progress"),
    responseStatus: integer("response_status"),
    responseBody: text("response_body"),
    responseContentType: text("response_content_type"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  },
  (t) => [uniqueIndex("idempotency_key_unique").on(t.scope, t.organizationId, t.method, t.path, t.key), index("idempotency_key_created_idx").on(t.createdAt)],
);
