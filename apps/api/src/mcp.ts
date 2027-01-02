import { createMcpServer, defineTool, type Tool } from "@openuptime/mcp-rest";
import { SERVER_INTERVALS } from "@openuptime/repo";
import { z } from "zod";
import { maintenanceMcpSchema } from "./routes/maintenance";
import { monitorCreateSchema, monitorPatchSchema, monitorImportSchema } from "./routes/monitors";

/**
 * Model Context Protocol server (Streamable HTTP, stateless, JSON responses) at POST /api/mcp; the protocol and the
 * transport live in @openuptime/mcp-rest, this file is the OpenUptime tool list.
 * Every tool is a thin call into the REST API with the caller's own credentials, so API-key scopes,
 * project limits, validation and alerting behave exactly as they do for any other client.
 */

const id = z.string().uuid().describe("Resource UUID returned by the matching list tool; not its name, incident number or status-page slug.");

/** Every tool can say where it acts, for an agent that was given several workspaces or projects. */
const whereShape = {
  workspace: z.string().min(1).max(64).optional().describe("Workspace id (from list_workspaces). Required here or as the connection's x-workspace-id header when the authorization covers every workspace; otherwise omit to use the default one."),
  project: z.string().uuid().optional().describe("Project id (from list_workspaces). Omit to use the default project of the workspace."),
};

const updateVisibility = z.enum(["public", "internal"]).describe("public publishes the update to status pages; internal keeps its text visible only to the team. Defaults to public.");
const incidentStatus = z.enum(["investigating", "identified", "monitoring", "resolved"]).describe("New incident lifecycle status; resolved closes the incident and requires public visibility.");

export const TOOLS: Tool[] = [
  { name: "list_workspaces", description: "Discover the workspace and project ids this connection may use before calling private tools. Returns accessible workspaces with their projects; it does not list other users' workspaces. Pass workspace/project ids to private tools to select a scope. A workspace-specific connection can omit them to use its defaults; a grant for every workspace must name one.", schema: z.object({}), readOnly: true, build: () => ({ method: "GET", path: "/api/workspaces" }) },
  {
    name: "create_workspace",
    description: "Create a workspace owned by the signed-in user, including its first project. Use create_project instead to organize an existing workspace. Requires an OAuth grant for all workspaces; a workspace-scoped API key cannot create one. Returns the new workspace record and id; use list_workspaces to discover its project.",
    schema: z.object({ name: z.string().trim().min(1).max(60).describe("Display name for the new workspace or project; not an existing resource id.") }),
    build: (a) => ({ method: "POST", path: "/api/workspaces", body: a }),
  },
  {
    name: "create_project",
    description: "Create a project inside the selected workspace and return its record and id. Use this to separate monitors within an existing workspace; use create_workspace for a separate team. Requires workspace owner/admin access and access to all projects in that workspace. The new project is immediately usable through the project argument.",
    schema: z.object({ name: z.string().trim().min(1).max(60).describe("Display name for the new workspace or project; not an existing resource id.") }),
    build: (a) => ({ method: "POST", path: "/api/projects", body: a }),
  },
  { name: "list_monitors", description: "Read monitor summaries for the selected project, including ids, current status, uptime and latency. Use this to find a monitor before changing it or to scan for outages; use get_monitor for recent check history. Secret HTTP header values and request bodies are masked unless the caller may manage the workspace.", schema: z.object({}), readOnly: true, build: () => ({ method: "GET", path: "/api/monitors" }) },
  { name: "preview_monitor_import", description: "Validate a monitor import without creating or changing monitors. Returns source identity, duplicate/ready/skipped status, warnings, destination and plan capacity. Supply stable source/sourceId values. No checks or alerts run; target validation may resolve DNS. Review the report before import_monitors.", schema: monitorImportSchema, readOnly: true, build: (a) => ({ method: "POST", path: "/api/monitors/import/preview", body: a }) },
  defineTool({
    name: "list_monitor_templates",
    description: "List the versioned monitor templates available on this deployment, with translated names, typed inputs, defaults and the monitor settings each template may use. Read-only catalog browsing; no monitor is created and no target is contacted.",
    schema: z.object({}),
    readOnly: true,
    build: () => ({ method: "GET", path: "/api/monitor-templates" }),
  }),
  defineTool({
    name: "get_monitor_template",
    description: "Inspect one monitor template by id from list_monitor_templates, including its declarative monitor settings and placeholders. Read-only; the template contains no credentials.",
    schema: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/).describe("Template id from list_monitor_templates, such as spring-boot-actuator-health.") }),
    readOnly: true,
    build: (a) => ({ method: "GET", path: `/api/monitor-templates/${encodeURIComponent(a.id)}` }),
  }),
  defineTool({
    name: "prepare_monitor_template",
    description: "Expand a monitor template into an editable monitor draft without creating a monitor, resolving target DNS or sending any request to the target. Missing inputs, unsupported inputs and invalid substitutions fail validation. Review and edit the draft, then create it explicitly with create_monitor; normal permissions, limits and target validation apply only there. Secret inputs may be needed in the create body but are never put in shareable links.",
    schema: z.object({
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/).describe("Template id from list_monitor_templates."),
      inputs: z.record(z.string(), z.unknown()).default({}).describe("Values keyed by the template input keys. Required inputs must be present; omit optional secrets when the endpoint needs no credential."),
    }),
    readOnly: true,
    build: (a) => ({ method: "POST", path: `/api/monitor-templates/${encodeURIComponent(a.id)}/draft`, body: { inputs: a.inputs } }),
  }),
  { name: "import_monitors", description: "Create valid monitors from a reviewed import. Reuse the source/sourceId values from preview_monitor_import and pass the destination it returned (optional, but without it a changed workspace or project is not detected). Duplicate identities in this workspace/project are skipped, never updated; concurrent retries do not create duplicates. Monitors start checking and inherit auto-enabled alert channels. Returns a per-row report; invalid rows are skipped and plan capacity can block the whole batch.", schema: monitorImportSchema, build: (a) => ({ method: "POST", path: "/api/monitors/import", body: a }) },
  { name: "get_monitor_time_coverage", description: "Read bounded time coverage over the last 7 or 30 days in UTC. Returns milliseconds for up, down, degraded, paused and unknown. This is inferred from fresh observations, not exact outage duration or check success rate. Unknown data is never healthy. Maintenance is included; observedMaintenanceMs is a label, not an exclusion. History before deployment is unknown.", schema: z.object({ id, days: z.union([z.literal(7), z.literal(30)]).default(7).describe("UTC lookback window in days: 7 or 30; defaults to 7. Ends at the report request time.") }), readOnly: true, build: ({ id, days }) => ({ method: "GET", path: `/api/monitors/${id}/time-coverage?days=${days}` }) },
  { name: "get_monitor", description: "Read one monitor's configuration, recent check history and uptime statistics by its UUID from list_monitors. Use this to investigate a specific monitor; list_monitors is the summary view and run_check performs a new check. Returns the monitor plus history; secret HTTP headers, request bodies and heartbeat ping tokens are masked for callers without management access.", schema: z.object({ id }), readOnly: true, build: (a) => ({ method: "GET", path: `/api/monitors/${a.id}` }) },
  {
    name: "create_monitor",
    description: "Create and start a monitor in the selected project; returns its record and UUID (heartbeat monitors include a ping token for workspace owners and admins). Use list_regions and list_channels to discover optional region/channel ids; channels of another project are refused. Heartbeats wait for pings; other types schedule outgoing checks. Auto-enabled alert channels are added, and failures can open incidents and notify channels. Hosted plans may reject capacity, frequency or region choices; private network targets are refused by default.",
    schema: monitorCreateSchema,
    build: (a) => ({ method: "POST", path: "/api/monitors", body: a }),
  },
  {
    name: "update_monitor",
    description: "Patch an existing monitor and return its updated record. Read get_monitor first, then send id and at least one changed field; omitted fields stay unchanged and type cannot change. Lists and headers replace their previous values, while documented nulls clear optional settings. Prefer pause_monitor/resume_monitor for a pause-only change; use this for configuration changes or a combined edit. Resuming sets status to pending; heartbeat interval/grace changes recalculate its deadline. New settings affect later checks and alerts; hosted plan limits and target restrictions still apply.",
    schema: monitorPatchSchema.extend({ id }),
    build: ({ id, ...rest }) => ({ method: "PATCH", path: `/api/monitors/${id}`, body: rest }),
  },
  { name: "pause_monitor", description: "Stop scheduled checks and alerts for one monitor, preserving its configuration and history; returns the paused monitor. Use this for a pause-only change, or update_monitor to combine a pause with configuration edits. For planned downtime that should still run checks, use create_maintenance. Use resume_monitor to restart checking.", schema: z.object({ id }), build: (a) => ({ method: "PATCH", path: `/api/monitors/${a.id}`, body: { paused: true } }) },
  { name: "resume_monitor", description: "Restart checking a paused monitor and return its record with pending status. Use this for a resume-only change; use update_monitor for combined configuration edits. Its next check becomes due immediately and may create incidents or send alerts. Hosted active-monitor limits are checked again; existing history is retained.", schema: z.object({ id }), build: (a) => ({ method: "PATCH", path: `/api/monitors/${a.id}`, body: { paused: false } }) },
  {
    name: "run_check",
    openWorld: true,
    description: "Check a monitor immediately. Without region, records the result through the normal incident/alert workflow and returns {ok:true}; it can notify channels. With region from list_regions, returns {ok:true,region,result} for an unrecorded spot check without changing monitor history/status. Use get_monitor to read existing checks. Heartbeats have no outgoing spot check; manual checks are rate limited per user, hosted check credits apply only when a probe actually ran the check, and probe/network errors are returned.",
    schema: z.object({ id, region: z.string().optional().describe("An id returned by list_regions; omit for a normal recorded check, provide for an unrecorded spot check.") }),
    build: ({ id, region }) => ({ method: "POST", path: `/api/monitors/${id}/check`, ...(region ? { body: { region } } : {}) }),
  },
  { name: "list_regions", description: "Discover configured check locations and the maximum regions per monitor on this deployment. Use the returned ids with create_monitor/update_monitor.regions or run_check.region; do not guess ids. auto is always available. Explicit remote regions support HTTP, TCP and WebSocket only; hosted plans may restrict how many are used.", schema: z.object({}), readOnly: true, build: () => ({ method: "GET", path: "/api/regions" }) },
  { name: "delete_monitor", idempotent: true, description: "Permanently remove a monitor and its check history; returns an empty success response. Use pause_monitor instead when you may need it again. Requires workspace owner/admin access in addition to write scope. The monitor cannot be recovered through this tool; deletion does not create an incident-resolution update.", schema: z.object({ id }), destructive: true, build: (a) => ({ method: "DELETE", path: `/api/monitors/${a.id}` }) },
  { name: "list_incidents", description: "Find automatic and manually opened incidents visible in the selected project, with open incidents first. Returns incident summaries and UUIDs; use get_incident for the timeline, failed checks and investigation details. To change status or resolve an incident, use post_incident_update rather than update_incident.", schema: z.object({}), readOnly: true, build: () => ({ method: "GET", path: "/api/incidents" }) },
  { name: "get_incident", description: "Investigate one incident by its UUID from list_incidents. Returns its write-up, update timeline (including internal updates), related monitor/checks, assignee and notification deliveries. Use list_incidents to discover ids; use investigate_incident for correlated evidence in a fixed window; use update_incident to edit the write-up and post_incident_update to change status. This is private team information, unlike list_public_status_page_incidents.", schema: z.object({ id }), readOnly: true, build: (a) => ({ method: "GET", path: `/api/incidents/${a.id}` }) },
  {
    name: "investigate_incident",
    description: "Read-only correlation of available evidence around one incident's first failure by its UUID: a fixed window anchored on the incident start, returned unchanged when opened later. Returns regional check results and the opening diagnosis, redacted field-change history, MCP contract changes, related incidents in the same project and readings of servers explicitly linked to the affected or upstream dependency monitors, in timestamp order, with links, per-source missing/expired/empty states and truncation flags. MCP contract changes are withheld (reason not_authorized) unless the caller is a workspace owner or admin. It only reads stored evidence: it never runs a check, calls a monitored tool, acknowledges the incident or sends alerts, and the sequence does not assign a root cause.",
    schema: z.object({ id }),
    readOnly: true,
    build: (a) => ({ method: "GET", path: `/api/incidents/${a.id}/investigation` }),
  },
  {
    name: "create_incident",
    description: "Open a manual incident in the selected project and return its record and UUID. Use this for an event not already represented by an automatic incident; use post_incident_update for an existing incident. A monitorId limits it to pages containing that monitor; otherwise it applies to project status pages. The optional body becomes the first investigating update, public unless visibility is internal. Creation assigns the caller; it does not send subscriber update emails.",
    schema: z.object({ title: z.string().min(1).max(200).describe("Short incident summary shown to the team and on relevant public status pages."), body: z.string().max(4000).optional().describe("Text of the initial investigating update; omit to create the incident without an initial update."), severity: z.enum(["minor", "major"]).default("major").describe("Incident impact level; major denotes a major outage and minor a smaller disruption."), monitorId: z.string().uuid().optional().describe("Monitor UUID from list_monitors; omit for a project-wide incident."), visibility: updateVisibility.optional() }),
    build: (a) => ({ method: "POST", path: "/api/incidents", body: a }),
  },
  {
    name: "update_incident",
    description: "Edit an incident's root cause or Markdown postmortem and return the updated record. Use post_incident_update instead to change status or notify subscribers. Omitted fields stay unchanged; null or blank text clears a write-up field. Write-ups remain private unless publishPostmortem is true; a published postmortem appears on public status pages after resolution, and false hides it again.",
    schema: z.object({ id, rootCause: z.string().max(500).nullable().optional().describe("Short cause of the incident; null or blank clears it, omission preserves it."), postmortem: z.string().max(20000).nullable().optional().describe("Markdown investigation write-up; null or blank clears it, omission preserves it."), publishPostmortem: z.boolean().optional().describe("Publish the postmortem on public status pages after resolution; false hides it, omission preserves its current setting.") }),
    build: ({ id, ...rest }) => ({ method: "PATCH", path: `/api/incidents/${id}`, body: rest }),
  },
  {
    name: "post_incident_update",
    description: "Append an incident timeline update and change its status; returns the new update record. Use this to communicate progress or resolve an incident, rather than update_incident (write-up only). Public updates appear on status pages and are emailed to subscribers; internal updates remain team-only and send no subscriber email. resolved closes the incident and must be public. Repeating a call creates another update and may send another email.",
    schema: z.object({ id, status: incidentStatus, body: z.string().min(1).max(4000).describe("New timeline message; public messages are shown to visitors and emailed to subscribers."), visibility: updateVisibility.optional() }),
    build: ({ id, ...rest }) => ({ method: "POST", path: `/api/incidents/${id}/updates`, body: rest }),
  },
  { name: "acknowledge_incident", description: "Assign an existing incident to the authenticated caller and return the incident record. Use this when taking ownership of an investigation; it does not resolve the incident or post a subscriber update. Use post_incident_update to communicate status, and list_incidents to discover the incident UUID.", schema: z.object({ id }), build: (a) => ({ method: "POST", path: `/api/incidents/${a.id}/ack` }) },
  { name: "list_status_pages", description: "Read status-page records and UUIDs in the selected project for management. Use these ids with update_status_page; use get_public_status_page with a slug to read the published component/outage summary instead. This private list does not include pages outside the selected project.", schema: z.object({}), readOnly: true, build: () => ({ method: "GET", path: "/api/status-pages" }) },
  {
    name: "create_status_page",
    description: "Publish a status page at /status/<slug> and return its record and UUID. Requires workspace owner/admin access. Use list_monitors to select components and an unused slug (a conflict returns an error); omitted monitorIds creates an empty page. The page and selected monitors' public status become readable without authentication. Use update_status_page to edit an existing page; branding options remain subject to the hosted plan.",
    schema: z.object({
      slug: z.string().regex(/^[a-z0-9-]{3,40}$/).describe("Unique public address segment in /status/<slug>, for example api-status; choose an unused slug."),
      title: z.string().min(1).max(120).describe("Heading displayed on the public status page."),
      monitorIds: z.array(z.string().uuid()).max(200).optional().describe("Ordered monitor UUIDs from list_monitors to publish as components; replaces the full list, [] clears it."),
      theme: z.enum(["light", "dark", "auto"]).optional().describe("Public page color scheme; auto follows the visitor's system preference."),
      showLatency: z.boolean().optional().describe("Whether visitors can see component response-time charts."),
      externalUrl: z.string().max(2048).optional().describe("Optional http(s) website the page header links to"),
      hideBranding: z.boolean().optional().describe("Hide OpenUptime's name and mark; the page shows the website's logo instead. Some plans do not include this."),
    }),
    build: (a) => ({ method: "POST", path: "/api/status-pages", body: a }),
  },
  {
    name: "update_status_page",
    idempotent: true,
    description: "Patch an existing status page by its UUID from list_status_pages; returns {ok:true}. Use this to edit presentation or selected components; use get_public_status_page to read the public result. Omitted fields stay unchanged; monitorIds replaces the complete component list and [] clears it. Changes affect the published page; an empty externalUrl removes its header link. Hosted branding restrictions still apply.",
    schema: z.object({
      id,
      title: z.string().min(1).max(120).describe("Heading displayed on the public status page.").optional(),
      monitorIds: z.array(z.string().uuid()).max(200).optional().describe("Ordered monitor UUIDs from list_monitors to publish as components; replaces the full list, [] clears it."),
      theme: z.enum(["light", "dark", "auto"]).optional().describe("Public page color scheme; auto follows the visitor's system preference."),
      showLatency: z.boolean().optional().describe("Whether visitors can see component response-time charts."),
      externalUrl: z.string().max(2048).optional().describe("http(s) website the page header links to; empty string removes it"),
      hideBranding: z.boolean().optional().describe("Hide OpenUptime's name and mark; the page shows the website's logo instead. Some plans do not include this."),
    }),
    build: ({ id, ...rest }) => ({ method: "PATCH", path: `/api/status-pages/${id}`, body: rest }),
  },
  { name: "list_channels", description: "Discover alert-channel UUIDs and delivery types (email, webhook, Slack and others) in the selected project. Use the ids with create_monitor/update_monitor.channelIds to route alerts. Returns channel records, not a delivery test. Channel creation and secret configuration are managed through the app or REST API.", schema: z.object({}), readOnly: true, build: () => ({ method: "GET", path: "/api/channels" }) },
  {
    name: "create_maintenance", schema: maintenanceMcpSchema,
    description: "Schedule one maintenance window or a daily/weekly series in the selected project. Requires workspace owner/admin access. Checks continue but covered monitors do not open incidents during each window. Returns the first occurrence; list_maintenance shows all occurrences with id and seriesId. Each recurring start follows the initial local clock time in its IANA zone, through an inclusive end within 366 days; gaps move forward and overlaps use the later instant. Duration is fixed elapsed time, at most 24 hours. Creation is not idempotent: repeating it creates another series.",
    build: (a) => ({ method: "POST", path: "/api/maintenance", body: a }),
  },
  {
    name: "skip_maintenance", schema: z.object({ id }), destructive: true, idempotent: true,
    description: "Delete one maintenance occurrence by its id from list_maintenance. Use for skipping a future occurrence; other occurrences in its series remain. This removes the record and its reminder. Requires workspace owner/admin. For an active window, prefer end_maintenance to retain history.",
    build: (a) => ({ method: "DELETE", path: `/api/maintenance/${a.id}` }),
  },
  {
    name: "end_maintenance", schema: z.object({ id }), destructive: true, idempotent: true,
    description: "End an active maintenance occurrence now while preserving its history. Monitoring alerts can resume; future occurrences remain scheduled. Requires workspace owner/admin. Does nothing if the occurrence is already ended or has not started.",
    build: (a) => ({ method: "POST", path: `/api/maintenance/${a.id}/end` }),
  },
  {
    name: "cancel_maintenance_series", schema: z.object({ seriesId: id.describe("The seriesId from a recurring list_maintenance record, not an occurrence id.") }), destructive: true, idempotent: true,
    description: "Cancel future occurrences of a maintenance series and end any active occurrence, preserving completed history. Requires workspace owner/admin. Already claimed or sent reminders cannot be recalled. Repeating this action has no additional effect.",
    build: (a) => ({ method: "DELETE", path: `/api/maintenance/series/${a.seriesId}` }),
  },
  { name: "list_maintenance", description: "Read maintenance windows in the selected project, including schedule and monitor associations. Use this authenticated list for planning; list_public_status_page_maintenance only shows windows for a published page slug. Records include recurrence metadata and seriesId. Use create_maintenance to schedule, skip_maintenance for one occurrence, end_maintenance for an active occurrence, or cancel_maintenance_series for the remaining series.", schema: z.object({}), readOnly: true, build: () => ({ method: "GET", path: "/api/maintenance" }) },
  {
    name: "get_server_install",
    description: "Get the shell command that installs the OpenUptime agent on a Linux server with systemd, so its CPU, memory, disk, load and network show up in the selected project. Returns the command, the project's agent key, the endpoint and an uninstall command. The key is shared by every server of the project and lets anyone holding it report as one, so treat the output as a secret: it will appear in this conversation. name and tags apply only when the server first reports (default name: its hostname); after that use update_server. Requires owner/admin access and write scope; nothing is changed.",
    schema: z.object({
      name: z.string().trim().min(1).max(120).optional().describe("Name the server gets in OpenUptime; defaults to its hostname. No quotes, $, backticks or backslashes."),
      tags: z.array(z.string().trim().min(1).max(32)).max(20).optional().describe("Tags the server gets, up to 20, each up to 32 characters and without commas."),
    }),
    idempotent: true,
    build: (a) => ({ method: "POST", path: "/api/servers/install", body: a }),
  },
  { name: "list_servers", description: "Read the servers that report through the OpenUptime agent in the selected project, with name, tags, online state, report interval, host details, latest metrics snapshot and recent CPU. Use get_server for metric history and update_server to rename or retag. To add a server, use get_server_install.", schema: z.object({}), readOnly: true, build: () => ({ method: "GET", path: "/api/servers" }) },
  {
    name: "get_server",
    description: "Read one server by its UUID from list_servers: host details, latest snapshot (disks, interfaces), the status of its offline monitor and metric history (CPU, memory, swap, disk, load, disk and network throughput) over the chosen range.",
    schema: z.object({ id, range: z.enum(["1h", "6h", "24h", "7d"]).default("1h").describe("History window: 1h, 6h, 24h or 7d; defaults to 1h. Points are never closer than the report interval.") }),
    readOnly: true,
    build: ({ id, range }) => ({ method: "GET", path: `/api/servers/${id}?range=${range}` }),
  },
  {
    name: "update_server",
    description: "Rename a server, replace its tags or change how often its agent reports; returns the updated server. Omitted fields stay unchanged; tags replace the previous list. A shorter interval than the plan allows is refused. The agent picks up a new interval with its next report.",
    schema: z.object({
      id,
      name: z.string().trim().min(1).max(120).optional().describe("New name, 1 to 120 characters."),
      tags: z.array(z.string().trim().min(1).max(32)).max(20).optional().describe("Replacement tags, up to 20, each up to 32 characters; [] clears them."),
      intervalSec: z.number().int().refine((v) => (SERVER_INTERVALS as readonly number[]).includes(v), `Use one of ${SERVER_INTERVALS.join(", ")}`).optional()
        .describe(`Seconds between reports: one of ${SERVER_INTERVALS.join(", ")}. Plans may set a minimum.`),
    }),
    idempotent: true,
    build: ({ id, ...body }) => ({ method: "PATCH", path: `/api/servers/${id}`, body }),
  },
  { name: "delete_server", description: "Remove a server, its metric history and its offline monitor from OpenUptime; returns an empty success response. The agent on the machine keeps running: if it reports again, the server registers anew. Uninstall the agent first (see get_server_install) to stop it for good. Requires owner/admin access.", schema: z.object({ id }), destructive: true, idempotent: true, build: (a) => ({ method: "DELETE", path: `/api/servers/${a.id}` }) },
  { name: "rotate_server_agent_key", description: "Replace the project's agent key and return the new one. Every agent installed with the old key stops being accepted at once and must be reinstalled with the command from get_server_install. Use this when the key has leaked. Requires owner/admin access.", schema: z.object({}), destructive: true, build: () => ({ method: "POST", path: "/api/servers/agent-key/rotate" }) },
];

/**
 * Read-only tools for public status pages, served without credentials at /api/mcp/public (and also listed here, on the
 * authenticated endpoint, so a signed-in agent can read any published page too). They take the page's slug instead of a
 * workspace or project, and `via=mcp` lets the owner of a page switch this access off.
 */
const slug = z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/i).describe("The status page's slug: the last part of its address, /status/<slug>");
const publicPath = (s: string, rest = "") => `/api/public/status/${encodeURIComponent(s)}${rest}`;

export const PUBLIC_TOOLS: Tool[] = [
  defineTool({
    name: "get_public_status_page",
    aliases: ["status_page_overview"],
    description: "Read the published health summary for a status-page slug without credentials. Returns overall/component status, 90-day uptime and active public incidents; use list_public_status_page_incidents for incident history or list_public_status_page_maintenance for downtime schedules. Only published information is returned; a missing page or one with MCP access disabled returns an error.",
    schema: z.object({ slug }),
    readOnly: true,
    public: true,
    build: (a) => ({ method: "GET", path: publicPath(a.slug) + "?via=mcp" }),
  }),
  defineTool({
    name: "list_public_status_page_incidents",
    aliases: ["status_page_incidents"],
    description: "Read recent public incidents and their public updates for a published status-page slug, newest first. Use get_public_status_page for current health, or authenticated get_incident for internal investigation details. No credentials are needed; internal updates are excluded and a missing page or one with MCP access disabled returns an error.",
    schema: z.object({ slug }),
    readOnly: true,
    public: true,
    build: (a) => ({ method: "GET", path: publicPath(a.slug, "/incidents") + "?via=mcp" }),
  }),
  defineTool({
    name: "list_public_status_page_maintenance",
    aliases: ["status_page_maintenance"],
    description: "Read scheduled and ongoing public maintenance windows for a published status-page slug without credentials. Use this to explain announced downtime; authenticated list_maintenance is the project-wide management view. Returns public window records; a missing page or one with MCP access disabled returns an error.",
    schema: z.object({ slug }),
    readOnly: true,
    public: true,
    build: (a) => ({ method: "GET", path: publicPath(a.slug, "/maintenance") + "?via=mcp" }),
  }),
];

export const SERVER_INFO = { name: "openuptime", version: "1.0.0" };

/** The tool list is fixed here; an edition passes the tools it adds (see Edition.mcpTools). */
export const createServer = (extraTools: Tool[] = []) => createMcpServer({
  info: SERVER_INFO,
  instructions:
    "Manage monitor configuration, investigate incidents and publish status pages. Start with list_workspaces to discover accessible workspace/project ids, then the resource list tool for UUIDs. Private tools accept optional workspace/project selectors and use the caller's existing OAuth/API-key permissions; an authorization for every workspace has no default, so pass the workspace argument (or send the x-workspace-id header on the connection); public-status tools use a slug and no credentials. Omitted patch fields stay unchanged; supplied lists replace prior lists. Use pause_monitor/resume_monitor for pause-only changes and post_incident_update for incident status changes or subscriber messages. Use create_maintenance and the maintenance end/skip/cancel tools to manage planned downtime. To monitor a Linux server, get_server_install returns the install command; list_servers and get_server read its metrics; alert-channel configuration remains managed in the app or REST API.",
  tools: [...TOOLS, ...extraTools, ...PUBLIC_TOOLS],
  context: {
    shape: whereShape,
    toHeaders: ({ workspace, project }): Record<string, string> => ({
      ...(typeof workspace === "string" ? { "x-workspace-id": workspace } : {}),
      ...(typeof project === "string" ? { "x-project-id": project } : {}),
    }),
  },
});

export const server = createServer();
