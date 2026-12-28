import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  doublePrecision,
  index,
  foreignKey,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { AlertGroupingMode, ApiFlow, GroupedIncident, ServerSnapshot, DomainExpiry, IncidentDiagnostics, JsonAssertion, McpConfig, McpToolSchema, McpObservation, McpCheckDiagnostics, McpAlertEvent, MetricAlertEvent, InboundSource, RedactedFieldChange, ServerAlertMetric, MonitorMetric, MonitorMetricStates } from "@openuptime/repo";
import { organization, user } from "./auth-schema";

export const monitorType = pgEnum("monitor_type", ["http", "tcp", "dns", "heartbeat", "postgres", "mysql", "redis", "websocket", "domain", "mcp", "evm", "solana", "ping"]);
export const monitorStatus = pgEnum("monitor_status", ["pending", "up", "degraded", "down", "paused"]);
export const incidentStatus = pgEnum("incident_status", ["investigating", "identified", "monitoring", "resolved"]);
export const incidentUpdateVisibility = pgEnum("incident_update_visibility", ["public", "internal"]);
export const incidentSeverity = pgEnum("incident_severity", ["minor", "major"]);
export const channelType = pgEnum("channel_type", ["email", "slack", "telegram", "webhook", "pagerduty", "lark", "push", "discord", "teams", "ntfy", "bark", "apprise", "browser"]);

/** A project groups monitors, status pages, channels and maintenance inside one workspace (organization). */
export const project = pgTable(
  "project",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Repeat a push alert every N minutes until the incident is acknowledged or resolved; null = off. */
    reminderIntervalMin: integer("reminder_interval_min"),
    /** Whether repeats also go to email channels (push channels always get them when repeats are on). */
    reminderEmail: boolean("reminder_email").notNull().default(false),
    /** Ordered escalation steps: [{ channelIds, escalateAfterMin }], minutes counted from the start of the incident. */
    escalation: jsonb("escalation").$type<{ channelIds: string[]; escalateAfterMin: number }[]>().notNull().default([]),
    /** Chat alert grouping: off, by project, or by one monitor tag. */
    groupingMode: text("grouping_mode").$type<AlertGroupingMode>().notNull().default("off"),
    /** The monitor tag selected when groupingMode is "tag". */
    groupingTag: text("grouping_tag"),
    /** Minutes between grouped update summaries while members arrive or recover. */
    groupingUpdateMin: integer("grouping_update_min").notNull().default(5),
    /** Minutes between repeats of an unchanged still-failing group; null = off. */
    groupingRepeatMin: integer("grouping_repeat_min"),
    /** true = the alerting settings above apply; false = the project follows the workspace default in workspace_setting. */
    alertingCustom: boolean("alerting_custom").notNull().default(false),
    /** Last incident number handed out in this project; bumped atomically when an incident is created. */
    incidentSeq: integer("incident_seq").notNull().default(0),
  },
  (t) => [index("project_org_idx").on(t.organizationId), uniqueIndex("project_org_id_unique").on(t.organizationId, t.id)],
);

const projectRef = () => uuid("project_id");
const requiredProjectRef = () => uuid("project_id").notNull();

export const monitor = pgTable(
  "monitor",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: requiredProjectRef(),
    importSource: text("import_source"),
    importSourceId: text("import_source_id"),
    name: text("name").notNull(),
    type: monitorType("type").notNull().default("http"),
    /** URL for http, ws(s):// URL for websocket, host:port for tcp / postgres / mysql / redis, hostname for dns. */
    target: text("target").notNull(),
    method: text("method").notNull().default("GET"),
    requestBody: text("request_body"),
    domainExpiryWarnDays: integer("domain_expiry_warn_days").notNull().default(30),
    domainExpiry: jsonb("domain_expiry").$type<DomainExpiry>(),
    mcpConfig: jsonb("mcp_config").$type<McpConfig>(),
    mcpBaseline: jsonb("mcp_baseline").$type<McpToolSchema[]>(),
    mcpObservation: jsonb("mcp_observation").$type<McpObservation>(),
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
    regions: text("regions").array().notNull().default(["auto"]),
    status: monitorStatus("status").notNull().default("pending"),
    /** When `status` last changed: the start of the current streak, which bounds what counts as handled during it. */
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }).notNull().defaultNow(),
    /** due time the claim of the run that started last had assigned; a redelivered queue message carries the same one */
    lastRunToken: timestamp("last_run_token", { withTimezone: true }),
    /** Claim order is independent of the interval and heartbeat deadline. */
    runGeneration: integer("run_generation").notNull().default(0),
    coverageRevision: integer("coverage_revision").notNull().default(0),
    coverageGeneration: integer("coverage_generation").notNull().default(0),
    coverageHeartbeatVersion: integer("coverage_heartbeat_version").notNull().default(0),
    lastRunGeneration: integer("last_run_generation").notNull().default(0),
    paused: boolean("paused").notNull().default(false),
    heartbeatToken: text("heartbeat_token"),
    /** http: response body must contain (or, with keywordMode "absent", must not contain) this text, or with "matches"/"not_matches" match this RE2 pattern; websocket: the first message back */
    keyword: text("keyword"),
    keywordMode: text("keyword_mode").notNull().default("contains"),
    /** http, with a redirect status expected: where the redirect must lead (absolute URL, or a path on the target's site) */
    expectedLocation: text("expected_location"),
    /** http: assertions on the JSON response body, all of which must hold */
    jsonAssertions: jsonb("json_assertions").$type<JsonAssertion[]>().notNull().default([]),
    changePaths: jsonb("change_paths").$type<string[]>().notNull().default([]),
    changeBaseline: jsonb("change_baseline").$type<Record<string, import("@openuptime/repo").FieldValue>>(),
    /** http: numeric JSON response fields charted per region, with optional threshold alerts */
    metrics: jsonb("metrics").$type<MonitorMetric[]>().notNull().default([]),
    /** Internal per-region metric threshold state; never monitor configuration. */
    metricStates: jsonb("metric_states").$type<MonitorMetricStates>(),
    changeGeneration: integer("change_generation").notNull().default(0),
    /** When field-change history started for the current baseline; null until a baseline is recorded. */
    changeHistorySince: timestamp("change_history_since", { withTimezone: true }),
    /** http: further requests made after the first one, using values read from earlier answers */
    apiFlow: jsonb("api_flow").$type<ApiFlow>(),
    /** http: extra request headers (also used for bearer / basic auth) */
    headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
    /** websocket: text sent once the connection is open; a reply must then come back */
    wsMessage: text("ws_message"),
    dnsRecordType: text("dns_record_type").$type<"A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS">().notNull().default("A"),
    dnsExpectedValue: text("dns_expected_value"),
    dnsMatchMode: text("dns_match_mode").$type<"exact" | "contains">().notNull().default("exact"),
    /** heartbeat: how long after the expected ping we wait before declaring it missed */
    graceSec: integer("grace_sec").notNull().default(0),
    /** alert only these channels; empty = every enabled channel in the org */
    channelIds: uuid("channel_ids").array().notNull().default([]),
    /** free-form labels for grouping and filtering */
    tags: text("tags").array().notNull().default([]),
    /** a successful check slower than this marks the monitor "degraded" */
    slowThresholdMs: integer("slow_threshold_ms").notNull().default(1500),
    /** open a "slow" incident after this many consecutive slow checks; 0 = never alert on latency */
    slowAlertAfter: integer("slow_alert_after").notNull().default(0),
    consecutiveSlow: integer("consecutive_slow").notNull().default(0),
    /** while this monitor is down, a failure of this one opens no incident and sends no alert (same project, never a cycle) */
    dependsOnMonitorId: uuid("depends_on_monitor_id").references((): AnyPgColumn => monitor.id, { onDelete: "set null" }),
    /** several regions: this many must fail before the monitor goes down; 0 = a majority of the regions that answered */
    minRegionsFailing: integer("min_regions_failing").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("monitor_org_idx").on(t.organizationId),
    index("monitor_due_idx").on(t.nextCheckAt).where(sql`${t.paused} = false`),
    uniqueIndex("monitor_heartbeat_token_idx").on(t.heartbeatToken),
    uniqueIndex("monitor_import_source_unique").on(t.organizationId, t.projectId, t.importSource, t.importSourceId),
    foreignKey({ name: "monitor_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/**
 * A bounded HTTPS JSON inventory of HTTP monitors. Each connection owns a dedicated source namespace in its project;
 * its monitors keep their usual import source/id identity. Periodic refresh only adds rows or edits fields the
 * inventory supplies, never removes anything.
 */
export const monitorInventory = pgTable(
  "monitor_inventory",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: requiredProjectRef(),
    source: text("source").notNull(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
    refreshEnabled: boolean("refresh_enabled").notNull().default(false),
    refreshIntervalSec: integer("refresh_interval_sec").notNull().default(3600),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastFetchedAt: timestamp("last_fetched_at", { withTimezone: true }),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastError: text("last_error"),
    lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
    nextRefreshAt: timestamp("next_refresh_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("monitor_inventory_source_unique").on(t.organizationId, t.projectId, t.source),
    index("monitor_inventory_refresh_idx").on(t.nextRefreshAt).where(sql`${t.refreshEnabled} = true`),
    foreignKey({ name: "monitor_inventory_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/**
 * One OAuth refresh at a time per MCP monitor, without holding a database connection during the token request.
 * A row is a lease: whoever inserted it (or replaced an expired one) may refresh until `leaseUntil`.
 */
export const mcpOAuthLease = pgTable("mcp_oauth_lease", {
  monitorId: uuid("monitor_id").primaryKey().references(() => monitor.id, { onDelete: "cascade" }),
  leaseToken: uuid("lease_token").notNull(),
  leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull(),
});

/** Append-only observations and configuration fences. No historical backfill from mutable status or incidents. */
export const monitorObservation = pgTable("monitor_observation", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull().defaultNow(),
  state: text("state").$type<"up" | "down" | "degraded" | "paused" | "unknown">().notNull(),
  validUntil: timestamp("valid_until", { withTimezone: true }),
  maintenanceUntil: timestamp("maintenance_until", { withTimezone: true }),
  revision: integer("revision").notNull(),
  generation: integer("generation"),
  intervalSec: integer("interval_sec"),
  graceSec: integer("grace_sec"),
  timeoutMs: integer("timeout_ms"),
}, (t) => [index("monitor_observation_time_idx").on(t.monitorId, t.observedAt, t.id)]);

/** Redacted, bounded history of watched HTTP field changes, recorded independently of notification delivery. */
export const fieldChangeEvent = pgTable(
  "field_change_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: requiredProjectRef(),
    monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
    /** The monitor's change generation this event belongs to; makes concurrent records idempotent. */
    generation: integer("generation").notNull(),
    changes: jsonb("changes").$type<RedactedFieldChange[]>().notNull(),
  },
  (t) => [
    uniqueIndex("field_change_event_monitor_generation_idx").on(t.monitorId, t.generation),
    index("field_change_event_monitor_time_idx").on(t.monitorId, t.changedAt),
    index("field_change_event_project_time_idx").on(t.organizationId, t.projectId, t.changedAt),
    foreignKey({ name: "field_change_event_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

export const rdapCache = pgTable("rdap_cache", { key: text("key").primaryKey(), value: jsonb("value").$type<unknown>().notNull(), expiresAt: timestamp("expires_at", { withTimezone: true }).notNull() }, (t) => [index("rdap_cache_expiry_idx").on(t.expiresAt)]);

/**
 * Bounded operator record for remote probes: one row per configured probe endpoint (the configured set bounds the table).
 * `instance` is a digest of the endpoint, so a row follows its probe when the list is reordered and never holds a URL.
 * Written by whichever API process or Worker ran the check, with per-field newest-wins merges so out-of-order workers
 * cannot replace a newer contact time, failure or capability answer with an older one. No target, payload or credential
 * ever reaches this table.
 */
export const probeStatus = pgTable("probe_status", {
  region: text("region").notNull(),
  instance: text("instance").notNull(),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
  lastFailureReason: text("last_failure_reason"),
  version: text("version"),
  capabilities: jsonb("capabilities").$type<string[] | null>(),
  infoObservedAt: timestamp("info_observed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.region, t.instance] })]);

export const checkResult = pgTable(
  "check_result",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    region: text("region").notNull().default("auto"),
    ok: boolean("ok").notNull(),
    statusCode: integer("status_code"),
    latencyMs: integer("latency_ms"),
    error: text("error"),
    mcp: jsonb("mcp").$type<McpCheckDiagnostics>(),
    /** Numeric readings extracted from this response, keyed by configured JSON path; null means a gap. */
    metrics: jsonb("metrics").$type<Record<string, number | null>>(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when a person marked the incident this failed check belonged to as a false alarm: `ok` was then turned on, and this lets it be turned back. */
    falseAlarmIncidentId: uuid("false_alarm_incident_id"),
  },
  (t) => [
    index("check_result_monitor_time_idx").on(t.monitorId, t.checkedAt),
    index("check_result_false_alarm_idx").on(t.falseAlarmIncidentId).where(sql`${t.falseAlarmIncidentId} is not null`),
  ],
);

/** Pre-aggregated check results per monitor and hour: uptime and latency stats read this instead of scanning check_result. */
export const checkRollup = pgTable(
  "check_rollup",
  {
    monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
    bucket: timestamp("bucket", { withTimezone: true }).notNull(),
    total: integer("total").notNull().default(0),
    ok: integer("ok").notNull().default(0),
    latencySum: bigint("latency_sum", { mode: "number" }).notNull().default(0),
    latencyN: integer("latency_n").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.bucket] })],
);

export const incident = pgTable(
  "incident",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    monitorId: uuid("monitor_id").references(() => monitor.id, { onDelete: "set null" }),
    /** The project the incident belongs to; it keeps it when its monitor is deleted. */
    projectId: requiredProjectRef(),
    /** Sequential number inside the project (INC-12). */
    number: integer("number"),
    title: text("title").notNull(),
    status: incidentStatus("status").notNull().default("investigating"),
    severity: incidentSeverity("severity").notNull().default("major"),
    auto: boolean("auto").notNull().default(false),
    assigneeId: text("assignee_id").references(() => user.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    /** short human-readable reason an automatic incident opened or was reopened ("3 of 3 regions failed") */
    evaluationNote: text("evaluation_note"),
    /** What the failing check saw from each region when an automatic incident opened or reopened. Never public. */
    diagnostics: jsonb("diagnostics").$type<IncidentDiagnostics>(),
    /** When the next repeat alert is due; null once acknowledged, resolved, capped or when repeats are off. */
    nextReminderAt: timestamp("next_reminder_at", { withTimezone: true }),
    reminderCount: integer("reminder_count").notNull().default(0),
    /** How many escalation steps have fired, and when the next one is due (null = none left). */
    escalationLevel: integer("escalation_level").notNull().default(0),
    nextEscalationAt: timestamp("next_escalation_at", { withTimezone: true }),
    /** Short cause, written once it is known. Public once the incident is resolved and the write-up is published. */
    rootCause: text("root_cause"),
    /** Longer write-up (markdown or plain text). Public once the incident is resolved and the write-up is published. */
    postmortem: text("postmortem"),
    /** When a person chose to show the root cause and postmortem on the status page; null keeps them private. */
    postmortemPublishedAt: timestamp("postmortem_published_at", { withTimezone: true }),
    /** When a person marked this incident as a false alarm: its failed checks no longer count against uptime and it is left off status pages. */
    falseAlarmAt: timestamp("false_alarm_at", { withTimezone: true }),
    falseAlarmReason: text("false_alarm_reason"),
    falseAlarmById: text("false_alarm_by_id").references(() => user.id, { onDelete: "set null" }),
  },
  (t) => [
    index("incident_org_idx").on(t.organizationId, t.startedAt),
    // the flap, reopen and "handled by a person" lookups all start from one monitor's recent incidents
    index("incident_monitor_idx").on(t.monitorId, t.startedAt),
    uniqueIndex("incident_project_number_idx").on(t.projectId, t.number),
    // at most one open automatic outage and one open automatic latency incident per monitor, even when two checks race
    uniqueIndex("incident_open_auto_idx")
      .on(t.monitorId, sql`(${t.severity} = 'minor')`)
      .where(sql`${t.auto} and ${t.resolvedAt} is null and ${t.monitorId} is not null`),
    foreignKey({ name: "incident_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

export const incidentUpdate = pgTable(
  "incident_update",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    incidentId: uuid("incident_id").notNull().references(() => incident.id, { onDelete: "cascade" }),
    status: incidentStatus("status").notNull(),
    body: text("body").notNull(),
    /** "internal" updates are visible to the team only: never on status pages, feeds or subscriber emails. */
    visibility: incidentUpdateVisibility("visibility").notNull().default("public"),
    authorId: text("author_id").references(() => user.id, { onDelete: "set null" }),
    /** Written by a person (session, API key or agent), as opposed to the checks. Survives the author's account being deleted. */
    byPerson: boolean("by_person").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("incident_update_incident_idx").on(t.incidentId, t.createdAt)],
);

export const alertChannel = pgTable(
  "alert_channel",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    type: channelType("type").notNull(),
    name: text("name").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    enabled: boolean("enabled").notNull().default(true),
    /** New monitors (of the channel's project, or of every project for a workspace-wide channel) start out alerting this channel. */
    autoEnable: boolean("auto_enable").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("alert_channel_org_project_idx").on(t.organizationId, t.projectId),
    foreignKey({ name: "alert_channel_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** A phone registered for push alerts. Belongs to a user, not to a channel: a `push` channel reaches every member's devices. */
export const pushDevice = pgTable(
  "push_device",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    /** the APNs device token (hex), or a browser's push endpoint URL; one device is one row, whoever registered it last owns it */
    token: text("token").notNull(),
    platform: text("platform").notNull().default("ios"),
    /** sandbox | production: which APNs host the token belongs to */
    environment: text("environment").notNull().default("production"),
    locale: text("locale"),
    name: text("name"),
    /** opted in to critical alerts: a "down" push may break through Do Not Disturb */
    critical: boolean("critical").notNull().default(false),
    /** browser subscriptions (platform "web"): `token` holds the push endpoint URL, these its encryption keys (base64url) */
    p256dh: text("p256dh"),
    auth: text("auth"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("push_device_token_idx").on(t.token), index("push_device_user_idx").on(t.userId)],
);

/** One row per attempt to notify a channel (or the subscribers of a status page), kept for the workspace's retention window. */
export const alertDelivery = pgTable(
  "alert_delivery",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: projectRef(),
    /** no foreign key: the log outlives a removed channel, so the name and type are snapshotted */
    channelId: uuid("channel_id"),
    channelName: text("channel_name").notNull(),
    channelType: text("channel_type").notNull(),
    /** incident.opened | incident.resolved | test | subscribers */
    kind: text("kind").notNull(),
    incidentId: uuid("incident_id"),
    monitorName: text("monitor_name"),
    ok: boolean("ok").notNull(),
    error: text("error"),
    /** pending | sending | sent | failed | skipped; null on rows written before delivery states existed */
    status: text("status").$type<"pending" | "sending" | "sent" | "failed" | "skipped">(),
    /** human reason shown next to the status, e.g. "failed: HTTP 500" or "skipped: channel disabled" */
    statusMessage: text("status_message"),
    /** Preformatted grouped chat summary, kept so retries send the same text. */
    groupMessage: text("group_message"),
    /** Incidents a grouped summary covered, shown in the delivery log. */
    groupedIncidents: jsonb("grouped_incidents").$type<GroupedIncident[]>(),
    /** set when a worker took the row (pending -> sending); a row stuck in sending is handed back after a few minutes */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    emailQuotaAttempted: boolean("email_quota_attempted").notNull().default(false),
    /** set when the incident was acknowledged after this alert went out */
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(1),
    /** set while a failed incident alert is waiting for another attempt */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("alert_delivery_org_time_idx").on(t.organizationId, t.createdAt),
    index("alert_delivery_retry_idx").on(t.nextAttemptAt),
    index("alert_delivery_status_idx").on(t.status, t.claimedAt),
    index("alert_delivery_incident_idx").on(t.incidentId),
    foreignKey({ name: "alert_delivery_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** A project-scoped inbound alert source. Its credential is stored only as a SHA-256 hash and can be rotated or revoked. */
export const inboundIntegration = pgTable(
  "inbound_integration",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: requiredProjectRef(),
    name: text("name").notNull(),
    /** Which webhook format this credential accepts; a token never authorizes another source. */
    source: text("source").$type<InboundSource>().notNull(),
    /** Channels selected by an operator; a payload cannot add or change them. */
    channelIds: uuid("channel_ids").array().notNull().default([]),
    tokenHash: text("token_hash").notNull(),
    /** A short non-secret hint so operators can tell credentials apart without viewing them. */
    tokenHint: text("token_hint").notNull().default(""),
    enabled: boolean("enabled").notNull().default(true),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("inbound_integration_token_hash_idx").on(t.tokenHash),
    index("inbound_integration_org_project_idx").on(t.organizationId, t.projectId),
    foreignKey({ name: "inbound_integration_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** Current state of one external alert identity, linked to the internal incident of its latest occurrence. */
export const inboundAlert = pgTable(
  "inbound_alert",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: requiredProjectRef(),
    integrationId: uuid("integration_id").notNull().references(() => inboundIntegration.id, { onDelete: "cascade" }),
    source: text("source").$type<InboundSource>().notNull(),
    identity: text("identity").notNull(),
    state: text("state").$type<"firing" | "resolved">().notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    summary: text("summary").notNull().default(""),
    labels: jsonb("labels").$type<Record<string, string>>().notNull().default({}),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }).notNull(),
    /** The internal incident of the latest fired occurrence, kept for inspection and delivery retries. */
    incidentId: uuid("incident_id").references(() => incident.id, { onDelete: "set null" }),
    /** Maintenance held back the opening of the current occurrence: the first repeat after the window sends it. */
    openingSuppressed: boolean("opening_suppressed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("inbound_alert_identity_idx").on(t.integrationId, t.identity),
    index("inbound_alert_org_project_idx").on(t.organizationId, t.projectId),
    index("inbound_alert_incident_idx").on(t.incidentId),
    foreignKey({ name: "inbound_alert_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** One active (or recently closed) grouped alert per project, grouping key and destination channel. */
export const alertGroup = pgTable(
  "alert_group",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    /** "project" or "tag:<name>": groups never cross projects or destinations. */
    groupKey: text("group_key").notNull(),
    /** Human label shown in summaries (project name or tag). */
    label: text("label").notNull().default(""),
    status: text("status").$type<"active" | "resolved">().notNull().default("active"),
    /** Incremented whenever a closed group starts a new failure cycle. */
    cycle: integer("cycle").notNull().default(1),
    updateIntervalMin: integer("update_interval_min").notNull().default(5),
    repeatIntervalMin: integer("repeat_interval_min"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    nextUpdateAt: timestamp("next_update_at", { withTimezone: true }),
    nextRepeatAt: timestamp("next_repeat_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("alert_group_destination_idx").on(t.organizationId, t.projectId, t.channelId, t.groupKey),
    index("alert_group_due_idx").on(t.status, t.nextUpdateAt, t.nextRepeatAt),
    foreignKey({ name: "alert_group_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** Incidents an alert group includes in its current cycle, and whether the last message reported them active. */
export const alertGroupMember = pgTable(
  "alert_group_member",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id").notNull().references(() => alertGroup.id, { onDelete: "cascade" }),
    incidentId: uuid("incident_id").notNull(),
    monitorId: uuid("monitor_id"),
    monitorName: text("monitor_name").notNull(),
    incidentTitle: text("incident_title").notNull(),
    cycle: integer("cycle").notNull().default(1),
    /** currently failing as far as the latest event says */
    active: boolean("active").notNull().default(true),
    /** active state the last sent first alert or summary reported */
    notifiedActive: boolean("notified_active").notNull().default(false),
    /** Immediate delivery row for the first failure of a cycle, reused by routing retries. */
    firstDeliveryId: uuid("first_delivery_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("alert_group_member_incident_idx").on(t.groupId, t.incidentId),
    index("alert_group_member_cycle_idx").on(t.groupId, t.cycle),
  ],
);

/** Recipient notifications committed with their incident transition or field baseline; legacy table name retained. */
export const mcpAlertOutbox = pgTable("mcp_alert_outbox", {
  id: uuid("id").primaryKey().defaultRandom(),
  sequence: bigserial("sequence", { mode: "number" }).notNull(),
  eventKey: text("event_key").notNull(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  deliveryId: uuid("delivery_id").notNull().references(() => alertDelivery.id, { onDelete: "cascade" }),
  recipient: text("recipient").notNull(),
  channelId: uuid("channel_id"),
  event: jsonb("event").$type<McpAlertEvent | import("@openuptime/repo").FieldAlertEvent | MetricAlertEvent>().notNull(),
  status: text("status").$type<"pending" | "leased" | "sent" | "skipped" | "failed">().notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  quotaAttempted: boolean("quota_attempted").notNull().default(false),
  quotaDecision: text("quota_decision").$type<"granted" | "denied">(),
  leaseToken: uuid("lease_token"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex("mcp_alert_outbox_event_recipient_idx").on(t.eventKey, t.recipient), index("mcp_alert_outbox_due_idx").on(t.status, t.nextAttemptAt), index("mcp_alert_outbox_order_idx").on(t.monitorId, t.recipient, t.sequence)]);

/** Per-workspace preferences; a missing row means defaults. */
export const workspaceSetting = pgTable("workspace_setting", {
  organizationId: text("organization_id").primaryKey().references(() => organization.id, { onDelete: "cascade" }),
  alertLogRetentionDays: integer("alert_log_retention_days").notNull().default(30),
  /** raw check results older than this are deleted (hourly rollups are kept for a year regardless) */
  checkRetentionDays: integer("check_retention_days").notNull().default(90),
  /** opt-in: email the owners a summary of the previous month on the first days of each month */
  monthlyReport: boolean("monthly_report").notNull().default(false),
  /** the month (YYYY-MM) a report was last claimed for, so each month is sent once */
  lastReportMonth: text("last_report_month"),
  /** Default repeat and escalation for projects that have no settings of their own (project.alerting_custom = false). */
  reminderIntervalMin: integer("reminder_interval_min"),
  reminderEmail: boolean("reminder_email").notNull().default(false),
  /** Only workspace-wide channels: the default applies to every project. */
  escalation: jsonb("escalation").$type<{ channelIds: string[]; escalateAfterMin: number }[]>().notNull().default([]),
  groupingMode: text("grouping_mode").$type<AlertGroupingMode>().notNull().default("off"),
  groupingTag: text("grouping_tag"),
  groupingUpdateMin: integer("grouping_update_min").notNull().default(5),
  groupingRepeatMin: integer("grouping_repeat_min"),
});

/** While a window is active, monitors it covers keep being checked but open no incidents and send no alerts. */
export const maintenanceWindow = pgTable(
  "maintenance_window",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: requiredProjectRef(),
    name: text("name").notNull(),
    seriesId: uuid("series_id"),
    recurrence: jsonb("recurrence").$type<import("@openuptime/repo").MaintenanceRecurrence>(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    /** empty = every monitor in the project */
    monitorIds: uuid("monitor_ids").array().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("maintenance_org_idx").on(t.organizationId, t.startsAt),
    index("maintenance_series_idx").on(t.organizationId, t.seriesId),
    foreignKey({ name: "maintenance_window_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

export const statusPage = pgTable(
  "status_page",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: requiredProjectRef(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    customDomain: text("custom_domain"),
    theme: text("theme").notNull().default("light"),
    showLatency: boolean("show_latency").notNull().default(true),
    externalUrl: text("external_url"),
    hideBranding: boolean("hide_branding").notNull().default(false),
    /** uptime bars are green at or above this percentage, amber at or above `uptimeWarnPct`, red below */
    uptimeOkPct: doublePrecision("uptime_ok_pct").notNull().default(99.9),
    uptimeWarnPct: doublePrecision("uptime_warn_pct").notNull().default(98),
    /** whether the public MCP tools may serve this page */
    mcpEnabled: boolean("mcp_enabled").notNull().default(true),
    /** subscribers get a reminder this many hours before maintenance starts; 0 turns it off */
    maintenanceReminderHours: integer("maintenance_reminder_hours").notNull().default(24),
    /** the owner's stylesheet for the public page, checked on save so it cannot load anything or leave its <style> */
    customCss: text("custom_css"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("status_page_slug_idx").on(t.slug), foreignKey({ name: "status_page_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade")],
);

/** Fixed-window counters for public endpoints and tiny named leases, shared across Worker isolates via Postgres. */
export const rateLimit = pgTable("rate_limit", {
  key: text("key").primaryKey(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull().defaultNow(),
  count: integer("count").notNull().default(0),
});

export const statusSubscriber = pgTable(
  "status_subscriber",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    statusPageId: uuid("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    /** doubles as the confirm and unsubscribe secret */
    token: text("token").notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    /** language of the subscribe request, used for the emails they get */
    locale: text("locale"),
    /** components (monitors) the subscriber wants mail about; empty = all of the page */
    monitorIds: uuid("monitor_ids").array().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("status_subscriber_page_email_idx").on(t.statusPageId, t.email), uniqueIndex("status_subscriber_token_idx").on(t.token)],
);

/** One row per maintenance window and status page whose subscribers were reminded; inserting it first is the claim. */
export const maintenanceReminder = pgTable(
  "maintenance_reminder",
  {
    maintenanceId: uuid("maintenance_id").notNull().references(() => maintenanceWindow.id, { onDelete: "cascade" }),
    statusPageId: uuid("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.maintenanceId, t.statusPageId] })],
);

export const statusPageComponent = pgTable("status_page_component", {
  id: uuid("id").primaryKey().defaultRandom(),
  statusPageId: uuid("status_page_id").notNull().references(() => statusPage.id, { onDelete: "cascade" }),
  monitorId: uuid("monitor_id").notNull().references(() => monitor.id, { onDelete: "cascade" }),
  groupName: text("group_name").notNull().default("Services"),
  position: integer("position").notNull().default(0),
  visible: boolean("visible").notNull().default(true),
});

/** The install key of a project's server agents: it can only report metrics, and is shown again in the dashboard. */
export const serverAgentKey = pgTable(
  "server_agent_key",
  {
    projectId: uuid("project_id").primaryKey(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    key: text("key").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
  },
  (t) => [foreignKey({ name: "server_agent_key_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade")],
);

/** A machine running the agent; registered by its first report. */
export const server = pgTable(
  "server",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    /** heartbeat monitor that turns missed reports into incidents; null = no offline alerts */
    monitorId: uuid("monitor_id").references(() => monitor.id, { onDelete: "set null" }),
    machineId: text("machine_id").notNull(),
    name: text("name").notNull(),
    tags: text("tags").array().notNull().default([]),
    hostname: text("hostname").notNull().default(""),
    os: text("os").notNull().default(""),
    platform: text("platform").notNull().default(""),
    kernel: text("kernel").notNull().default(""),
    arch: text("arch").notNull().default(""),
    cpuModel: text("cpu_model").notNull().default(""),
    cores: integer("cores").notNull().default(0),
    memTotal: bigint("mem_total", { mode: "number" }).notNull().default(0),
    swapTotal: bigint("swap_total", { mode: "number" }).notNull().default(0),
    bootTime: timestamp("boot_time", { withTimezone: true }),
    agentVersion: text("agent_version").notNull().default(""),
    intervalSec: integer("interval_sec").notNull().default(60),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /** the latest report: metrics, every disk and mount, every interface with its addresses */
    snapshot: jsonb("snapshot").$type<ServerSnapshot>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("server_machine_unique").on(t.projectId, t.machineId),
    index("server_org_idx").on(t.organizationId),
    foreignKey({ name: "server_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);

/** One report's numbers; raw rows are kept for a week. */
export const serverMetric = pgTable(
  "server_metric",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    serverId: uuid("server_id").notNull().references(() => server.id, { onDelete: "cascade" }),
    /** Deduplicate delayed retries for as long as the metric is retained. Older agents omit this id. */
    reportId: text("report_id"),
    ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
    cpu: doublePrecision("cpu").notNull().default(0),
    memUsed: bigint("mem_used", { mode: "number" }).notNull().default(0),
    memCached: bigint("mem_cached", { mode: "number" }).notNull().default(0),
    swapUsed: bigint("swap_used", { mode: "number" }).notNull().default(0),
    diskUsed: bigint("disk_used", { mode: "number" }).notNull().default(0),
    diskTotal: bigint("disk_total", { mode: "number" }).notNull().default(0),
    diskReadBps: doublePrecision("disk_read_bps").notNull().default(0),
    diskWriteBps: doublePrecision("disk_write_bps").notNull().default(0),
    netRxBps: doublePrecision("net_rx_bps").notNull().default(0),
    netTxBps: doublePrecision("net_tx_bps").notNull().default(0),
    load1: doublePrecision("load1").notNull().default(0),
    load5: doublePrecision("load5").notNull().default(0),
    load15: doublePrecision("load15").notNull().default(0),
  },
  // the second index serves the retention purge, which deletes by age across all servers
  (t) => [
    index("server_metric_server_ts_idx").on(t.serverId, t.ts),
    index("server_metric_ts_idx").on(t.ts),
    uniqueIndex("server_metric_report_idx").on(t.serverId, t.reportId).where(sql`${t.reportId} is not null`),
  ],
);

/** Optional per-server rules that warn when CPU, memory or a disk mount stays above a threshold. */
export const serverAlertRule = pgTable(
  "server_alert_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    serverId: uuid("server_id").notNull().references(() => server.id, { onDelete: "cascade" }),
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
    channelIds: uuid("channel_ids").array().notNull().default([]),
    aboveStreak: integer("above_streak").notNull().default(0),
    belowStreak: integer("below_streak").notNull().default(0),
    active: boolean("active").notNull().default(false),
    activeSince: timestamp("active_since", { withTimezone: true }),
    /** report identifier last evaluated, so a replay cannot advance a streak */
    lastReportId: text("last_report_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("server_alert_rule_target_idx").on(t.serverId, t.metric, t.mount),
    index("server_alert_rule_server_idx").on(t.serverId),
  ],
);

/**
 * One row per `Idempotency-Key` a create request carried, kept for a day so a retry replays the first response
 * instead of creating a second record. `scope` is the verified credential's name (a user or credential id, never a
 * secret); `request_hash` tells a retry of the same request from a different one reusing the key.
 */
export const idempotencyKey = pgTable(
  "idempotency_key",
  {
    id: uuid("id").primaryKey().defaultRandom(),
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
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("idempotency_key_unique").on(t.scope, t.organizationId, t.method, t.path, t.key), index("idempotency_key_created_idx").on(t.createdAt)],
);


/**
 * A probe that polls the API over an outbound HTTPS connection to claim checks for a private region. It belongs to one
 * project: its region and credential can only receive that project's jobs. A revoked row stays for connection history.
 */
export const enrolledProbe = pgTable(
  "enrolled_probe",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: requiredProjectRef(),
    name: text("name").notNull(),
    /** Region id monitors in its project select; private to that project while active. */
    region: text("region").notNull(),
    /** SHA-256 of the bearer token; the token itself is only shown once at enrollment or rotation. */
    tokenHash: text("token_hash").notNull(),
    tokenHint: text("token_hint").notNull(),
    capabilities: jsonb("capabilities").$type<string[]>().notNull().default([]),
    version: text("version").notNull().default(""),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    lastClaimAt: timestamp("last_claim_at", { withTimezone: true }),
    lastResultAt: timestamp("last_result_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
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
export const probeJob = pgTable(
  "probe_job",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    probeId: uuid("probe_id").notNull().references(() => enrolledProbe.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").notNull(),
    projectId: requiredProjectRef(),
    monitorId: uuid("monitor_id").references(() => monitor.id, { onDelete: "set null" }),
    region: text("region").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    state: text("state").$type<"pending" | "leased" | "completed" | "expired" | "cancelled">().notNull().default("pending"),
    leaseToken: uuid("lease_token"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    result: jsonb("result").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    index("probe_job_claim_idx").on(t.probeId, t.state, t.leaseUntil),
    index("probe_job_expiry_idx").on(t.expiresAt),
    foreignKey({ name: "probe_job_org_project_fk", columns: [t.organizationId, t.projectId], foreignColumns: [project.organizationId, project.id] }).onDelete("cascade"),
  ],
);
