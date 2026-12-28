import { openDatabase } from "@openuptime/db-pg";
import { FIELD_CHANGE_HISTORY_MAX_PER_MONITOR, INVESTIGATION_LIMITS } from "@openuptime/repo";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { setMailTransport } from "./email";
import { investigateIncident } from "./investigation";

const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "http://localhost:8787";
const env = {
  DATABASE_URL: url, BETTER_AUTH_SECRET: "investigation-test-secret-not-for-production", BETTER_AUTH_URL: ORIGIN, WEB_ORIGIN: ORIGIN, CRON_SECRET: "cron",
  EMAIL_FROM: "alerts@example.com",
};
const DAY = 864e5;

describe.skipIf(!url)("incident investigation evidence", () => {
  const db = url ? openDatabase(url, { max: 4 }) : undefined!;
  const app = createApp(openDatabase);
  const sent: { to: string; subject: string; html: string; text: string }[] = [];
  beforeAll(async () => {
    await db.migrate();
    setMailTransport(async (m) => void sent.push(m));
  });
  afterAll(async () => {
    setMailTransport(undefined);
    await db.close(1);
  });

  const raw = async (path: string, init: RequestInit = {}) => await app.fetch(new Request(`${ORIGIN}${path}`, init), env as never);
  async function signedIn() {
    const email = `investigation-${crypto.randomUUID()}@example.com`;
    const su = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "correct horse battery", name: "Investigator" }),
    });
    expect(su.status).toBe(200);
    const cookie = su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await raw(`/api${path}`, { method, headers: { cookie, origin: ORIGIN, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => null)) as any, raw: r };
    };
    const me = (await call("GET", "/me")).body;
    return { email, cookie, call, orgId: me.organization.id as string, projectId: me.projectId as string };
  }

  async function seedMonitor(o: {
    orgId: string; projectId: string; id?: string; name: string; type?: string; target?: string; headers?: Record<string, string>;
    changePaths?: string[]; historySince?: Date; dependsOn?: string | null; mcp?: boolean; created?: Date;
  }) {
    const id = o.id ?? crypto.randomUUID();
    await db.query(`insert into monitor (id, organization_id, project_id, name, type, target, headers, change_paths, change_history_since, depends_on_monitor_id, mcp_config, mcp_baseline, created_at)
      values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11::jsonb, $12::jsonb, $13)`, [
      id, o.orgId, o.projectId, o.name, o.type ?? "http", o.target ?? "https://example.test", JSON.stringify(o.headers ?? {}),
      JSON.stringify(o.changePaths ?? []), o.historySince?.toISOString() ?? null, o.dependsOn ?? null,
      o.mcp ? JSON.stringify({ requiredTools: [], schemaCheck: true, toolCall: null }) : null,
      o.mcp ? JSON.stringify([{ name: "create", inputSchema: { type: "object", properties: { v: { type: "string" } } } }]) : null,
      (o.created ?? new Date(Date.now() - 60 * DAY)).toISOString(),
    ]);
    return id;
  }

  async function seedIncident(o: {
    orgId: string; projectId: string; id?: string; monitorId?: string | null; number?: number; title?: string;
    status?: string; severity?: string; startedAt: Date; resolvedAt?: Date | null; diagnostics?: unknown; rootCause?: string | null;
  }) {
    const id = o.id ?? crypto.randomUUID();
    await db.query(`insert into incident (id, organization_id, monitor_id, project_id, number, title, status, severity, auto, started_at, resolved_at, evaluation_note, diagnostics, root_cause)
      values ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $10, 'fixture', $11::jsonb, $12)`, [
      id, o.orgId, o.monitorId ?? null, o.projectId, o.number ?? 1, o.title ?? "API is down", o.status ?? "investigating",
      o.severity ?? "major", o.startedAt.toISOString(), o.resolvedAt?.toISOString() ?? null, o.diagnostics === undefined ? null : JSON.stringify(o.diagnostics), o.rootCause ?? null,
    ]);
    return id;
  }

  async function seedCheck(o: { monitorId: string; at: Date; ok: boolean; region?: string; statusCode?: number | null; latencyMs?: number | null; error?: string | null; mcp?: unknown }) {
    const id = crypto.randomUUID();
    await db.query(`insert into check_result (id, monitor_id, region, ok, status_code, latency_ms, error, checked_at, mcp)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`, [
      id, o.monitorId, o.region ?? "auto", o.ok, o.statusCode ?? null, o.latencyMs ?? null, o.error ?? null, o.at.toISOString(), o.mcp === undefined ? null : JSON.stringify(o.mcp),
    ]);
    return id;
  }

  it("correlates redacted field, MCP, database, server and incident evidence in timestamp order for UI and MCP", async () => {
    const user = await signedIn();
    const T = new Date(Date.now() - 2 * DAY);
    const at = (min: number) => new Date(T.getTime() + min * 60_000);
    const apiId = await seedMonitor({
      orgId: user.orgId, projectId: user.projectId, name: "API", target: "https://api.example.test/health?token=target-secret-1234",
      headers: { authorization: "Bearer header-secret-1234" }, changePaths: ["$.version"], historySince: at(-60),
    });
    const dbId = await seedMonitor({
      orgId: user.orgId, projectId: user.projectId, name: "Database", type: "postgres",
      target: "postgres://dbuser:db-secret-pass@db.example.test:5432/app", dependsOn: null,
    });
    const mcpId = await seedMonitor({
      orgId: user.orgId, projectId: user.projectId, name: "Contract", type: "mcp", target: "https://mcp.example.test/mcp",
      mcp: true, created: at(-300),
    });
    await db.query("update monitor set depends_on_monitor_id=$1 where id=$2", [dbId, apiId]);
    await db.query("update monitor set depends_on_monitor_id=$1 where id=$2", [mcpId, dbId]);

    const serverId = crypto.randomUUID();
    await db.query(`insert into server (id, organization_id, project_id, monitor_id, machine_id, name, created_at)
      values ($1, $2, $3, $4, $5, 'db-host', $6)`, [serverId, user.orgId, user.projectId, dbId, `machine-${crypto.randomUUID()}`, at(-300).toISOString()]);
    await db.query(`insert into server_metric (server_id, ts, cpu, mem_used, mem_cached, swap_used, disk_used, disk_total,
      disk_read_bps, disk_write_bps, net_rx_bps, net_tx_bps, load1, load5, load15)
      values ($1, $2, 96.4, 7000000000, 1000000000, 500000000, 9000000000, 10000000000, 10, 20, 30, 40, 8.2, 6.1, 4.3)`,
    [serverId, at(-5).toISOString()]);

    await db.repo.recordFieldChange(user.orgId, user.projectId, apiId, at(-10), 1, [
      { path: "$.version", previous: { found: true, text: "v1" }, current: { found: true, text: "v2" } },
    ]);
    await seedCheck({ monitorId: mcpId, at: at(-9), ok: true, mcp: {
      id: crypto.randomUUID(), schemaHash: "a".repeat(64), checkedAt: at(-9).toISOString(), stage: "schema", timings: { initialize: 5 },
      changes: ["Tool create: /v type changed"], drift: [{ severity: "breaking", kind: "type", tool: "create", path: "/v", message: "/v: type changed" }],
      protocolVersion: "2025-06-18", transport: "streamable-http",
    } });
    await seedCheck({ monitorId: apiId, at: at(-7), ok: true, statusCode: 200, latencyMs: 80 });
    await seedCheck({ monitorId: dbId, at: at(-6), ok: false, statusCode: null, latencyMs: 3000, error: "Database connection timed out after 3000 ms" });
    const relatedId = await seedIncident({
      orgId: user.orgId, projectId: user.projectId, monitorId: dbId, number: 2, title: "Database failover",
      status: "resolved", severity: "minor", startedAt: at(-4), resolvedAt: at(-2),
    });
    const diagnostics = {
      checkedAt: at(0).toISOString(),
      regions: [
        { region: "us-east", ok: false, statusCode: 503, latencyMs: 1200, error: "Expected 200, got 503", diagnosis: { kind: "http", headers: { server: "api-edge" }, body: "SECRET-EVIDENCE-BODY", redirects: [{ url: "https://api.example.test/health?token=target-secret-1234", status: 302, location: "https://api.example.test/login?token=header-secret-1234", ms: 12 }] } },
        { region: "eu-west", ok: false, statusCode: null, latencyMs: 3000, error: "Timed out after 3000 ms", diagnosis: { kind: "timeout", timings: { totalMs: 3000 } } },
      ],
    };
    const incidentId = await seedIncident({
      orgId: user.orgId, projectId: user.projectId, monitorId: apiId, number: 1, title: "API is down", startedAt: at(0), diagnostics,
    });
    await seedCheck({
      monitorId: apiId, at: at(0), ok: false, region: "multi", statusCode: 503, latencyMs: 1200,
      error: "Bearer header-secret-1234 rejected at https://api.example.test/health?token=target-secret-1234",
    });

    // Another project's evidence must never be returned for this incident.
    const otherProject = await db.repo.createProject(user.orgId, "Other");
    const otherMonitor = await seedMonitor({ orgId: user.orgId, projectId: otherProject.id, name: "Other API", changePaths: ["$.version"], historySince: at(-60) });
    await db.repo.recordFieldChange(user.orgId, otherProject.id, otherMonitor, at(-10), 1, [
      { path: "$.version", previous: { found: true, text: "OTHER-SECRET-VALUE" }, current: { found: true, text: "v2" } },
    ]);
    const otherIncident = await seedIncident({ orgId: user.orgId, projectId: otherProject.id, monitorId: otherMonitor, title: "Other incident", startedAt: at(-2) });

    // The investigation endpoint is read-only: no check ran, nothing was acknowledged, no update or delivery was added.
    const snapshot = async () => (await db.query(`select
      (select count(*)::int from check_result where monitor_id in ($1, $2, $3)) as checks,
      (select count(*)::int from alert_delivery where organization_id = $4) as deliveries,
      (select count(*)::int from incident_update where incident_id = $5) as updates,
      (select row_to_json(i) from (select status, acknowledged_at, root_cause, resolved_at from incident where id = $5) i) as incident,
      (select row_to_json(m) from (select status, last_checked_at, next_check_at, run_generation from monitor where id = $1) m) as monitor`,
    [apiId, dbId, mcpId, user.orgId, incidentId]))[0];
    const before = await snapshot();
    sent.length = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const first = await user.call("GET", `/incidents/${incidentId}/investigation`);
    expect(first.status).toBe(200);
    const inv = first.body;

    const mcpRes = await raw("/api/mcp", {
      method: "POST", headers: { cookie: user.cookie, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "investigate_incident", arguments: { id: incidentId } } }),
    });
    const mcpBody = await mcpRes.json() as any;
    expect(mcpBody.result.isError).not.toBe(true);
    const viaMcp = JSON.parse(mcpBody.result.content[0].text);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    expect(await snapshot()).toEqual(before);
    expect(sent).toHaveLength(0);

    expect(inv).toMatchObject({
      incidentId, projectId: user.projectId,
      window: { anchor: at(0).toISOString(), from: at(-15).toISOString(), to: at(60).toISOString(), beforeMs: 15 * 60_000, afterMs: 60 * 60_000 },
      truncated: false,
    });
    expect(inv).not.toHaveProperty("rootCause");
    expect(JSON.stringify(inv)).not.toContain("rootCause");
    expect(inv.scope.monitor).toEqual({ id: apiId, name: "API", type: "http", role: "affected" });
    expect(inv.scope.upstreamMonitors).toEqual([
      { id: dbId, name: "Database", type: "postgres", role: "upstream" },
      { id: mcpId, name: "Contract", type: "mcp", role: "upstream" },
    ]);
    expect(inv.scope.servers).toEqual([{ id: serverId, name: "db-host", monitorId: dbId, monitorRole: "upstream" }]);

    expect(inv.items.map((i: any) => [i.source, i.kind, i.at])).toEqual([
      ["fieldChanges", "field_change", at(-10).toISOString()],
      ["checks", "check", at(-9).toISOString()],
      ["mcpContract", "mcp_contract_change", at(-9).toISOString()],
      ["checks", "check", at(-7).toISOString()],
      ["checks", "check", at(-6).toISOString()],
      ["serverReadings", "server_reading", at(-5).toISOString()],
      ["relatedIncidents", "related_incident", at(-4).toISOString()],
      ["diagnostics", "diagnostic", at(0).toISOString()],
      ["checks", "check", at(0).toISOString()],
    ]);
    const [field, , mcp, pass, timeout, reading, related, diagnostic, failure] = inv.items;
    expect(field).toMatchObject({
      source: "fieldChanges", monitor: { id: apiId, role: "affected" },
      changes: [{ path: "$.version", previous: { found: true, text: "v1" }, current: { found: true, text: "v2" } }],
      links: [{ kind: "monitor", id: apiId, label: "API", href: `/app/monitors/${apiId}` }],
    });
    expect(mcp).toMatchObject({
      source: "mcpContract", monitor: { id: mcpId, role: "upstream" }, severity: "breaking",
      changes: ["Tool create: /v type changed"],
      links: [{ kind: "monitor", id: mcpId, label: "Contract", href: `/app/monitors/${mcpId}` }],
    });
    expect(pass).toMatchObject({ source: "checks", ok: true, statusCode: 200, monitor: { id: apiId, role: "affected" } });
    expect(timeout).toMatchObject({
      source: "checks", ok: false, latencyMs: 3000, error: "Database connection timed out after 3000 ms", monitor: { id: dbId, role: "upstream" },
      links: [{ kind: "monitor", id: dbId, label: "Database", href: `/app/monitors/${dbId}` }],
    });
    expect(reading).toMatchObject({
      source: "serverReadings", server: { id: serverId, name: "db-host", monitorId: dbId, monitorRole: "upstream" },
      reading: { serverId, cpu: 96.4, load1: 8.2, memUsed: 7000000000 },
      links: [
        { kind: "server", id: serverId, label: "db-host", href: `/app/servers/${serverId}` },
        { kind: "monitor", id: dbId, label: "Database", href: `/app/monitors/${dbId}` },
      ],
    });
    expect(related).toMatchObject({
      source: "relatedIncidents", incident: { id: relatedId, title: "Database failover", status: "resolved", number: 2 },
      monitor: { id: dbId, role: "upstream" },
      links: [
        { kind: "incident", id: relatedId, href: `/app/incidents/${relatedId}` },
        { kind: "monitor", id: dbId, href: `/app/monitors/${dbId}` },
      ],
    });
    expect(diagnostic).toMatchObject({
      source: "diagnostics", monitor: { id: apiId, role: "affected" },
      regions: [
        { region: "us-east", ok: false, statusCode: 503, diagnosis: { kind: "http", body: "SECRET-EVIDENCE-BODY", redirects: [{ url: "https://api.example.test/health?token=[redacted]", status: 302, location: "https://api.example.test/login?token=[redacted]", ms: 12 }] } },
        { region: "eu-west", ok: false, diagnosis: { kind: "timeout" } },
      ],
    });
    expect(failure.error).toContain("[redacted]");
    for (const secret of ["header-secret-1234", "target-secret-1234", "db-secret-pass"]) expect(JSON.stringify(inv)).not.toContain(secret);
    expect(JSON.stringify(inv)).not.toContain(otherMonitor);
    expect(JSON.stringify(inv)).not.toContain(otherIncident);
    expect(JSON.stringify(inv)).not.toContain("OTHER-SECRET-VALUE");

    expect(inv.sources).toMatchObject({
      diagnostics: { status: "available", complete: true, count: 1, truncated: false },
      checks: { status: "available", complete: true, count: 4, truncated: false },
      fieldChanges: { status: "available", complete: true, count: 1, truncated: false },
      mcpContract: { status: "available", complete: true, count: 1, truncated: false },
      relatedIncidents: { status: "available", complete: true, count: 1, truncated: false },
      serverReadings: { status: "available", complete: true, count: 1, truncated: false },
      providerStatus: { status: "missing", reason: "no_authorized_source", count: 0 },
    });

    // The MCP tool returns the same evidence model for the same user, incident and window.
    expect(viaMcp.items).toEqual(inv.items);
    expect(viaMcp.window).toEqual(inv.window);
    expect(viaMcp.sources).toEqual(inv.sources);
    expect(viaMcp.scope).toEqual(inv.scope);

    // Opening later keeps the original window.
    const later = await investigateIncident(db.repo, user.orgId, incidentId, null, { now: new Date(T.getTime() + 3 * DAY), manager: true });
    expect(later?.window).toEqual(inv.window);
    expect(later?.generatedAt).not.toBe(inv.generatedAt);

    // Project isolation includes restricted API keys.
    const scopedKey = (await user.call("POST", "/auth/api-key/create", { name: "Project A key", metadata: { organizationId: user.orgId, projectIds: [user.projectId] } })).body.key as string;
    const otherKey = (await user.call("POST", "/auth/api-key/create", { name: "Other key", metadata: { organizationId: user.orgId, projectIds: [otherProject.id] } })).body.key as string;
    const keyGet = (key: string, path: string) => raw(`/api${path}`, { headers: { "x-api-key": key } });
    expect((await keyGet(scopedKey, `/incidents/${incidentId}/investigation`)).status).toBe(200);
    expect((await keyGet(scopedKey, `/incidents/${otherIncident}/investigation`)).status).toBe(404);
    expect((await keyGet(otherKey, `/incidents/${incidentId}/investigation`)).status).toBe(404);
    const keyMcp = await raw("/api/mcp", {
      method: "POST", headers: { "x-api-key": otherKey, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "investigate_incident", arguments: { id: incidentId } } }),
    });
    expect((await keyMcp.json() as any).result.isError).toBe(true);

    // Private evidence never reaches a status page, public MCP tools or subscriber mail.
    const slug = `inv-${crypto.randomUUID().slice(0, 8)}`;
    expect((await user.call("POST", "/status-pages", { slug, title: "API status", monitorIds: [apiId] })).status).toBe(201);
    sent.length = 0;
    await raw(`/api/public/status/${slug}/subscribe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "reader@example.com" }) });
    const token = /token=([a-f0-9]+)/.exec(sent[0].html)![1];
    await raw(`/api/public/status/_/confirm?token=${token}`);
    sent.length = 0;
    const publicTexts = await Promise.all([
      raw(`/api/public/status/${slug}`).then((r) => r.text()),
      raw(`/api/public/status/${slug}/incidents`).then((r) => r.text()),
      raw(`/api/public/status/${slug}/rss`).then((r) => r.text()),
      raw(`/api/public/status/${slug}/llms.txt`).then((r) => r.text()),
      raw("/api/mcp/public", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_public_status_page", arguments: { slug } } }) }).then((r) => r.text()),
      raw("/api/mcp/public", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_public_status_page_incidents", arguments: { slug } } }) }).then((r) => r.text()),
    ]);
    for (const text of publicTexts) {
      for (const forbidden of ["header-secret-1234", "target-secret-1234", "db-secret-pass", "Database connection timed out", "SECRET-EVIDENCE-BODY", "OTHER-SECRET-VALUE", "Tool create"]) {
        expect(text).not.toContain(forbidden);
      }
    }
    expect((await user.call("POST", `/incidents/${incidentId}/updates`, { status: "identified", body: "We are looking into the API errors." })).status).toBe(201);
    expect(sent).toHaveLength(1);
    for (const forbidden of ["header-secret-1234", "target-secret-1234", "db-secret-pass", "Database connection timed out", "SECRET-EVIDENCE-BODY", "OTHER-SECRET-VALUE", "Tool create"]) {
      expect(sent[0].html + sent[0].text).not.toContain(forbidden);
    }

    // Clean up the organization's data (cascade) and the test user.
    await db.query("delete from organization where id=$1", [user.orgId]);
    await db.query('delete from "user" where email=$1', [user.email]);
  });

  it("distinguishes expired and missing evidence from a healthy empty result, and bounds with truncation", async () => {
    const user = await signedIn();
    const old = new Date(Date.now() - 200 * DAY);
    const oldMonitor = await seedMonitor({
      orgId: user.orgId, projectId: user.projectId, name: "Old API", changePaths: ["$.version"], historySince: new Date(old.getTime() - 3600_000),
      created: new Date(old.getTime() - DAY),
    });
    const oldServer = crypto.randomUUID();
    await db.query(`insert into server (id, organization_id, project_id, monitor_id, machine_id, name, created_at)
      values ($1, $2, $3, $4, $5, 'old-host', $6)`, [oldServer, user.orgId, user.projectId, oldMonitor, `machine-${oldServer}`, new Date(old.getTime() - DAY).toISOString()]);
    await db.query("insert into server_metric (server_id, ts, cpu, mem_used) values ($1, $2, 10, 1000)", [oldServer, old.toISOString()]);
    await seedCheck({ monitorId: oldMonitor, at: old, ok: false, error: "old failure" });
    await db.repo.recordFieldChange(user.orgId, user.projectId, oldMonitor, old, 1, [
      { path: "$.version", previous: { found: true, text: "v1" }, current: { found: true, text: "v2" } },
    ]);
    const oldIncident = await seedIncident({ orgId: user.orgId, projectId: user.projectId, monitorId: oldMonitor, number: 1, title: "Old outage", startedAt: old, status: "resolved", resolvedAt: new Date(old.getTime() + 3600_000) });
    await db.repo.purgeExpired();

    const expired = (await user.call("GET", `/incidents/${oldIncident}/investigation`)).body;
    expect(expired.window.anchor).toBe(old.toISOString());
    expect(expired.items).toEqual([]);
    expect(expired.sources).toMatchObject({
      checks: { status: "expired", reason: "retention" },
      fieldChanges: { status: "expired", reason: "retention" },
      serverReadings: { status: "expired", reason: "retention" },
      relatedIncidents: { status: "empty", complete: true },
      providerStatus: { status: "missing", reason: "no_authorized_source" },
    });

    // A fresh incident with tracking and no changes is a healthy empty result, while missing configuration is missing.
    const fresh = new Date(Date.now() - 3600_000);
    const freshMonitor = await seedMonitor({
      orgId: user.orgId, projectId: user.projectId, name: "Fresh API", changePaths: ["$.version"], historySince: new Date(fresh.getTime() - 3600_000),
      created: new Date(fresh.getTime() - 3600_000),
    });
    await seedCheck({ monitorId: freshMonitor, at: new Date(fresh.getTime() - 60_000), ok: true, statusCode: 200 });
    const freshIncident = await seedIncident({ orgId: user.orgId, projectId: user.projectId, monitorId: freshMonitor, number: 2, title: "Fresh check", startedAt: fresh });
    const healthy = (await user.call("GET", `/incidents/${freshIncident}/investigation`)).body;
    expect(healthy.sources).toMatchObject({
      checks: { status: "available", complete: true, count: 1 },
      fieldChanges: { status: "empty", complete: true, count: 0 },
      mcpContract: { status: "missing", reason: "not_applicable" },
      serverReadings: { status: "missing", reason: "not_linked" },
      diagnostics: { status: "missing" },
      relatedIncidents: { status: "empty" },
    });
    await db.query("update project set incident_seq=10 where id=$1", [user.projectId]);
    const manual = (await user.call("POST", "/incidents", { title: "Manual" })).body;
    expect((await user.call("GET", `/incidents/${manual.id}/investigation`)).body.sources).toMatchObject({
      diagnostics: { status: "missing", reason: "not_applicable" },
      checks: { status: "missing", reason: "not_applicable" },
      fieldChanges: { status: "missing", reason: "not_applicable" },
      mcpContract: { status: "missing", reason: "not_applicable" },
      serverReadings: { status: "missing", reason: "not_linked" },
    });

    // Bounded result with an explicit truncation flag.
    const many = new Date(Date.now() - 2 * DAY);
    const manyMonitor = await seedMonitor({ orgId: user.orgId, projectId: user.projectId, name: "Many checks", created: new Date(many.getTime() - DAY) });
    for (let i = 0; i < 105; i++) await seedCheck({ monitorId: manyMonitor, at: new Date(many.getTime() - 10 * 60_000 + i * 1000), ok: true, statusCode: 200 });
    const manyIncident = await seedIncident({ orgId: user.orgId, projectId: user.projectId, monitorId: manyMonitor, number: 3, title: "Many", startedAt: many });
    const bounded = (await user.call("GET", `/incidents/${manyIncident}/investigation`)).body;
    expect(bounded.items).toHaveLength(100);
    expect(bounded.truncated).toBe(true);
    expect(bounded.sources.checks).toMatchObject({ status: "available", truncated: true, count: 100 });

    await db.query("delete from organization where id=$1", [user.orgId]);
    await db.query('delete from "user" where email=$1', [user.email]);
  });

  it("does not report no changes when the per-monitor cap evicts the window", async () => {
    const user = await signedIn();
    const { orgId, projectId } = user;
    const startedAt = new Date(Date.now() - 2 * DAY);
    const monitorId = await seedMonitor({ orgId, projectId, name: "Busy", changePaths: ["$.version"], historySince: new Date(startedAt.getTime() - DAY) });
    const incidentId = await seedIncident({ orgId, projectId, monitorId, startedAt });
    const change = [{ path: "$.version", previous: { found: true, text: "v1" }, current: { found: true, text: "v2" } }];
    await db.repo.recordFieldChange(orgId, projectId, monitorId, startedAt, 1, change);
    await db.query(`insert into field_change_event (organization_id, project_id, monitor_id, changed_at, generation, changes)
      select $1, $2, $3, now() - interval '1 day', n, $4::jsonb from generate_series(2, $5::int) n`,
      [orgId, projectId, monitorId, JSON.stringify(change), FIELD_CHANGE_HISTORY_MAX_PER_MONITOR]);
    await db.repo.recordFieldChange(orgId, projectId, monitorId, new Date(), FIELD_CHANGE_HISTORY_MAX_PER_MONITOR + 1, change);
    const result = await investigateIncident(db.repo, orgId, incidentId, null);
    expect(result?.sources.fieldChanges).toMatchObject({ status: "missing", count: 0, complete: false });
    await db.query("delete from organization where id=$1", [orgId]);
    await db.query('delete from "user" where email=$1', [user.email]);
  });

  it("filters provider evidence to the original window before limiting results", async () => {
    const user = await signedIn();
    const { orgId, projectId } = user;
    const startedAt = new Date(Date.now() - 2 * DAY);
    const incidentId = await seedIncident({ orgId, projectId, startedAt });
    const event = { id: "in-window", at: startedAt.toISOString(), provider: "test", level: "degraded" as const };
    const outside = Array.from({ length: INVESTIGATION_LIMITS.providerStatus }, (_, i) => ({
      ...event, id: String(i), at: new Date(startedAt.getTime() + (i % 2 ? DAY : -DAY)).toISOString(),
    }));
    const result = await investigateIncident(db.repo, orgId, incidentId, null, {
      providerStatus: { events: [...outside, { ...event, at: "invalid" }, event] },
    });
    expect(result?.sources.providerStatus).toMatchObject({ status: "available", count: 1, truncated: false });
    expect(result?.items.map(i => i.id)).toEqual(["provider:in-window"]);
    await db.query("delete from organization where id=$1", [orgId]);
    await db.query('delete from "user" where email=$1', [user.email]);
  });

  it("bounds every evidence source and reports truncation", async () => {
    const user = await signedIn();
    const T = new Date(Date.now() - 3 * DAY);
    const httpMonitor = await seedMonitor({
      orgId: user.orgId, projectId: user.projectId, name: "Bounded HTTP", changePaths: ["$.version"],
      historySince: new Date(T.getTime() - 30 * 60_000), created: new Date(T.getTime() - DAY),
    });
    const mcpMonitor = await seedMonitor({
      orgId: user.orgId, projectId: user.projectId, name: "Bounded MCP", type: "mcp", mcp: true, created: new Date(T.getTime() - DAY),
    });
    const serverId = crypto.randomUUID();
    await db.query(`insert into server (id, organization_id, project_id, monitor_id, machine_id, name, created_at)
      values ($1, $2, $3, $4, $5, 'bounded-host', $6)`, [serverId, user.orgId, user.projectId, httpMonitor, `machine-${serverId}`, new Date(T.getTime() - DAY).toISOString()]);
    await db.query(`insert into field_change_event (organization_id, project_id, monitor_id, changed_at, generation, changes)
      select $1, $2, $3, $4::timestamptz + (n || ' seconds')::interval, n,
        '[{"path":"$.version","previous":{"found":true,"text":"v1"},"current":{"found":true,"text":"v2"}}]'::jsonb
      from generate_series(1, 55) n`, [user.orgId, user.projectId, httpMonitor, new Date(T.getTime() - 10 * 60_000).toISOString()]);
    await db.query(`insert into server_metric (server_id, ts, cpu, mem_used)
      select $1, $2::timestamptz + (n || ' seconds')::interval, 50, 1000000
      from generate_series(1, 130) n`, [serverId, new Date(T.getTime() - 10 * 60_000).toISOString()]);
    for (let i = 0; i < 55; i++) {
      await seedCheck({ monitorId: mcpMonitor, at: new Date(T.getTime() - 10 * 60_000 + i * 1000), ok: true, mcp: {
        id: crypto.randomUUID(), schemaHash: "b".repeat(64), checkedAt: new Date(T.getTime() - 10 * 60_000 + i * 1000).toISOString(),
        stage: "schema", timings: {}, changes: ["Tool create: /v type changed"], drift: [{ severity: "breaking", kind: "type", tool: "create", path: "/v", message: "/v: type changed" }],
        protocolVersion: "2025-06-18", transport: "streamable-http",
      } });
    }
    for (let i = 0; i < 25; i++) {
      await seedIncident({ orgId: user.orgId, projectId: user.projectId, number: i + 2, title: `Related ${i}`, status: "resolved", severity: "minor", startedAt: new Date(T.getTime() - (i + 1) * 60_000), resolvedAt: new Date(T.getTime() - (i + 1) * 30_000) });
    }
    const httpIncident = await seedIncident({ orgId: user.orgId, projectId: user.projectId, monitorId: httpMonitor, number: 1, title: "Bounded HTTP incident", startedAt: T });
    const mcpIncident = await seedIncident({ orgId: user.orgId, projectId: user.projectId, monitorId: mcpMonitor, number: 27, title: "Bounded MCP incident", startedAt: T });

    const httpInv = (await user.call("GET", `/incidents/${httpIncident}/investigation`)).body;
    expect(httpInv.truncated).toBe(true);
    expect(httpInv.sources).toMatchObject({
      fieldChanges: { status: "available", count: 50, truncated: true },
      relatedIncidents: { status: "available", count: 20, truncated: true },
      serverReadings: { status: "available", count: 120, truncated: true },
    });
    expect(httpInv.items.filter((i: any) => i.source === "fieldChanges")).toHaveLength(50);
    expect(httpInv.items.filter((i: any) => i.source === "relatedIncidents")).toHaveLength(20);
    expect(httpInv.items.filter((i: any) => i.source === "serverReadings")).toHaveLength(120);
    expect(httpInv.items).toHaveLength(190);

    const mcpInv = (await user.call("GET", `/incidents/${mcpIncident}/investigation`)).body;
    expect(mcpInv.truncated).toBe(true);
    expect(mcpInv.sources.mcpContract).toMatchObject({ status: "available", count: 50, truncated: true });
    expect(mcpInv.items.filter((i: any) => i.source === "mcpContract")).toHaveLength(50);

    await db.query("delete from organization where id=$1", [user.orgId]);
    await db.query('delete from "user" where email=$1', [user.email]);
  });

  it("withholds MCP contract changes from a plain member, and keeps the rest", async () => {
    const owner = await signedIn();
    const member = await signedIn();
    const T = new Date(Date.now() - DAY);
    const mcpMonitor = await seedMonitor({ orgId: owner.orgId, projectId: owner.projectId, name: "Private contract", type: "mcp", mcp: true });
    await seedCheck({ monitorId: mcpMonitor, at: T, ok: false, error: "The tool contract changed", mcp: {
      id: crypto.randomUUID(), schemaHash: "c".repeat(64), checkedAt: T.toISOString(), stage: "schema", timings: {},
      changes: ["Tool internal_refund: /v type changed"], drift: [], protocolVersion: "2025-06-18", transport: "streamable-http",
    } });
    const incidentId = await seedIncident({ orgId: owner.orgId, projectId: owner.projectId, monitorId: mcpMonitor, startedAt: T });
    const [{ id: memberId }] = await db.query<{ id: string }>('select id from "user" where email=$1', [member.email]);
    await db.query("insert into member (id, organization_id, user_id, role, created_at) values ($1, $2, $3, 'member', now())", [crypto.randomUUID(), owner.orgId, memberId]);

    const path = `/incidents/${incidentId}/investigation`;
    const asOwner = await owner.call("GET", path);
    expect(asOwner.body.sources.mcpContract).toMatchObject({ status: "available", count: 1 });
    expect(JSON.stringify(asOwner.body)).toContain("internal_refund");

    const active = await member.call("POST", "/auth/organization/set-active", { organizationId: owner.orgId });
    expect(active.status).toBe(200);
    const cookie = active.raw.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") || member.cookie;
    const asMember = await member.call("GET", path, undefined, { cookie });
    expect(asMember.status).toBe(200);
    expect(asMember.body.sources.mcpContract).toEqual({ status: "missing", complete: false, truncated: false, count: 0, reason: "not_authorized" });
    expect(asMember.body.sources.checks).toMatchObject({ status: "available", count: 1 });
    expect(JSON.stringify(asMember.body)).not.toContain("internal_refund");

    // left out by a caller, the permission is refused, not assumed
    const unstated = await investigateIncident(db.repo, owner.orgId, incidentId, null);
    expect(unstated?.sources.mcpContract).toMatchObject({ status: "missing", reason: "not_authorized" });
    for (const u of [owner, member]) {
      await db.query("delete from organization where id=$1", [u.orgId]);
      await db.query('delete from "user" where email=$1', [u.email]);
    }
  });

  it("keeps the evidence closest to the first failure when a source has more than fits", async () => {
    const { orgId, projectId, email } = await signedIn();
    const T = new Date(Date.now() - DAY);
    const monitorId = await seedMonitor({ orgId, projectId, name: "Busy API", changePaths: ["$.version"], historySince: new Date(T.getTime() - DAY) });
    const serverId = crypto.randomUUID();
    await db.query(`insert into server (id, organization_id, project_id, monitor_id, machine_id, name, created_at)
      values ($1, $2, $3, $4, $5, 'busy-host', $6)`, [serverId, orgId, projectId, monitorId, `machine-${serverId}`, new Date(T.getTime() - DAY).toISOString()]);
    // every 5 seconds for the 15 minutes before the failure: more than any limit, all of it older than the failure
    await db.query(`insert into check_result (id, monitor_id, region, ok, checked_at)
      select gen_random_uuid(), $1, 'auto', true, $2::timestamptz - (n * 5 || ' seconds')::interval from generate_series(1, 170) n`, [monitorId, T.toISOString()]);
    await db.query(`insert into server_metric (server_id, ts, cpu, mem_used)
      select $1, $2::timestamptz - (n * 5 || ' seconds')::interval, 10, 1 from generate_series(1, 170) n`, [serverId, T.toISOString()]);
    await db.query(`insert into field_change_event (organization_id, project_id, monitor_id, changed_at, generation, changes)
      select $1, $2, $3, $4::timestamptz - (n * 5 || ' seconds')::interval, n,
        '[{"path":"$.version","previous":{"found":true,"text":"v1"},"current":{"found":true,"text":"v2"}}]'::jsonb
      from generate_series(1, 170) n`, [orgId, projectId, monitorId, T.toISOString()]);
    const failure = await seedCheck({ monitorId, at: T, ok: false, statusCode: 503 });
    await db.query("insert into server_metric (server_id, ts, cpu, mem_used) values ($1, $2, 99, 1)", [serverId, T.toISOString()]);
    const incidentId = await seedIncident({ orgId, projectId, monitorId, startedAt: T });

    const result = await investigateIncident(db.repo, orgId, incidentId, null);
    const of = (source: string) => result!.items.filter((i) => i.source === source);
    expect(result!.sources.checks).toMatchObject({ count: INVESTIGATION_LIMITS.checks, truncated: true });
    expect(of("checks").at(-1)).toMatchObject({ id: `check:${failure}`, ok: false });
    expect(of("serverReadings").at(-1)).toMatchObject({ at: T.toISOString(), reading: { cpu: 99 } });
    expect(of("fieldChanges").at(-1)!.at).toBe(new Date(T.getTime() - 5000).toISOString());
    const times = result!.items.map((i) => Date.parse(i.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    await db.query("delete from organization where id=$1", [orgId]);
    await db.query('delete from "user" where email=$1', [email]);
  });
});
