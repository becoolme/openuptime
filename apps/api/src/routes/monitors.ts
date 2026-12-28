import { zValidator } from "@hono/zod-validator";
import type { Repo, McpConfig } from "@openuptime/repo";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppEnv } from "../env";
import { ALL_PROJECTS, cookieValue, isManager, listedProjects, requireManager, uuidParams } from "../middleware";
import { creditCost, type Plan } from "../entitlements";
import { targetProblem } from "../netguard";
import { MASK, maskHeaders, restoreHeaders, sameJson } from "../secrets";
import { checkOne, nextAfter } from "../scheduler";
import { isRegionConfigured, outboundRegion, regionConfiguredFor, runInRegion, usesOnlyPrivateRegions } from "../probes";
import { AUTO, PROBE_TYPES, REGION_ID } from "../regions";
import { PING_TARGET_PROBLEM, pingAvailable, pingHost } from "../ping";

import { HTTP_METHODS, MAX_REQUEST_BODY_BYTES, requestBodyProblem } from "../http-request";
import { KEYWORD_MODES, keywordProblem, MAX_KEYWORD_LENGTH } from "../keyword";
import { IMPORT_FORMATS, convertRecord, detectFormat, monitorsOf, type ImportFormat } from "../import-formats";

import { mcpConfigPatchSchema, mcpConfigSchema } from "../mcp-config";
import { changePathsSchema, fieldConfigProblem } from "../field-changes";
import { jsonAssertionsSchema } from "../json-assert";
import { MAX_STATUS_SPEC_LENGTH, parseStatusSpec } from "../status-spec";
import { apiFlowSchema, fillBlank, flowHasMask, flowHasSecrets, maskFlow, restoreFlow } from "../api-flow";
import { mcpCheck } from "../mcp-monitor";
import { prepareMcpOAuth, addOAuthTiming, mcpRefreshPreviewChanged } from "../mcp-oauth";

function rpcProblem(v: { type: string; target: string }): string | null {
  if (v.type !== "evm" && v.type !== "solana") return null;
  try {
    const url = new URL(v.target);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash) return null;
  } catch { /* invalid URL */ }
  return "Blockchain RPC requires an http(s) URL without embedded credentials or a fragment";
}

function mcpProblem(v: {type: string; target: string; mcpConfig?: McpConfig | null}): string | null {
  if (v.type !== "mcp") return v.mcpConfig ? "MCP configuration is only valid for MCP monitors" : null;
  try {
    const url = new URL(v.target);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) return "MCP requires an http(s) URL without embedded credentials or a fragment; use authentication headers";
  } catch { return "MCP requires an absolute http(s) URL"; }
  return null;
}

const fields = {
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
  jsonAssertions: jsonAssertionsSchema.describe("HTTP only: up to 10 checks on the JSON response body, all of which must hold. path is like $.data.status or $.items[0].id; op is equals, not_equals, contains, exists, not_exists, greater_than or less_than; value is compared as text, number, boolean or null to match the JSON value. Optional type (any, string, number or boolean) makes equals, not_equals and contains strict about the JSON type; optional status is a status list such as 2xx or 200,429 that limits the assertion to those response statuses, so one monitor can accept 200 and 429 and only assert on the 200 body. A supplied list replaces the existing one."),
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

const bulkBody = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200).transform((ids) => [...new Set(ids)]).describe("Monitor UUIDs in the active project, up to 200."),
  action: z.enum(["pause", "resume", "delete", "add_channels", "remove_channels"]).describe("pause and resume act like pause_monitor/resume_monitor; delete needs an owner or admin; add_channels and remove_channels change which alert channels each monitor uses."),
  channelIds: z.array(z.string().uuid()).max(50).default([]).describe("Alert-channel UUIDs for add_channels and remove_channels."),
});

const IMPORT_MAX = 500;
const sourceSchema = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9._:-]+$/);
export const monitorImportSchema = z.object({
  source: sourceSchema.optional().describe("Stable source namespace, such as uptime-kuma:production. Reuse it on retries; defaults to the format (json, uptimerobot or uptime-kuma). Per-row source takes precedence."),
  format: z.enum(IMPORT_FORMATS).optional().describe("Shape of the records: json (OpenUptime fields), uptimerobot (monitors from the UptimeRobot v2 getMonitors answer) or uptime-kuma (monitorList of an Uptime Kuma 1.x backup). Detected from the records when omitted. Source monitor ids are kept as sourceId; settings without an equivalent are reported per row."),
  destination: z.object({ organizationId: z.string(), projectId: z.string().uuid() }).optional().describe("Optional on preview. For import_monitors, pass the destination returned by the preview: the import is then refused if the active workspace or project changed. Without it the monitors go to the active project."),
  monitors: z.array(z.record(z.string(), z.unknown())).min(1).max(IMPORT_MAX).describe("Monitor records. Give each a stable sourceId (or id). Source IDs ignore surrounding whitespace. Missing ids use a hash of type, name and target. Repeated identities are skipped, never overwritten."),
});
const FIELD_KEYS = Object.keys(fields);

/** Accepts our own export plus the common spellings of other tools (UptimeRobot, Uptime Kuma, UptimeFlare style). */
function normaliseImport(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const r = { ...(raw as Record<string, unknown>) };
  r.name ??= r.friendly_name ?? r.friendlyName ?? r.id;
  r.target ??= r.url ?? r.hostname ?? r.host;
  if (r.target != null && r.port && typeof r.target === "string" && !r.target.includes(":") && r.type === "port") r.target = `${r.target}:${r.port}`;
  r.intervalSec ??= typeof r.interval === "number" ? Math.max(60, r.interval) : undefined;
  if (Array.isArray(r.regions) && r.regions.length === 0) delete r.regions;
  r.keyword ??= r.keyword_value ?? r.expectedKeyword ?? undefined;
  // Uptime Kuma keeps a list such as ["200-299", "401"]; the usual 2xx is our default and needs no list
  const kuma = Array.isArray(r.accepted_statuscodes) ? r.accepted_statuscodes.filter((v): v is string => typeof v === "string") : [];
  if (kuma.length && !(kuma.length === 1 && kuma[0] === "200-299")) r.acceptedStatuses ??= kuma.join(",");
  const t = typeof r.type === "string" ? r.type.toLowerCase() : undefined;
  if (t) r.type = ({ https: "http", keyword: "http", port: "tcp", "tcp-port": "tcp", mysql: "mysql", postgres: "postgres", postgresql: "postgres", "websocket-upgrade": "websocket", ws: "websocket" } as Record<string, string>)[t] ?? t;
  const o: Record<string, unknown> = {};
  for (const k of FIELD_KEYS) if (r[k] !== undefined && r[k] !== null) o[k] = r[k];
  if (r.keyword === null) o.keyword = null;
  // a new monitor never carries over ids, so a bad channel or dependency reference cannot slip in
  delete o.channelIds;
  delete o.dependsOnMonitorId;
  // an export taken by a non-manager carries placeholders instead of header values: they are not real values
  if (o.headers && typeof o.headers === "object" && !Array.isArray(o.headers)) {
    o.headers = Object.fromEntries(Object.entries(o.headers as Record<string, unknown>).filter(([, v]) => v !== MASK));
  }
  return o;
}

/** Update: only named fields change (defaults here would silently reset the rest); type is immutable. */
const patchBody = z.object(fields).partial().omit({ type: true }).extend({
  mcpConfig: mcpConfigPatchSchema.nullable().optional().describe(`${fields.mcpConfig.description} Omit oauth to keep the stored credentials; with oauth.mode refresh_token, omit oauth.refreshToken to keep the stored (rotating) token.`),
  paused: z.boolean().optional().describe("True pauses checks and alerts; false resumes checking with pending status. Prefer pause_monitor or resume_monitor for this change alone.") });

/** Exposed for the MCP tool definitions so they cannot drift from the REST validation. */
export const monitorCreateSchema = body;
export const monitorPatchSchema = patchBody;

const PING_UNAVAILABLE = "This server cannot send ping (ICMP), so a ping monitor cannot run here. Choose a probe region that can, or check a TCP port instead.";

const DNS_DEFAULTS = { dnsRecordType: "A", dnsExpectedValue: null, dnsMatchMode: "exact" } as const;

const pingProblem = (v: { type: string; target: string }) => v.type === "ping" && !pingHost(v.target) ? PING_TARGET_PROBLEM : null;
const flowProblem = (v: { type: string; apiFlow?: unknown }) => v.apiFlow && v.type !== "http" ? "API steps are available for HTTP monitors only" : null;
const creationProblem = (v: z.infer<typeof body>) => v.requestBody === MASK ? "A masked request body cannot be imported or created; supply the original body"
  : flowHasMask(v.apiFlow) ? "Masked step headers or bodies cannot be imported or created; supply the original values"
  : fieldConfigProblem(v) ?? pingProblem(v) ?? flowProblem(v) ?? rpcProblem(v) ?? mcpProblem(v) ?? requestBodyProblem(v) ?? (v.keyword ? keywordProblem(v.keyword, v.keywordMode) : null);

/** Every step URL is held to the same target rules as the monitor's own; placeholders cannot reach the host. */
async function flowTargetProblem(c: Context<AppEnv>, type: string, flow: { steps: { url: string }[] } | null | undefined, regions: string[], projectId = c.get("projectId")) {
  if (!flow || await usesOnlyPrivateRegions(c.get("repo"), type, regions, c.get("orgId"), projectId)) return null;
  for (const [i, s] of flow.steps.entries()) {
    const error = await targetProblem("http", fillBlank(s.url));
    if (error) return `Step ${i + 1}: ${error}`;
  }
  return null;
}

const newMonitor = (v: z.infer<typeof body>) => ({
  ...v,
  ...(v.type !== "dns" ? DNS_DEFAULTS : {}),
  heartbeatToken: v.type === "heartbeat" ? crypto.randomUUID().replace(/-/g, "") : null,
  // a new heartbeat monitor must not be "missed" before its first ping is even due
  ...(v.type === "heartbeat" ? { nextCheckAt: nextAfter({ ...v, type: "heartbeat" as const }) } : {}),
});

/**
 * The heartbeat monitor behind a server: each agent report counts as a ping, and three missed reports in a row mark it
 * down. It has no ping URL of its own, so only the agent can keep it up.
 */
export async function newServerMonitor(repo: Repo, orgId: string, projectId: string, name: string, intervalSec: number) {
  const v = body.parse({ name, type: "heartbeat", target: "", failureThreshold: 1, tags: ["server"] });
  const timing = serverMonitorTiming(intervalSec);
  const channelIds = await withAutoChannels(repo, orgId, projectId, []);
  return repo.createMonitor(orgId, projectId, { ...newMonitor({ ...v, ...timing, channelIds }), heartbeatToken: null });
}

/** Interval and grace of a server's monitor: missed after one interval plus two more. */
export const serverMonitorTiming = (intervalSec: number) => ({ intervalSec, graceSec: intervalSec * 2 });

/** A new monitor also alerts the project's auto-enable channels, on top of whatever it was given. */
async function withAutoChannels(repo: Repo, orgId: string, projectId: string, channelIds: string[]) {
  const auto = await repo.autoEnabledChannelIds(orgId, projectId);
  return auto.length ? [...new Set([...channelIds, ...auto])] : channelIds;
}

/**
 * What the workspace's plan refuses for an interval (HTTP 402), or null. Deployments without plans (self-hosted)
 * never refuse. The active-monitor cap is not checked here: it is enforced inside the repository transaction that
 * creates or resumes the monitor (`createMonitorWithinCap`, `updateMonitorWithinCap`, import), under a
 * per-workspace lock, so concurrent requests cannot both slip past it — the answers below are built from the
 * count that transaction saw.
 */
async function intervalProblem(c: Context<AppEnv>, intervalSec: number | undefined, plan: Plan | null) {
  if (!plan || intervalSec === undefined || intervalSec >= plan.minIntervalSec) return null;
  return c.json({ error: `The ${plan.name} plan checks at most every ${plan.minIntervalSec / 60} min`, code: "interval_not_allowed", minIntervalSec: plan.minIntervalSec, plan: plan.id, upgradeUrl: plan.upgradeUrl }, 402);
}

/** The 402 body for a monitor-cap refusal, with the count the refusing transaction saw. */
const monitorLimitBody = (plan: Plan, active: number) =>
  ({ error: `The ${plan.name} plan allows ${plan.maxActiveMonitors} active monitors`, code: "monitor_limit", limit: plan.maxActiveMonitors, active, plan: plan.id, upgradeUrl: plan.upgradeUrl });

/**
 * What is wrong with asking for these regions (HTTP 400 or 402), or null. Regions are explicit opt-in: `auto` alone is the
 * default and always fine. Anything else needs a probe configured on this deployment, a type a probe can run, and room in
 * the plan.
 */
async function regionProblem(c: Context<AppEnv>, type: string, regions: string[], method = "GET", apiFlow = false, projectId = c.get("projectId")) {
  const wanted = [...new Set(regions)];
  if (type === "ping" && wanted.every((r) => r === AUTO) && !(await pingAvailable())) return c.json({ error: PING_UNAVAILABLE, code: "ping_unavailable" }, 400);
  if (wanted.every((r) => r === AUTO)) return null;
  if (!(PROBE_TYPES as readonly string[]).includes(type)) {
    return c.json({ error: `Regions other than auto are available for ${PROBE_TYPES.join(" and ")} monitors only`, code: "regions_not_supported" }, 400);
  }
  const repo = c.get("repo");
  const unknown: string[] = [];
  const outbound: string[] = [];
  for (const r of wanted) {
    if (isRegionConfigured(r)) {
      if (r !== AUTO && await repo.enrolledProbeByRegion(c.get("orgId"), projectId, r, { includeRevoked: true })) {
        return c.json({ error: "Choose a region without a private probe name conflict", code: "region_reserved" }, 400);
      }
      continue;
    }
    if (await outboundRegion(repo, c.get("orgId"), projectId, r)) { outbound.push(r); continue; }
    unknown.push(r);
  }
  if (unknown.length) return c.json({ error: `Unknown region: ${unknown.join(", ")}`, code: "unknown_region", regions: unknown }, 400);
  if (outbound.length && outbound.length !== wanted.length) {
    return c.json({ error: "An outbound private probe region cannot be combined with other regions", code: "regions_mixed_private" }, 400);
  }
  if (outbound.length && type !== "http" && type !== "tcp") {
    return c.json({ error: "Outbound private probes support HTTP GET and TCP monitors only", code: "regions_not_supported" }, 400);
  }
  if (outbound.length && type === "http" && (method !== "GET" || apiFlow)) {
    return c.json({ error: "Outbound private probes support HTTP GET and TCP monitors only", code: "regions_not_supported" }, 400);
  }
  const plan = await c.get("entitlements").plan(c.get("orgId"));
  if (plan?.maxRegions != null && wanted.length > plan.maxRegions) {
    return c.json({ error: `The ${plan.name} plan checks from at most ${plan.maxRegions} region${plan.maxRegions === 1 ? "" : "s"} per monitor`, code: "regions_not_allowed", limit: plan.maxRegions, plan: plan.id, upgradeUrl: plan.upgradeUrl }, 402);
  }
  return null;
}

/** How far up a chain of dependencies is followed; a longer one is refused as well. */
const MAX_DEPENDENCY_DEPTH = 10;

/**
 * HTTP 400 when `parentId` cannot be the parent of monitor `selfId` (null when creating): it must be another monitor of the
 * same project, and following the chain upwards must neither lead back to the monitor nor go on for ever.
 */
async function dependencyProblem(c: Context<AppEnv>, projectId: string | null, selfId: string | null, parentId: string | null) {
  if (parentId === null) return null;
  const refuse = (error: string, code: string) => c.json({ error, code }, 400);
  if (parentId === selfId) return refuse("A monitor cannot depend on itself", "dependency_self");
  const repo = c.get("repo");
  const parent = (await repo.monitorsByIds([parentId]))[0];
  if (!parent || parent.organizationId !== c.get("orgId") || parent.projectId !== projectId) {
    return refuse("The monitor it depends on must be another monitor of the same project", "dependency_not_found");
  }
  let at = parent;
  for (let depth = 0; depth < MAX_DEPENDENCY_DEPTH; depth++) {
    if (at.dependsOnMonitorId === null) return null;
    if (at.dependsOnMonitorId === selfId) return refuse("That would make the monitors depend on each other", "dependency_cycle");
    const next = (await repo.monitorsByIds([at.dependsOnMonitorId]))[0];
    if (!next) return null;
    at = next;
  }
  return refuse("Dependencies are nested too deeply", "dependency_cycle");
}

/**
 * HTTP 400 when `channelIds` name a channel that does not exist in this workspace or belongs to another project
 * (workspace-wide channels are fine in every project), or null. Mirrors the escalation check in routes/projects.ts.
 */
async function channelIdsProblem(c: Context<AppEnv>, projectId: string | null, channelIds: string[]) {
  const ids = [...new Set(channelIds)];
  if (!ids.length) return null;
  const found = await c.get("repo").channelsByIds(c.get("orgId"), ids);
  const known = new Set(found.map((ch) => ch.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) return c.json({ error: `Unknown alert channel: ${unknown.join(", ")}`, code: "unknown_channel" }, 400);
  if (projectId && found.some((ch) => ch.projectId && ch.projectId !== projectId)) {
    return c.json({ error: "An alert channel belongs to another project", code: "channel_wrong_project" }, 400);
  }
  return null;
}

/** HTTP 400 for a target that points at a private address (unless the deployment allows those), or null. */
async function refuseTarget(c: Context<AppEnv>, type: string, target: string, regions: string[] = ["auto"], projectId = c.get("projectId")) {
  if (await usesOnlyPrivateRegions(c.get("repo"), type, regions, c.get("orgId"), projectId)) return null;
  const error = await targetProblem(type, target);
  return error ? c.json({ error, code: "target_not_allowed" }, 400) : null;
}

/**
 * A refresh token rotates on every check, so any copy handed out is stale soon after and must never be written back.
 * It is write-only; with `clientSecret` also removed the result is safe to place in an export file.
 */
function withoutOAuthSecrets(config: McpConfig | null | undefined, o: { clientSecret?: boolean } = {}): McpConfig | null | undefined {
  if (!config?.oauth) return config;
  const { refreshToken: _refresh, clientSecret, ...oauth } = config.oauth;
  return { ...config, oauth: { ...oauth, ...(o.clientSecret || clientSecret === undefined ? {} : { clientSecret }) } };
}
/** Request headers and bodies (often tokens), heartbeat ping tokens and OAuth secrets are shown to owners and admins only. */
const shown = async <T extends { headers?: Record<string, string> | null; requestBody?: string | null; type?: string; mcpConfig?: McpConfig | null; apiFlow?: import("@openuptime/repo").ApiFlow | null; heartbeatToken?: string | null }>(c: Context<AppEnv>, rows: T[]): Promise<T[]> => {
  const manager = await isManager(c);
  return rows.map(row => {
    // Response values are runtime state, not public monitor configuration.
    const { changeBaseline: _baseline, changeGeneration: _generation, ...m } = row as T & { changeBaseline?: unknown; changeGeneration?: number };
    if (manager) return (m.mcpConfig?.oauth ? { ...m, mcpConfig: withoutOAuthSecrets(m.mcpConfig) } : m) as T;
    return { ...m, ...(m.type === "mcp" ? { mcpConfig: null, mcpBaseline: null, mcpObservation: null, mcpConfigRedacted: true } : {}),
      ...(m.headers ? { headers: maskHeaders(m.headers) } : {}), ...(m.requestBody ? { requestBody: MASK } : {}),
      ...(m.apiFlow ? { apiFlow: maskFlow(m.apiFlow) } : {}), ...(m.heartbeatToken ? { heartbeatToken: null } : {}) } as T;
  });
};

/** Source fields that look like credentials: a record carrying one is refused rather than imported without its authentication. */
const CREDENTIAL_KEY = /auth|user|pass|secret|token|cred|bearer|oauth/i;

/** Preview and execution share normalization and validation; only execution writes monitor rows. */
async function importMonitors(c: Context<AppEnv>, preview: boolean) {
  // the project asked for by header or by the dashboard's cookie; a stale or unknown id would otherwise fall back silently to another project
  const explicitProject = c.req.header("x-project-id") ?? cookieValue(c.req.header("cookie"), "ou_project");
  if (explicitProject && explicitProject !== ALL_PROJECTS && explicitProject !== c.get("projectId")) return c.json({ error: "The selected import project is unavailable", code: "import_project_unavailable" }, 403);
  const raw: unknown = await c.req.json().catch(() => null);
  const envelope = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  if (!preview && envelope.destination !== undefined) {
    const expected = envelope.destination as { organizationId?: unknown; projectId?: unknown } | null;
    if (expected?.organizationId !== c.get("orgId") || expected?.projectId !== c.get("projectId")) return c.json({ error: "The import destination changed; preview again", code: "import_destination_changed" }, 409);
  }
  const list = monitorsOf(raw);
  if (!Array.isArray(list) || list.length < 1 || list.length > IMPORT_MAX) return c.json({ error: `Import between 1 and ${IMPORT_MAX} monitors` }, 400);
  const askedFormat = z.enum(IMPORT_FORMATS).optional().safeParse(envelope.format);
  if (!askedFormat.success) return c.json({ error: `format must be one of ${IMPORT_FORMATS.join(", ")}` }, 400);
  const format: ImportFormat = askedFormat.data ?? detectFormat(envelope, list);
  const defaultSource = sourceSchema.safeParse(envelope.source ?? format);
  if (!defaultSource.success) return c.json({ error: "Invalid source namespace" }, 400);
  type Row = { index: number; name: string | null; source?: string; sourceId?: string; status: string; monitorId?: string | null; error?: string; warnings: string[]; type?: string; intervalSec?: number; regions?: string[] };
  const report: Row[] = [];
  const candidates: { row: Row; value: z.infer<typeof body>; source: string; sourceId: string }[] = [];
  const plan = await c.get("entitlements").plan(c.get("orgId"));
  const enrollments = await c.get("repo").listEnrolledProbes(c.get("orgId"), c.get("projectId"));
  const reserved = new Set(enrollments.map((p) => p.region));
  const enrolledRegions = new Map(enrollments
    .filter((p) => !p.revokedAt && !isRegionConfigured(p.region)).map((p) => [p.region, p] as const));
  const aliases = new Set(["outboundOnly", "source", "sourceId", "id", "friendly_name", "friendlyName", "url", "hostname", "host", "port", "interval", "keyword_value", "expectedKeyword", "accepted_statuscodes"]);
  const lookups = new Map<string, Promise<string | null>>();
  for (const [index, original] of list.entries()) {
    // another tool's record becomes ours first; what did not carry over is reported on the row
    const converted = format === "json" ? { name: null, warnings: [] as string[], error: undefined } : convertRecord(format, original);
    const item: unknown = format === "json" ? original : converted.record;
    const r = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
    const row: Row = { index, name: converted.name ?? (typeof r.name === "string" ? r.name : null), status: "skipped", warnings: [...converted.warnings] };
    report.push(row);
    if (converted.error) {
      // still name the source record, so a refused row can be found in the original file
      const id = original && typeof original === "object" ? (original as Record<string, unknown>).id : undefined;
      if (typeof id === "string" || typeof id === "number") Object.assign(row, { source: defaultSource.data, sourceId: String(id).trim() });
      row.error = converted.error; continue;
    }
    // Like masked headers: never import OAuth credentials, and never turn an OAuth monitor into an unauthenticated one.
    const importedOAuth = r.mcpConfig && typeof r.mcpConfig === "object" ? (r.mcpConfig as Record<string, unknown>).oauth : null;
    if (importedOAuth !== undefined && importedOAuth !== null) { row.error = "MCP OAuth credentials are not imported; remove mcpConfig.oauth, import, then enter the OAuth settings on the monitor"; continue; }
    const parsed = body.safeParse(normaliseImport(item));
    if (!parsed.success) { row.error = parsed.error.issues.map((i) => `${i.path.join(".") || "item"}: ${i.message}`).join("; "); continue; }
    const v = parsed.data;
    row.name = v.name;
    if (v.type === "mcp" && v.mcpConfig?.toolCall?.enabled) { row.error = "Import MCP monitors with tool calls disabled; enable them explicitly after import"; continue; }
    const invalid = creationProblem(v);
    if (v.type === "mcp" && !(await isManager(c))) return c.json({ error: "Only workspace owners and admins can configure MCP monitors" }, 403);
    if (invalid) { row.error = invalid; continue; }
    const source = sourceSchema.safeParse(r.source ?? defaultSource.data);
    if (!source.success) { row.error = "Invalid source namespace"; continue; }
    const unknown = Object.keys(r).filter((k) => !FIELD_KEYS.includes(k) && !aliases.has(k));
    if (unknown.length) row.warnings.push(`Unsupported fields: ${unknown.sort().join(", ")}`);
    // Never turn a secret placeholder or unsupported authentication into an unauthenticated monitor.
    if (r.headers && typeof r.headers === "object" && Object.values(r.headers).some((v) => v === MASK)) { row.error = "Masked headers cannot be restored; supply original credentials"; continue; }
    if (Object.keys(r).some((k) => !FIELD_KEYS.includes(k) && !aliases.has(k) && (k === "body" || CREDENTIAL_KEY.test(k)) && r[k] != null && r[k] !== "")) { row.error = "Unsupported authentication or request body; map it explicitly before importing"; continue; }
    // source channel references are not carried over (see the warning below), so an id from another workspace is simply
    // dropped; an id naming this workspace's channel of another project is refused outright
    if (Array.isArray(r.channelIds) && r.channelIds.length && r.channelIds.every((id): id is string => typeof id === "string")) {
      const found = await c.get("repo").channelsByIds(c.get("orgId"), [...new Set(r.channelIds)]);
      if (found.some((ch) => ch.projectId && ch.projectId !== c.get("projectId"))) { row.error = "channelIds: an alert channel belongs to another project"; continue; }
    }
    if (Array.isArray(r.channelIds) && r.channelIds.length) row.warnings.push("Source channel references are not imported; destination auto-enabled channels apply");
    if (r.dependsOnMonitorId) row.warnings.push("Source monitor dependencies are not imported");
    if (v.type !== "heartbeat" && !v.target.trim()) { row.error = "target: required"; continue; }
    const room = plan?.maxRegions ?? Infinity;
    const requested = [...new Set(v.regions)];
    const outbound = r.outboundOnly === true || requested.some((id) => reserved.has(id));
    if (outbound) {
      // Never silently turn private work into a coordinator check when importing into a different project.
      if (!requested.length || requested.some((id) => !enrolledRegions.has(id)) || room < requested.length) {
        row.error = "Select active outbound probes in this project for all private regions"; continue;
      }
      if (v.type !== "tcp" && !(v.type === "http" && v.method === "GET" && !v.apiFlow?.steps?.length)) {
        row.error = "Outbound private probes support HTTP GET and TCP monitors only"; continue;
      }
    }
    const usable = outbound ? requested : (PROBE_TYPES as readonly string[]).includes(v.type)
      ? requested.filter(isRegionConfigured).slice(0, room)
      : [];
    const regions = usable.length ? usable : [AUTO];
    if (JSON.stringify(v.regions) !== JSON.stringify(regions)) row.warnings.push("Regions adjusted to this deployment and plan");
    v.regions = regions;
    // a file often repeats a host; resolve each distinct target once (a read-only grant may run previews)
    const lookupKey = `${v.type}\0${v.target}\0${v.regions.join(",")}`;
    if (!lookups.has(lookupKey)) lookups.set(lookupKey, (await usesOnlyPrivateRegions(c.get("repo"), v.type, v.regions, c.get("orgId"), c.get("projectId"))) ? Promise.resolve(null) : targetProblem(v.type, v.target));
    const problem = await lookups.get(lookupKey)!;
    if (problem) { row.error = `target: ${problem}`; continue; }
    const badStep = await flowTargetProblem(c, v.type, v.apiFlow, v.regions);
    if (badStep) { row.error = `apiFlow: ${badStep}`; continue; }
    let sourceId: string;
    const identity = r.sourceId ?? r.id;
    if (identity !== undefined) {
      if ((typeof identity !== "string" && typeof identity !== "number") || !String(identity).trim() || String(identity).trim().length > 200 || /[\u0000-\u001f]/.test(String(identity))) { row.error = "sourceId must be a nonempty string of at most 200 characters"; continue; }
      sourceId = String(identity).trim();
    } else {
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([v.type, v.name, v.target])));
      sourceId = "sha256:" + [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
      row.warnings.push("No sourceId supplied; identity is derived from type, name and target. Changing them creates a new monitor");
    }
    if (v.type === "ping" && regions.every((r) => r === AUTO) && !(await pingAvailable())) { Object.assign(row, { source: source.data, sourceId, error: PING_UNAVAILABLE }); continue; }
    if (v.type === "domain") {
      const bounded = Math.min(86400, Math.max(v.intervalSec, 3600));
      if (bounded !== v.intervalSec) { v.intervalSec = bounded; row.warnings.push("Interval adjusted to the 1 hour to 1 day range for domain checks"); }
    }
    if (v.type !== "heartbeat" && v.intervalSec < (plan?.minIntervalSec ?? 0)) { v.intervalSec = plan!.minIntervalSec; row.warnings.push("Interval raised to the plan minimum"); }
    Object.assign(row, { source: source.data, sourceId, type: v.type, intervalSec: v.intervalSec, regions: v.regions });
    candidates.push({ row, value: v, source: source.data, sourceId });
  }
  const repo = c.get("repo");
  const auto = candidates.length ? await repo.autoEnabledChannelIds(c.get("orgId"), c.get("projectId")) : [];
  const batch = await repo.importMonitors(c.get("orgId"), c.get("projectId"), candidates.map(({ value, source, sourceId }) => ({ source, sourceId, input: newMonitor({ ...value, channelIds: auto }) })), { preview, maxActive: plan?.maxActiveMonitors ?? null });
  batch.rows.forEach((r, i) => {
    const { existing, ...rest } = r;
    Object.assign(candidates[i].row, rest);
    if (r.status !== "duplicate" || !existing) return;
    const row = candidates[i].row as Row & { existing?: unknown };
    row.existing = existing;
    const v = candidates[i].value;
    if (existing.name !== v.name || existing.target !== v.target) row.warnings.push(`Skipped: this source ID already belongs to "${existing.name}" (${existing.target || "no target"}), which differs from this record; use a different source or sourceId if both are wanted`);
  });
  const created = report.filter((r) => r.status === "created").length;
  const duplicates = report.filter((r) => r.status === "duplicate").length;
  const ready = report.filter((r) => r.status === "ready").length;
  const skipped = report.filter((r) => r.status === "skipped").map(({ index, name, error }) => ({ index, name, error }));
  const project = (await repo.listProjects(c.get("orgId"), c.get("projectScope"))).find((p) => p.id === c.get("projectId"));
  const result = { format, destination: { organizationId: c.get("orgId"), projectId: c.get("projectId"), projectName: project?.name ?? null }, preview, created, duplicates, ready, skipped, report, canImport: !batch.limit && candidates.length > 0, autoChannelCount: auto.length, capacity: batch.limit };
  // same fields as the single-create 402 (error text, numeric limit, active, plan); the batch detail is under `capacity`
  if (batch.limit && !preview) return c.json({ ...result, error: `The ${plan?.name} plan allows ${batch.limit.max} active monitors`, code: "monitor_limit", limit: batch.limit.max, active: batch.limit.active, plan: plan?.id, upgradeUrl: plan?.upgradeUrl }, 402);
  return c.json(result, preview || (!created && duplicates) ? 200 : created ? 201 : 400);
}

export const monitors = new Hono<AppEnv>()
  .get("/", async (c) => c.json(await shown(c, await c.get("repo").listMonitors(c.get("orgId"), await listedProjects(c)))))
  .post("/", zValidator("json", body), async (c) => {
    const repo = c.get("repo");
    const v = c.req.valid("json");
    const invalid = creationProblem(v);
    if (invalid) return c.json({ error: invalid }, 400);
    if (v.type === "mcp" && !(await isManager(c))) return c.json({ error: "Only workspace owners and admins can configure MCP monitors" }, 403);
    if (v.type === "domain") v.intervalSec = Math.min(86400, Math.max(v.intervalSec, 3600));
    const blocked = await refuseTarget(c, v.type, v.target, v.regions);
    if (blocked) return blocked;
    const badStep = await flowTargetProblem(c, v.type, v.apiFlow, v.regions);
    if (badStep) return c.json({ error: badStep, code: "target_not_allowed" }, 400);
    const badRegion = await regionProblem(c, v.type, v.regions, v.method, !!v.apiFlow?.steps.length);
    if (badRegion) return badRegion;
    const badParent = await dependencyProblem(c, c.get("projectId"), null, v.dependsOnMonitorId);
    if (badParent) return badParent;
    const badChannels = await channelIdsProblem(c, c.get("projectId"), v.channelIds);
    if (badChannels) return badChannels;
    const plan = await c.get("entitlements").plan(c.get("orgId"));
    const refused = await intervalProblem(c, v.type === "heartbeat" ? undefined : v.intervalSec, plan);
    if (refused) return refused;
    const channelIds = await withAutoChannels(repo, c.get("orgId"), c.get("projectId"), v.channelIds);
    const created = await repo.createMonitorWithinCap(c.get("orgId"), c.get("projectId"), newMonitor({ ...v, channelIds }), plan?.maxActiveMonitors ?? null);
    if ("limit" in created) return c.json(monitorLimitBody(plan!, created.limit.active), 402);
    return c.json((await shown(c, [created]))[0], 201);
  })
  .post("/mcp/preview", requireManager, bodyLimit({ maxSize: 128 * 1024 }), zValidator("json", z.object({
    monitorId: z.string().uuid().optional(), target: fields.target, headers: fields.headers.default({}),
    timeoutMs: fields.timeoutMs.default(10000), mcpConfig: mcpConfigPatchSchema.nullable().default(null), region: z.string().regex(REGION_ID).optional(),
  })), async (c) => {
    const v = c.req.valid("json"), repo = c.get("repo");
    const invalid = mcpProblem({ type: "mcp", ...v });
    if (invalid) return c.json({ error: invalid }, 400);
    const blocked = await refuseTarget(c, "mcp", v.target, [v.region ?? AUTO]);
    if (blocked) return blocked;
    if (v.region && !isRegionConfigured(v.region)) return c.json({ error: "Unknown probe region" }, 400);
    const stored = v.monitorId ? await repo.getMonitor(c.get("orgId"), v.monitorId, c.get("projectScope")) : null;
    if (v.monitorId && (!stored || stored.type !== "mcp")) return c.json({ error: "Not found" }, 404);
    if (v.mcpConfig?.oauth?.mode === "refresh_token") {
      // The issuer may rotate the token on use; without a saved monitor the new token could not be stored and the pasted one would be burned.
      if (!stored) return c.json({ error: "Save the monitor before testing a refresh token: the authorization server may rotate it, and only a saved monitor can keep the new token", code: "mcp_refresh_requires_saved_monitor" }, 400);
      const saved = stored.mcpConfig?.oauth;
      if (!v.mcpConfig.oauth.refreshToken && saved?.mode === "refresh_token" && saved.refreshToken) v.mcpConfig.oauth.refreshToken = saved.refreshToken;
      if (!v.mcpConfig.oauth.refreshToken) return c.json({ error: "Refresh-token mode requires a refresh token" }, 400);
    }
    if (stored && mcpRefreshPreviewChanged(v, stored)) return c.json({ error: "Save endpoint and OAuth changes before previewing an existing monitor" }, 409);
    if ((await c.get("entitlements").spendCredits(c.get("orgId"), 1)) < 1) return c.json({ error: "No credits left this period", code: "credits_exhausted" }, 402);
    const input = { type: "mcp" as const, target: v.target, headers: v.headers, timeoutMs: v.timeoutMs, method: "GET", expectedStatus: 200,
      mcpConfig: { requiredTools: [], ...v.mcpConfig, schemaCheck: false, toolCall: null } };
    // Refresh token rotation is persisted only against the authorized existing monitor and never returned.
    const prepared = await prepareMcpOAuth(input, repo, stored ?? undefined);
    c.header("cache-control", "no-store");
    if ("outcome" in prepared) return c.json({ ...prepared.outcome, mcp: prepared.outcome.mcp ?? { stage: "oauth", timings: {}, tools: [], changes: [], toolsComplete: false } });
    let outcome;
    if (v.region && v.region !== AUTO) {
      const run = await runInRegion(v.region, prepared.input, repo);
      if ("unreachable" in run) return c.json({ ok: false, inconclusive: true, error: run.unreachable, mcp: { stage: "server/discover", timings: { oauth: prepared.elapsedMs }, tools: [], changes: [], toolsComplete: false } });
      outcome = run.outcome;
    } else outcome = await mcpCheck(prepared.input);
    return c.json(addOAuthTiming(outcome, prepared.elapsedMs));
  })
  // JSON backup of this project's monitors; feed it back to POST /import (here or in another workspace)
  .get("/export", async (c) => {
    const rows = await c.get("repo").exportMonitors(c.get("orgId"), c.get("projectId"));
    // OAuth secrets stay with this monitor: a copied refresh token would be shared, and burned, by two monitors.
    const monitors = (await shown(c, rows)).map((m) => (m.mcpConfig?.oauth ? { ...m, mcpConfig: withoutOAuthSecrets(m.mcpConfig, { clientSecret: true }) } : m)).map((m) => Object.fromEntries(FIELD_KEYS.filter((k) => k !== "channelIds" && k !== "dependsOnMonitorId").map((k) => [k, (m as unknown as Record<string, unknown>)[k]]).concat([["source", m.importSource ?? "openuptime"], ["sourceId", m.importSourceId ?? m.id]])));
    // Carry the private routing constraint across workspaces, without copying a probe or its credentials.
    const reserved = new Set((await c.get("repo").listEnrolledProbes(c.get("orgId"), c.get("projectId"))).map((p) => p.region));
    rows.forEach((row, i) => {
      if (row.regions.some((region) => reserved.has(region))) monitors[i].outboundOnly = true;
    });
    c.header("content-disposition", 'attachment; filename="openuptime-monitors.json"');
    return c.json({ version: 1, exportedAt: new Date().toISOString(), monitors });
  })
  // One action over many monitors. Each monitor gets the checks a single change would; those refused are listed, not hidden.
  .post("/bulk", zValidator("json", bulkBody), async (c) => {
    const repo = c.get("repo"), orgId = c.get("orgId");
    const { ids, action, channelIds } = c.req.valid("json");
    const channelAction = action === "add_channels" || action === "remove_channels";
    if (channelAction && !channelIds.length) return c.json({ error: "channelIds: choose at least one channel" }, 400);
    const manager = await isManager(c);
    if (action === "delete" && !manager) return c.json({ error: "Only workspace owners and admins can delete monitors" }, 403);
    if (action === "add_channels") {
      const badChannels = await channelIdsProblem(c, c.get("projectId"), channelIds);
      if (badChannels) return badChannels;
    }
    const owned = new Set(await repo.ownedMonitorIds(orgId, ids, c.get("projectScope")));
    const rows = new Map((await repo.monitorsByIds([...owned])).map((m) => [m.id, m]));
    const done: string[] = [];
    const failed: { id: string; error: string }[] = [];
    const targets = ids.filter((id) => rows.has(id) || (failed.push({ id, error: "Not found" }), false)).map((id) => rows.get(id)!);
    const plan = action === "resume" ? await c.get("entitlements").plan(orgId) : null;
    if (action === "resume" && plan?.maxActiveMonitors !== null && plan) {
      const paused = targets.filter((m) => m.paused).map((m) => m.id);
      // a server's monitor counts against the server cap, not the monitor one
      const resuming = paused.length - (await repo.serverMonitorIds(orgId, paused)).length;
      // early answer for the common case; each resume below re-checks the cap in its own transaction
      const active = await repo.activeMonitorCount(orgId);
      if (resuming && active + resuming > plan.maxActiveMonitors) return c.json(monitorLimitBody(plan, active), 402);
    }
    for (const m of targets) {
      if (action === "delete") { await repo.deleteMonitor(orgId, m.id, c.get("projectScope")); done.push(m.id); continue; }
      let patch: Parameters<Repo["updateMonitor"]>[3] | null = null;
      if (action === "pause") patch = m.paused ? null : { paused: true, status: "paused", nextCheckAt: new Date() };
      else if (action === "resume") {
        if (m.type === "mcp" && m.mcpConfig?.toolCall?.enabled && !manager) { failed.push({ id: m.id, error: "Only workspace owners and admins can resume enabled MCP tool calls" }); continue; }
        // a resumed heartbeat gets a full interval for its next ping instead of counting as missed at once
        patch = m.paused ? { paused: false, status: "pending", nextCheckAt: m.type === "heartbeat" ? nextAfter(m) : new Date() } : null;
      } else {
        const next = action === "add_channels" ? [...new Set([...m.channelIds, ...channelIds])] : m.channelIds.filter((id) => !channelIds.includes(id));
        if (next.length > 50) { failed.push({ id: m.id, error: "A monitor alerts at most 50 channels" }); continue; }
        patch = sameJson(next, m.channelIds) ? null : { channelIds: next };
      }
      if (patch) {
        const updated = action === "resume" && patch.paused === false
          ? await repo.updateMonitorWithinCap(orgId, m.id, c.get("projectScope"), patch, plan?.maxActiveMonitors ?? null)
          : await repo.updateMonitor(orgId, m.id, c.get("projectScope"), patch);
        if (updated && "limit" in updated) { failed.push({ id: m.id, error: `The ${plan!.name} plan allows ${plan!.maxActiveMonitors} active monitors` }); continue; }
        if (!updated) { failed.push({ id: m.id, error: "Not found" }); continue; }
      }
      done.push(m.id);
    }
    return c.json({ action, done, failed });
  })
  .post("/import/preview", bodyLimit({ maxSize: 4 * 1024 * 1024 }), (c) => importMonitors(c, true))
  .post("/import", bodyLimit({ maxSize: 4 * 1024 * 1024 }), (c) => importMonitors(c, false))
  .get("/:id/time-coverage", uuidParams, async (c) => {
    const days = c.req.query("days") ?? "7";
    if (days !== "7" && days !== "30") return c.json({ error: "days must be 7 or 30" }, 400);
    const report = await c.get("repo").timeCoverage(c.get("orgId"), c.req.param("id"), c.get("projectScope"), days === "7" ? 7 : 30);
    if (!report) return c.json({ error: "Not found" }, 404);
    c.header("cache-control", "no-store");
    return c.json(report);
  })
  .get("/:id", uuidParams, async (c) => {
    const repo = c.get("repo");
    const m = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!m) return c.json({ error: "Not found" }, 404);
    const detail = await repo.monitorDetail(c.get("orgId"), m.id, c.get("projectScope"));
    if (!detail) return c.json({ error: "Not found" }, 404);
    const result = { ...(await shown(c, [m]))[0], ...detail };
    if (m.type === "mcp" && !(await isManager(c))) result.results = detail.results.map(r => Object.fromEntries(Object.entries(r).filter(([key]) => key !== "mcp")) as typeof r);
    return c.json(result);
  })
  .patch("/:id", uuidParams, zValidator("json", patchBody), async (c) => {
    const repo = c.get("repo");
    const v = c.req.valid("json");
    if (Object.keys(v).length === 0) return c.json({ error: "No changes" }, 400);
    const stored = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!stored) return c.json({ error: "Not found" }, 404);
    if (stored.type === "mcp" && stored.mcpConfig?.toolCall?.enabled &&
      ((v.paused === false && stored.paused) || (v.intervalSec !== undefined && v.intervalSec !== stored.intervalSec) || (v.timeoutMs !== undefined && v.timeoutMs !== stored.timeoutMs) || (v.regions !== undefined && !sameJson(v.regions, stored.regions))) && !(await isManager(c))) {
      return c.json({ error: "Only workspace owners and admins can resume or change the schedule of enabled MCP tool calls" }, 403);
    }

    if (v.target !== undefined) {
      const invalid = rpcProblem({ ...stored, ...v });
      if (invalid) return c.json({ error: invalid }, 400);
    }
    if (v.mcpConfig !== undefined || (stored.type === "mcp" && (v.target !== undefined || v.headers !== undefined))) {
      if (!(await isManager(c))) return c.json({ error: "Only workspace owners and admins can configure MCP monitors" }, 403);
      const invalid = mcpProblem({ ...stored, ...v });
      if (invalid) return c.json({ error: invalid }, 400);
      // An omitted refresh token keeps the stored one (filled in under the row lock); there must be one to keep.
      const saved = stored.mcpConfig?.oauth;
      if (v.mcpConfig?.oauth?.mode === "refresh_token" && !v.mcpConfig.oauth.refreshToken && !(saved?.mode === "refresh_token" && saved.refreshToken)) return c.json({ error: "Refresh-token mode requires a refresh token" }, 400);
    }

    if (v.keyword !== undefined || v.keywordMode !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const keyword = v.keyword === undefined ? current.keyword : v.keyword;
      const invalid = keyword ? keywordProblem(keyword, v.keywordMode ?? current.keywordMode) : null;
      if (invalid) return c.json({ error: invalid }, 400);
    }
    if (v.dnsRecordType !== undefined || v.dnsExpectedValue !== undefined || v.dnsMatchMode !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      if (current.type !== "dns") Object.assign(v, DNS_DEFAULTS);
    }
    if (v.changePaths !== undefined || v.method !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const invalid = fieldConfigProblem({ ...current, ...v });
      if (invalid) return c.json({ error: invalid }, 400);
    }
    // Retaining stored headers or a body also retains their access rights: only managers may change the request around them.
    if (v.headers !== undefined || v.target !== undefined || v.method !== undefined || v.wsMessage !== undefined || v.requestBody !== undefined || v.apiFlow !== undefined || v.changePaths !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      if (v.headers) v.headers = restoreHeaders(v.headers, current.headers);
      if (v.requestBody === MASK) v.requestBody = current.requestBody ?? null;
      if (v.apiFlow !== undefined) v.apiFlow = restoreFlow(v.apiFlow, current.apiFlow);
      const invalid = flowProblem({ type: current.type, apiFlow: v.apiFlow }) ?? requestBodyProblem({ ...current, ...v });
      if (invalid) return c.json({ error: invalid }, 400);
      const nextHeaders = v.headers ?? current.headers;
      const nextFlow = v.apiFlow === undefined ? current.apiFlow ?? null : v.apiFlow;
      // what the first request reads can be handed to the steps: changing them while credentials stay is the same risk
      const retainsStored = Object.entries(current.headers).some(([key, value]) => nextHeaders[key] === value)
        || Boolean(current.requestBody && (v.requestBody === undefined || v.requestBody === current.requestBody))
        || flowHasSecrets(current.apiFlow);
      const changesRequest = (v.target !== undefined && v.target !== current.target)
        || (v.method !== undefined && v.method !== current.method)
        || (v.wsMessage !== undefined && v.wsMessage !== current.wsMessage)
        || (v.requestBody !== undefined && v.requestBody !== (current.requestBody ?? null))
        // watched paths send parts of the authenticated response to the alert channels
        || (v.changePaths !== undefined && !sameJson(v.changePaths, current.changePaths ?? []))
        || !sameJson(nextHeaders, current.headers)
        || !sameJson(nextFlow, current.apiFlow ?? null);
      if (retainsStored && changesRequest && !(await isManager(c))) {
        return c.json({ error: "Only workspace owners and admins can change request settings while keeping stored headers or request body", code: "protected_request_headers" }, 403);
      }
      if (v.apiFlow !== undefined && !sameJson(nextFlow, current.apiFlow ?? null)) {
        const badStep = await flowTargetProblem(c, current.type, nextFlow, v.regions ?? current.regions, current.projectId);
        if (badStep) return c.json({ error: badStep, code: "target_not_allowed" }, 400);
      }
    }
    if (v.target !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const malformed = pingProblem({ type: current.type, target: v.target });
      if (malformed) return c.json({ error: malformed }, 400);
      const blocked = await refuseTarget(c, current.type, v.target, v.regions ?? current.regions, current.projectId);
      if (blocked) return blocked;
    }
    if (v.regions !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const nextFlow = v.apiFlow === undefined ? current.apiFlow : v.apiFlow;
      const badRegion = await regionProblem(c, current.type, v.regions, v.method ?? current.method, !!nextFlow?.steps.length, current.projectId);
      if (badRegion) return badRegion;
      const blocked = await refuseTarget(c, current.type, v.target ?? current.target, v.regions, current.projectId);
      if (blocked) return blocked;
    } else if ((v.method !== undefined || v.apiFlow !== undefined) && stored.type === "http") {
      const nextFlow = v.apiFlow === undefined ? stored.apiFlow : v.apiFlow;
      const badRegion = await regionProblem(c, stored.type, stored.regions, v.method ?? stored.method, !!nextFlow?.steps.length, stored.projectId);
      if (badRegion) return badRegion;
    }
    if (v.dependsOnMonitorId !== undefined) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      const badParent = await dependencyProblem(c, current.projectId, current.id, v.dependsOnMonitorId);
      if (badParent) return badParent;
    }
    if (v.channelIds !== undefined) {
      const badChannels = await channelIdsProblem(c, stored.projectId ?? c.get("projectId"), v.channelIds);
      if (badChannels) return badChannels;
    }
    // set when this patch resumes a counted monitor: the cap is then re-checked inside the update transaction
    let resumeCap: { plan: Plan | null; maxActive: number | null } | undefined;
    if (v.intervalSec !== undefined || v.paused === false) {
      const current = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (current) {
        if (current.type === "domain" && v.intervalSec !== undefined) v.intervalSec = Math.min(86400, Math.max(v.intervalSec, 3600));
        // only a faster interval is checked against the plan's floor; leaving an older, faster one in place is fine
        const faster = v.intervalSec !== undefined && v.intervalSec < current.intervalSec && current.type !== "heartbeat";
        const resuming = v.paused === false && current.status === "paused" && !(await repo.serverMonitorIds(c.get("orgId"), [current.id])).length;
        const plan = await c.get("entitlements").plan(c.get("orgId"));
        const refused = await intervalProblem(c, faster ? v.intervalSec : undefined, plan);
        if (refused) return refused;
        if (resuming) resumeCap = { plan, maxActive: plan?.maxActiveMonitors ?? null };
      }
    }
    const patch = {
      ...v,
      ...(v.paused !== undefined ? { status: v.paused ? "paused" as const : "pending" as const, nextCheckAt: new Date() } : {}),
    };
    const updated = resumeCap
      ? await repo.updateMonitorWithinCap(c.get("orgId"), c.req.param("id"), c.get("projectScope"), patch, resumeCap.maxActive)
      : await repo.updateMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"), patch);
    if (updated && "limit" in updated) return c.json(monitorLimitBody(resumeCap!.plan!, updated.limit.active), 402);
    const row = updated;
    if (!row) return c.json({ error: "Not found" }, 404);
    // a heartbeat's deadline depends on interval + grace, so re-derive it when either changes
    // (and a resumed one gets a full interval for its next ping, instead of counting as missed at the next tick)
    if (row.type === "heartbeat" && (((v.intervalSec !== undefined || v.graceSec !== undefined) && v.paused === undefined) || v.paused === false)) {
      const again = await repo.updateMonitor(c.get("orgId"), row.id, c.get("projectScope"), { nextCheckAt: nextAfter(row) });
      return c.json(again ? (await shown(c, [again]))[0] : again);
    }
    return c.json((await shown(c, [row]))[0]);
  })
  .get("/:id/mcp-history", uuidParams, requireManager, async (c) => {
    const days = c.req.query("days") ?? "7";
    if (days !== "7" && days !== "30") return c.json({ error: "days must be 7 or 30" }, 400);
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 120)));
    if (!Number.isInteger(limit)) return c.json({ error: "limit must be an integer" }, 400);
    const history = await c.get("repo").mcpHistory(c.get("orgId"), c.req.param("id"), c.get("projectScope"), { days: days === "7" ? 7 : 30, limit });
    if (!history) return c.json({ error: "MCP monitor not found" }, 404);
    c.header("cache-control", "no-store");
    return c.json(history);
  })
  .post("/:id/mcp-baseline/accept", uuidParams, requireManager, zValidator("json", z.object({ observationId: z.string().uuid(), schemaHash: z.string().regex(/^[a-f0-9]{64}$/) })), async (c) => {
    const result = await c.get("repo").acceptMcpBaseline(c.get("orgId"), c.req.param("id"), c.get("projectScope"), c.req.valid("json"));
    if (result.status === "not_found") return c.json({ error: "MCP monitor not found" }, 404);
    if (result.status !== "accepted") return c.json({ error: "Discovery changed or is incomplete; review the latest schema before accepting", code: result.status }, 409);
    return c.json({ ok: true });
  })
  .post("/:id/mcp-baseline/reset", uuidParams, requireManager, async (c) => c.json({ error: "Review the discovered schema and POST its observationId and schemaHash to /mcp-baseline/accept" }, 409))
  .delete("/:id", uuidParams, requireManager, async (c) => {
    await c.get("repo").deleteMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    return c.body(null, 204);
  })
  // Runs the monitor's check now. With `region` it is one request from that region instead: the answer is returned and
  // nothing is recorded, so a spot check from elsewhere cannot flip the monitor's state.
  .post("/:id/check", uuidParams, async (c) => {
    const repo = c.get("repo");
    const asked = z.object({ region: z.string().regex(REGION_ID).optional() }).safeParse(await c.req.json().catch(() => ({})));
    if (!asked.success) return c.json({ error: "region must be a region id", code: "unknown_region" }, 400);
    const region = asked.data.region;
    const m = await repo.getMonitor(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!m) return c.json({ error: "Not found" }, 404);
    if (m.type === "mcp" && !(await isManager(c))) return c.json({ error: "Only workspace owners and admins can run MCP checks" }, 403);
    if (m.type === "heartbeat") return c.json({ error: "Heartbeat monitors have no check to run", code: "regions_not_supported" }, 400);
    if (region !== undefined) {
      if (!(PROBE_TYPES as readonly string[]).includes(m.type) && region !== AUTO) {
        return c.json({ error: `Regions other than auto are available for ${PROBE_TYPES.join(" and ")} monitors only`, code: "regions_not_supported" }, 400);
      }
      if (!m.regions.includes(region)) {
        const reserved = new Set((await repo.listEnrolledProbes(m.organizationId, m.projectId)).map((p) => p.region));
        if (reserved.has(region) || m.regions.some((id) => reserved.has(id))) {
          return c.json({ error: "Use a private region selected on this monitor", code: "regions_mixed_private" }, 400);
        }
      }
      if (!(await regionConfiguredFor(repo, m.organizationId, m.projectId, region))) return c.json({ error: `Unknown region: ${region}`, code: "unknown_region", regions: [region] }, 400);
    }
    // a manual check makes outbound requests at the caller's choosing, so one user can only ask so often
    if (!(await repo.withinLimit(`manualcheck:${c.get("userId")}`, 20, 600))) {
      return c.json({ error: "Too many manual checks, try again in a few minutes" }, 429);
    }
    const cost = region !== undefined ? 1 : creditCost(m);
    const entitlements = c.get("entitlements");
    // a metered workspace that cannot cover this check is refused before any probe runs; an unmetered balance is null
    const balance = await entitlements.creditBalance(m.organizationId).catch(() => null);
    if (balance && balance.limit - balance.used < cost) {
      return c.json({ error: "No credits left this period", code: "credits_exhausted" }, 402);
    }
    if (region === undefined) {
      // a manual check is a request like any other: it takes a credit, but only when a check was actually attempted
      if (!(await checkOne(repo, m, entitlements))) {
        return c.json({ error: "The check could not run here", code: "probe_unreachable" }, 502);
      }
      if ((await entitlements.spendCredits(m.organizationId, cost)) < cost) {
        return c.json({ error: "No credits left this period", code: "credits_exhausted" }, 402);
      }
      return c.json({ ok: true });
    }
    const run = await runInRegion(region, m, repo);
    // an unreachable probe attempted no check, so it is not charged
    if ("unreachable" in run) return c.json({ error: run.unreachable, code: "probe_unreachable", region }, 502);
    if ((await entitlements.spendCredits(m.organizationId, cost)) < cost) {
      return c.json({ error: "No credits left this period", code: "credits_exhausted" }, 402);
    }
    const { fieldValues: _values, ...result } = run.outcome;
    return c.json({ ok: true, region, result });
  });
