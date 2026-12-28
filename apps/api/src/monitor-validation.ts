import type { McpConfig } from "@openuptime/repo";
import { z } from "zod";
import { HTTP_METHODS, MAX_REQUEST_BODY_BYTES, requestBodyProblem } from "./http-request";
import { KEYWORD_MODES, keywordProblem, MAX_KEYWORD_LENGTH } from "./keyword";
import { mcpConfigPatchSchema, mcpConfigSchema } from "./mcp-config";
import { changePathsSchema, fieldConfigProblem } from "./field-changes";
import { metricConfigProblem, monitorMetricsSchema } from "./monitor-metric-schema";
import { jsonAssertionsSchema } from "./json-assert";
import { MAX_STATUS_SPEC_LENGTH, parseStatusSpec } from "./status-spec";
import { apiFlowSchema, flowHasMask } from "./api-flow";
import { MASK } from "./secrets";
import { PING_TARGET_PROBLEM, pingHost } from "./ping";
import { REGION_ID } from "./regions";

export function rpcProblem(v: { type: string; target: string }): string | null {
  if (v.type !== "evm" && v.type !== "solana") return null;
  try {
    const url = new URL(v.target);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash) return null;
  } catch { /* invalid URL */ }
  return "Blockchain RPC requires an http(s) URL without embedded credentials or a fragment";
}

export function mcpProblem(v: {type: string; target: string; mcpConfig?: McpConfig | null}): string | null {
  if (v.type !== "mcp") return v.mcpConfig ? "MCP configuration is only valid for MCP monitors" : null;
  try {
    const url = new URL(v.target);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) return "MCP requires an http(s) URL without embedded credentials or a fragment; use authentication headers";
  } catch { return "MCP requires an absolute http(s) URL"; }
  return null;
}

export const fields = {
  name: z.string().min(1).max(120).describe("Display name shown in the dashboard, alerts and status-page components."),
  type: z.enum(["http", "tcp", "dns", "heartbeat", "postgres", "mysql", "redis", "websocket", "domain", "mcp", "evm", "solana", "ping"]).describe("Check protocol; immutable after creation. HTTP checks a URL, WebSocket checks the handshake (and optionally a reply), heartbeat waits for incoming pings, ping sends one ICMP echo request (only where the checker can send ICMP), and other types check a service."),
  target: z.string().max(2048).describe("HTTP: absolute http(s) URL. WebSocket: ws:// or wss:// URL. TCP: host:port. DNS: hostname. Ping: hostname or IP address. Domain: explicit registered domain, without scheme or path; not a subdomain. Database/Redis: connection URL for that protocol. Heartbeat: leave empty. Public targets only by default."),
  mcpConfig: mcpConfigSchema.nullable().describe("MCP: requiredTools, optional schemaCheck baseline, and toolCall. Tool calls require explicit enabled=true and may incur charges or modify data. Assertions use JSON Pointer paths into the result. Manager-only configuration."),
  domainExpiryWarnDays: z.number().int().min(1).max(365).describe("Domain registration only: fail when expiration is this many days away; unknown dates also fail explicitly."),
  method: z.enum(HTTP_METHODS).describe("HTTP request method; ignored for other monitor types."),
  requestBody: z.string().max(MAX_REQUEST_BODY_BYTES).nullable().describe("HTTP request body, up to 16384 UTF-8 bytes; unavailable with GET or HEAD. Set Content-Type using headers. Null clears it. Masked values preserve stored secrets on update; owners and admins can read bodies."),
  expectedStatus: z.number().int().min(100).max(599).describe("HTTP response status that counts as healthy (200 also accepts any 2xx); an expected 3xx is checked without following the redirect. acceptedStatuses replaces it when set."),
  acceptedStatuses: z.string().max(MAX_STATUS_SPEC_LENGTH).transform((v, ctx) => {
    if (!v.trim()) return null;
    const parsed = parseStatusSpec(v);
    if ("error" in parsed) { ctx.addIssue({ code: "custom", message: parsed.error }); return z.NEVER; }
    return parsed.normalized;
  }).nullable().describe("HTTP: statuses that count as healthy, as a comma-separated list of codes (401), ranges (200-299) and classes (2xx); prefix ! to exclude (200-499,!404), and exclusions alone accept everything else (!5xx). Replaces expectedStatus when set; when the list accepts a 301, 302, 303, 307 or 308, redirects are not followed. Null or empty string uses expectedStatus."),
  intervalSec: z.number().int().min(60).max(86400).describe("Seconds between checks, or the expected heartbeat period. Domain checks are raised to at least 3600 seconds; daily checks are recommended. Hosted plans may require a longer interval."),
  timeoutMs: z.number().int().min(1000).max(30000).describe("Maximum duration of a check in milliseconds; for domain checks, each IANA/registry request has this timeout and shared cache locks wait at most 3 seconds."),
  failureThreshold: z.number().int().min(1).max(10).describe("Consecutive failed checks required before opening an incident."),
  recoveryThreshold: z.number().int().min(1).max(10).describe("Consecutive successful runs (or heartbeat pings) required to recover from down. Default 1; a multi-region vote counts once. Does not delay latency-only recovery."),
  // no count limit of its own: a region must be configured on the deployment, and only a plan can cap how many one monitor uses
  regions: z.array(z.string().regex(REGION_ID)).min(1).transform((r) => [...new Set(r)]).describe("Region ids from list_regions. auto uses this deployment; explicit regions work for HTTP, TCP, WebSocket, MCP and ping. A supplied list replaces the existing one."),
  keyword: z.string().max(MAX_KEYWORD_LENGTH).nullable().describe("HTTP response-body text, or for WebSocket the first message received, to test: plain text, or an RE2 regular expression with keywordMode matches or not_matches. Null disables keyword matching."),
  keywordMode: z.enum(KEYWORD_MODES).describe("contains or absent: the HTTP response body (or the WebSocket message) must or must not contain keyword as plain text. matches or not_matches: keyword is an RE2 regular expression that must or must not match somewhere in it; (?i) at the start ignores case. Backreferences and lookarounds are not supported."),
  // an absolute http(s) URL or a path; blank means "any destination"
  expectedLocation: z.string().trim().max(2048).refine((v) => v === "" || v.startsWith("/") || /^https?:\/\/\S+$/i.test(v), "Use a full http(s) URL or a path starting with /").transform((v) => v || null).nullable().describe("For an expected HTTP redirect (3xx), require this Location URL or path; null or empty string accepts any destination."),
  changePaths: changePathsSchema.describe("HTTP only: up to 10 paths. $ watches the whole response (JSON, plain text or HTML); other paths select JSON fields. Notify when a value changes since the last valid response, without changing uptime status. First response establishes the baseline."),
  metrics: monitorMetricsSchema.describe("HTTP only: up to 5 numeric JSON paths, each with a name, an optional unit and optional above/below threshold rules. Readings come from the check response itself and are charted per region. A reading at the threshold counts as breaching it. Threshold alerts need consecutive breaching readings and are independent of uptime, incidents and status-page subscribers."),
  jsonAssertions: jsonAssertionsSchema.describe("HTTP only: up to 10 checks on the JSON response body, all of which must hold. path is like $.data.status or $.items[0].id; op is equals, not_equals, contains, exists, not_exists, greater_than or less_than; value is compared as text, number, boolean or null to match the JSON value. Optional type (any, string, number, boolean or null) makes equals, not_equals and contains strict about the JSON type; optional status is a status list such as 2xx or 200,429 that limits the assertion to those response statuses, so one monitor can accept 200 and 429 and only assert on the 200 body. A supplied list replaces the existing one."),
  apiFlow: apiFlowSchema.nullable().describe("HTTP only: a multi-step API check. The monitor's own request runs first, then up to 5 steps in order; the check fails at the first request that fails. extract reads values ({ name, from: json with a $.path, or header with a header name }) from an answer; a later step uses them as {{name}} in its URL path or query, header values and body, never in the host. Each step has name, method, url, headers, body, expectedStatus, jsonAssertions and extract. The monitor's timeout covers all requests together. Read values are treated as secrets and removed from errors. Step header values and bodies are masked for members who are not owners or admins; masked values keep the stored ones of the step at the same position. Null removes the steps."),
  headers: z.record(z.string().max(100), z.string().max(2000)).describe("HTTP (or WebSocket handshake) request headers; replaces the header map. An empty object removes all custom headers. Existing masked values preserve stored secrets."),
  // sent as one text message after the handshake; blank means "handshake only"
  wsMessage: z.string().max(2000).transform((v) => v || null).nullable().describe("WebSocket only: text message sent once the connection is open; a message must then come back within the timeout. Not a secret: put credentials in headers. Null or empty string checks the handshake only."),
  dnsRecordType: z.enum(["A", "AAAA", "CNAME", "MX", "TXT", "NS"]).describe("DNS record type; default A. Queries Cloudflare's public DoH resolver."),
  dnsExpectedValue: z.string().max(2000).transform((v) => v || null).nullable().describe("Optional DNS answer value. At least one answer of the selected type must match. TXT uses quoted DNS presentation; MX includes priority. Empty or null accepts any answer of that type."),
  dnsMatchMode: z.enum(["exact", "contains"]).describe("DNS answer match: exact or case-sensitive substring. Hostnames in CNAME/NS and MX exact matches ignore case and trailing dots."),
  graceSec: z.number().int().min(0).max(86400).describe("Extra seconds allowed after a heartbeat deadline before it counts as missed; used only for heartbeat monitors."),
  channelIds: z.array(z.string().uuid()).max(50).describe("Alert-channel UUIDs from list_channels. Replaces the selected channels; an empty list clears them. Newly created monitors also inherit auto-enabled channels."),
  tags: z.array(z.string().trim().min(1).max(32)).max(20).describe("Dashboard filter labels; a supplied list replaces the existing tags, and an empty list clears them."),
  slowThresholdMs: z.number().int().min(100).max(60000).describe("Latency in milliseconds above which a successful check counts as slow."),
  slowAlertAfter: z.number().int().min(0).max(20).describe("Consecutive slow checks required for a slow-response alert; zero disables these alerts."),
  // another monitor of the same project; while it is down this one opens no incidents and sends no alerts
  dependsOnMonitorId: z.string().uuid().nullable().describe("Parent monitor UUID in the same project; suppresses new incidents and alerts while the parent is down. Null removes the dependency."),
  // several regions: how many must fail before the monitor goes down; 0 = a majority of the regions that answered
  minRegionsFailing: z.number().int().min(0).max(20).describe("Failed regions needed to mark a multi-region monitor down; zero uses a majority of regions that answered."),
};

/** Create: omitted fields take defaults. */
const body = z.object({
  ...fields,
  type: fields.type.default("http"),
  target: fields.target.default(""),
  method: fields.method.default("GET"),
  requestBody: fields.requestBody.default(null),
  mcpConfig: fields.mcpConfig.default(null),
  domainExpiryWarnDays: fields.domainExpiryWarnDays.default(30),
  expectedStatus: fields.expectedStatus.default(200),
  acceptedStatuses: fields.acceptedStatuses.default(null),
  intervalSec: fields.intervalSec.default(60),
  timeoutMs: fields.timeoutMs.default(10000),
  failureThreshold: fields.failureThreshold.default(3),
  recoveryThreshold: fields.recoveryThreshold.default(1),
  regions: fields.regions.default(["auto"]),
  keyword: fields.keyword.default(null),
  keywordMode: fields.keywordMode.default("contains"),
  expectedLocation: fields.expectedLocation.default(null),
  jsonAssertions: fields.jsonAssertions.default([]),
  changePaths: fields.changePaths.default([]),
  metrics: fields.metrics.default([]),
  apiFlow: fields.apiFlow.default(null),
  headers: fields.headers.default({}),
  wsMessage: fields.wsMessage.default(null),
  dnsRecordType: fields.dnsRecordType.default("A"),
  dnsExpectedValue: fields.dnsExpectedValue.default(null),
  dnsMatchMode: fields.dnsMatchMode.default("exact"),
  graceSec: fields.graceSec.default(0),
  channelIds: fields.channelIds.default([]),
  tags: fields.tags.default([]),
  slowThresholdMs: fields.slowThresholdMs.default(1500),
  slowAlertAfter: fields.slowAlertAfter.default(0),
  dependsOnMonitorId: fields.dependsOnMonitorId.default(null),
  minRegionsFailing: fields.minRegionsFailing.default(0),
});


/** Update: only named fields change (defaults here would silently reset the rest); type is immutable. */
const patchBody = z.object(fields).partial().omit({ type: true }).extend({
  mcpConfig: mcpConfigPatchSchema.nullable().optional().describe(`${fields.mcpConfig.description} Omit oauth to keep the stored credentials; with oauth.mode refresh_token, omit oauth.refreshToken to keep the stored (rotating) token.`),
  paused: z.boolean().optional().describe("True pauses checks and alerts; false resumes checking with pending status. Prefer pause_monitor or resume_monitor for this change alone.") });

/** Exposed for the MCP tool definitions so they cannot drift from the REST validation. */
export const monitorCreateSchema = body;
export const monitorPatchSchema = patchBody;

export const pingProblem = (v: { type: string; target: string }) => v.type === "ping" && !pingHost(v.target) ? PING_TARGET_PROBLEM : null;
export const flowProblem = (v: { type: string; apiFlow?: unknown }) => v.apiFlow && v.type !== "http" ? "API steps are available for HTTP monitors only" : null;
export const creationProblem = (v: z.infer<typeof body>) => metricConfigProblem(v) ?? (v.requestBody === MASK ? "A masked request body cannot be imported or created; supply the original body"
  : flowHasMask(v.apiFlow) ? "Masked step headers or bodies cannot be imported or created; supply the original values"
  : fieldConfigProblem(v) ?? pingProblem(v) ?? flowProblem(v) ?? rpcProblem(v) ?? mcpProblem(v) ?? requestBodyProblem(v) ?? (v.keyword ? keywordProblem(v.keyword, v.keywordMode) : null));

export type MonitorCreateInput = z.infer<typeof body>;
