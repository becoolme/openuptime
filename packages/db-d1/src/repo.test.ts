import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { testDatabase } from "./test-db";
import { schema as s, migrate, openDatabase } from "./index";
import { recurrenceStarts } from "./maintenance";
import type { McpObservation, NewMcpAlertTask } from "@openuptime/repo";

let test: Awaited<ReturnType<typeof testDatabase>>;
const org = "d1-test";
let projectId: string;
beforeAll(async () => {
  test = await testDatabase();
  await test.db.insert(s.organization).values({ id: org, name: "Test", slug: org, createdAt: new Date() });
  projectId = await test.repo.resolveProject(org);
}, 30000);
afterAll(async () => { await test?.close(); });
const monitor = (name: string, type: "http" | "mcp" | "heartbeat" = "http") => test.db.insert(s.monitor).values({ organizationId: org, projectId, name, type, target: "https://1.1.1.1/", mcpConfig: type === "mcp" ? { requiredTools: [], schemaCheck: true, toolCall: null } : null }).returning().then(r => r[0]);

describe("D1 storage", () => {
  it("applies migrations once", async () => {
    expect(await migrate(test.binding)).toEqual([]);
  });
  it("creates a personal workspace whole or not at all, with an email channel for a verified owner", async () => {
    const person = async (id: string, emailVerified: boolean) => { await test.db.insert(s.user).values({ id, name: "T", email: `${id}@example.test`, emailVerified }); };
    const channels = (id: string) => test.db.select().from(s.alertChannel).where(eq(s.alertChannel.organizationId, id));
    await expect(test.repo.createPersonalWorkspace({ id: "no-owner", name: "W", slug: "no-owner", ownerId: "missing" })).rejects.toThrow();
    expect(await test.db.select().from(s.organization).where(eq(s.organization.id, "no-owner"))).toHaveLength(0);
    expect(await test.db.select().from(s.project).where(eq(s.project.organizationId, "no-owner"))).toHaveLength(0);
    await person("verified", true); await person("unverified", false);
    await test.repo.createPersonalWorkspace({ id: "ws-verified", name: "W", slug: "ws-verified", ownerId: "verified" });
    const list = await channels("ws-verified");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ type: "email", projectId: null, enabled: true, autoEnable: true, config: { to: "verified@example.test" } });
    await test.repo.createPersonalWorkspace({ id: "ws-unverified", name: "W", slug: "ws-unverified", ownerId: "unverified" });
    expect(await channels("ws-unverified")).toHaveLength(0);
    await test.db.update(s.user).set({ emailVerified: true }).where(eq(s.user.id, "unverified"));
    expect(await test.repo.addDefaultEmailChannels({ ownerId: "unverified" })).toBe(1);
    expect(await test.repo.addDefaultEmailChannels({ ownerId: "unverified" })).toBe(0);
    const data = await test.repo.exportAccount("verified") as { workspaces: { id: string; channels: { enabled: unknown }[] }[] };
    expect(data.workspaces.find((w) => w.id === "ws-verified")!.channels[0].enabled).toBe(true);
  });
  it("keeps incident counts and alert channels inside their project", async () => {
    const id = "two-projects"; await test.db.insert(s.organization).values({ id, name: id, slug: id, createdAt: new Date() });
    const [a, b] = await test.db.insert(s.project).values([{ organizationId: id, name: "A" }, { organizationId: id, name: "B" }]).returning();
    await test.db.insert(s.incident).values({ organizationId: id, projectId: a.id, monitorId: null, title: "Manual", number: 1 });
    expect((await test.repo.counts(id, a.id)).incidents).toBe(1);
    expect((await test.repo.counts(id, b.id)).incidents).toBe(0);
    const [other] = await test.db.insert(s.alertChannel).values({ organizationId: id, projectId: b.id, type: "webhook", name: "B", config: { url: "https://example.com/h" } }).returning();
    expect(await test.repo.channelsToAlert(id, { channelIds: [other.id], projectId: a.id })).toEqual([]);
    expect(await test.repo.channelsToAlert(id, { channelIds: [other.id], projectId: b.id })).toHaveLength(1);
  });
  it("creates one default project under concurrent first requests", async () => {
    const id = "first-use"; await test.db.insert(s.organization).values({ id, name: id, slug: id, createdAt: new Date() });
    const ids = await Promise.all(Array.from({ length: 6 }, () => test.repo.resolveProject(id)));
    expect(new Set(ids).size).toBe(1);
  });
  it("decodes dates, JSON and booleans and claims due checks only once", async () => {
    const m = await monitor("claim");
    const claims = await Promise.all([test.repo.claimDue(100), test.repo.claimDue(100), test.repo.claimDue(100)]);
    const rows = claims.flat().filter(row => row.id === m.id);
    expect(rows).toHaveLength(1); expect(rows[0].nextCheckAt).toBeInstanceOf(Date);
    expect(rows[0].regions).toEqual(["auto"]); expect(rows[0].paused).toBe(false);
    const starts = await Promise.all([test.repo.beginRuns([{ id: m.id, token: rows[0].nextCheckAt, generation: rows[0].runGeneration }]), test.repo.beginRuns([{ id: m.id, token: rows[0].nextCheckAt, generation: rows[0].runGeneration }])]);
    expect(starts.flat()).toEqual([m.id]);
  });
  it("stores raw checks and hourly, daily and region totals atomically", async () => {
    const m = await monitor("rollups");
    await test.repo.recordCheck({ monitorId: m.id, ok: true, latencyMs: 100 });
    await test.repo.recordRegionResults(m.id, [{ region: "east", ok: true, latencyMs: 200 }, { region: "west", ok: false, latencyMs: 50 }], { ok: false, latencyMs: 200 });
    const [{ total, ok }] = await test.db.select().from(s.checkRollup).where(eq(s.checkRollup.monitorId, m.id));
    expect({ total, ok }).toEqual({ total: 2, ok: 1 });
    expect((await test.db.select().from(s.checkDailyRollup).where(eq(s.checkDailyRollup.monitorId, m.id)))[0].total).toBe(2);
    const detail = (await test.repo.monitorDetail(org, m.id, null))!;
    expect(detail.results).toHaveLength(3); expect(detail.stats.p95).toBe(190);
    expect(detail.regionStats.find(r => r.region === "west")?.avgLatency24h).toBeNull();
  });
  it("stores numeric metric readings per region and drops state when the configuration changes", async () => {
    const m = await monitor("metrics");
    await test.repo.updateMonitor(org, m.id, null, { metrics: [{ path: "$.depth", name: "Depth", above: { threshold: 10, consecutive: 1, recovery: 1 } }] });
    await test.repo.recordCheck({ monitorId: m.id, ok: true, metrics: { "$.depth": 0 } });
    await test.repo.recordRegionResults(m.id, [{ region: "east", ok: true, metricValues: { "$.depth": 12 } }, { region: "west", ok: true, metricValues: { "$.depth": null } }], { ok: true });
    const history = (await test.repo.metricHistory(org, m.id, null, { days: 1 }))!;
    expect(history.points.map(point => ({ region: point.region, value: point.values?.["$.depth"] })).sort((a, b) => a.region.localeCompare(b.region))).toEqual([
      { region: "auto", value: 0 }, { region: "east", value: 12 }, { region: "west", value: null },
    ]);
    const key = JSON.stringify(["$.depth", "east", "above"]);
    await test.db.update(s.monitor).set({ metricStates: { [key]: { breached: 1, clear: 0, active: true, rule: { threshold: 10, consecutive: 1, recovery: 1 } } } }).where(eq(s.monitor.id, m.id));
    expect((await test.repo.updateMonitor(org, m.id, null, { metrics: [{ path: "$.other", name: "Other" }] }))?.metricStates).toBeNull();
  });
  it("numbers incidents uniquely and commits first updates with them", async () => {
    const m = await monitor("incidents");
    const input = { organizationId: org, monitorId: m.id, title: "Down", auto: true };
    const result = await Promise.all([test.repo.openAutoIncident(input, { status: "investigating", body: "Failed" }), test.repo.openAutoIncident(input, { status: "investigating", body: "Failed" })]);
    const created = result.filter(Boolean); expect(created).toHaveLength(1);
    expect((await test.repo.incidentDetail(org, created[0]!.id, null))?.updates).toHaveLength(1);
    expect(await test.repo.resolveIncident(created[0]!.id, "Recovered")).toBe(true);
    expect(await test.repo.resolveIncident(created[0]!.id, "Again")).toBe(false);
    const next = await test.repo.openAutoIncident(input, { status: "investigating", body: "New failure" });
    expect(next!.number).toBe(created[0]!.number! + 1);
  });
  it("compresses continuous coverage while retaining gaps, pauses and config fences", async () => {
    const m = await monitor("coverage");
    for (let i = 0; i < 5; i++) expect(await test.repo.recordObservation(m, { ok: true })).toBe(true);
    let observations = await test.db.select().from(s.monitorObservation).where(eq(s.monitorObservation.monitorId, m.id));
    expect(observations).toHaveLength(1);
    await test.db.update(s.monitorObservation).set({ validUntil: new Date(Date.now() - 10000) }).where(eq(s.monitorObservation.id, observations[0].id));
    expect(await test.repo.recordObservation(m, { ok: true })).toBe(true);
    expect(await test.repo.recordObservation(m, { ok: false })).toBe(true);
    const paused = await test.repo.updateMonitor(org, m.id, null, { paused: true, status: "paused" });
    expect(paused?.paused).toBe(true); expect(await test.repo.recordObservation(m, { ok: true })).toBe(false);
    observations = await test.db.select().from(s.monitorObservation).where(eq(s.monitorObservation.monitorId, m.id));
    expect(observations).toHaveLength(4);
    const coverage = await test.repo.timeCoverage(org, m.id, null, 7);
    expect(coverage?.totalMs).toBe(7 * 86400000);
    expect(Object.values(coverage!.states).reduce((a, b) => a + b)).toBe(coverage!.totalMs);
    expect(await test.repo.timeCoverage(org, m.id, [], 7)).toBeNull();
  });
  it("keeps the latest heartbeat ping ahead of an old missed-check result", async () => {
    const m = await monitor("heartbeat", "heartbeat");
    const ping = await test.repo.recordHeartbeatObservation(m);
    expect(ping?.status).toBe("up"); expect(await test.repo.recordObservation(m, { ok: false })).toBe(false);
  });
  it("expects the next heartbeat after the interval plus grace period", async () => {
    const [m] = await test.db.insert(s.monitor).values({ organizationId: org, projectId, name: "hourly heartbeat", type: "heartbeat", target: "https://1.1.1.1/", intervalSec: 3600, graceSec: 60 }).returning();
    const before = Date.now();
    const row = await test.repo.recordHeartbeatObservation(m);
    const wait = +row!.nextCheckAt! - before;
    expect(wait).toBeGreaterThanOrEqual(3660 * 1000 - 1000); expect(wait).toBeLessThanOrEqual(3660 * 1000 + 1000);
  });
  it("shares rate limits and RDAP cache fills across callers", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => test.repo.withinLimit("test", 3, 60)));
    expect(results.filter(Boolean)).toHaveLength(3);
    let fills = 0;
    const load = async () => { fills++; await new Promise(resolve => setTimeout(resolve, 30)); return { value: { date: "2030-01-01" }, expiresAt: new Date(Date.now() + 60000) }; };
    const cache = await Promise.all([test.repo.cachedRdap("test", load), test.repo.cachedRdap("test", load)]);
    expect(fills).toBe(1); expect(cache[0].value).toEqual(cache[1].value);
  });
  it("supports indexed lists, status boards and subscriptions", async () => {
    const m = await monitor("status"); await test.repo.recordCheck({ monitorId: m.id, ok: true, latencyMs: 50 });
    const page = await test.repo.createStatusPage(org, projectId, { title: "Status", slug: "test-status" });
    if (!page) throw new Error("expected a new page");
    await test.repo.setPageComponents(page.id, org, [{ monitorId: m.id, groupName: "API" }], null);
    const board = await test.repo.statusBoard(page);
    expect(board.components[0].name).toBe("status"); expect(board.components[0].days).toHaveLength(1);
    expect((await test.repo.listMonitors(org, projectId)).find(row => row.id === m.id)?.spark).toEqual([50]);
    const sub = await test.repo.addSubscriber({ pageId: page.id, email: "fixture@example.test", token: "subscription-fixture", locale: "en", monitorIds: [m.id] });
    expect(sub.created).toBe(true); expect(await test.repo.confirmSubscriber(sub.token)).toBe(page.slug);
    expect(await test.repo.subscribersFor(org, m.id)).toHaveLength(1);
  });
  it("preserves calendar times through DST gaps and overlaps", () => {
    expect(recurrenceStarts(new Date("2027-03-13T07:30:00Z"), "2027-03-15T07:30:00Z", "America/Toronto", "daily").map(t => new Date(t).toISOString()))
      .toEqual(["2027-03-13T07:30:00.000Z", "2027-03-14T07:30:00.000Z", "2027-03-15T06:30:00.000Z"]);
    expect(recurrenceStarts(new Date("2027-11-06T05:30:00Z"), "2027-11-08T06:30:00Z", "America/Toronto", "daily").map(t => new Date(t).toISOString()))
      .toEqual(["2027-11-06T05:30:00.000Z", "2027-11-07T06:30:00.000Z", "2027-11-08T06:30:00.000Z"]);
  });
});

const observation: McpObservation = { stage: "complete", tools: [], changes: [], timings: { total: 100 }, toolsComplete: true } as McpObservation;
describe("D1 MCP atomic results", () => {
  it("rolls back the whole result and outbox if evaluation throws", async () => {
    const m = await monitor("mcp-rollback", "mcp");
    await expect(test.repo.withMcpResult(m, async tx => {
      expect(await tx.acceptMcpObservation(m, observation, { ok: true })).toBe(true);
      await tx.setMonitorState(m.id, { status: "down" });
      await tx.openAutoIncident({ organizationId: org, monitorId: m.id, title: "Down", auto: true }, { status: "investigating", body: "Failed" });
      await tx.recordCheck({ monitorId: m.id, ok: false });
      throw new Error("evaluation failed");
    })).rejects.toThrow("evaluation failed");
    const saved = await test.repo.getMonitor(org, m.id, null);
    expect(saved?.status).toBe("pending"); expect(saved?.mcpObservation).toBeNull(); expect(await test.repo.hasOpenIncident(m.id, false)).toBe(false);
    expect((await test.repo.monitorDetail(org, m.id, null))!.results).toHaveLength(0);
  });
  it("commits the observation, state, incident and recipient tasks together and fences duplicate claims", async () => {
    const m = await monitor("mcp-commit", "mcp");
    const channel = await test.repo.createChannel(org, projectId, { name: "Test", type: "webhook", config: { url: "https://1.1.1.1/" }, enabled: true });
    let task: NewMcpAlertTask;
    await test.repo.withMcpResult(m, async tx => {
      await tx.acceptMcpObservation(m, observation, { ok: false });
      const saved = await tx.getMonitor(org, m.id, null); expect(saved?.mcpObservation?.id).toBeTruthy();
      await tx.recordObservation(m, { ok: false }); await tx.recordCheck({ monitorId: m.id, ok: false, mcp: { stage: observation.stage, timings: observation.timings, changes: observation.changes, id: saved!.mcpObservation!.id } });
      const incident = await tx.openAutoIncident({ organizationId: org, monitorId: m.id, title: "MCP down", auto: true }, { status: "investigating", body: "Failed" });
      await tx.setMonitorState(m.id, { status: "down" });
      task = { eventKey: "one-observation", organizationId: org, monitorId: m.id, recipient: `channel:${channel.id}`, channelId: channel.id,
        event: { kind: "incident.opened", monitor: { id: m.id, projectId, name: m.name, target: m.target, type: "mcp" }, incident: { id: incident!.id, title: incident!.title } } };
      await tx.enqueueMcpAlerts([task, task]);
    });
    expect((await test.repo.getMonitor(org, m.id, null))?.status).toBe("down");
    expect(await test.repo.hasOpenIncident(m.id, false)).toBe(true);
    const claims = (await Promise.all([test.repo.claimMcpAlerts(10, m.id), test.repo.claimMcpAlerts(10, m.id)])).flat();
    expect(claims).toHaveLength(1);
    expect(await test.repo.finishMcpAlert(claims[0].id, "wrong-token", { status: "sent" })).toBe(false);
    expect(await test.repo.finishMcpAlert(claims[0].id, claims[0].leaseToken, { status: "sent" })).toBe(true);
    expect((await test.db.select().from(s.alertDelivery).where(eq(s.alertDelivery.id, claims[0].deliveryId)))[0].status).toBe("sent");
    expect(await test.repo.claimMcpAlerts(10, m.id)).toHaveLength(0);
    expect((await test.repo.mcpHistory(org, m.id, null))?.results).toHaveLength(1);
  });
  it("rejects a result edited while evaluation was in flight", async () => {
    const m = await monitor("mcp-stale", "mcp");
    const result = await test.repo.withMcpResult(m, async tx => {
      await tx.setMonitorState(m.id, { status: "down" });
      await test.repo.updateMonitor(org, m.id, null, { target: "https://1.0.0.1/mcp" });
      return "stale";
    });
    expect(result).toBeNull(); expect((await test.repo.getMonitor(org, m.id, null))?.status).toBe("pending");
  });
  it("supports parameter reuse and preserves SQL literals", async () => {
    const database = openDatabase(test.binding);
    expect(await database.query("select $2 as second, $1 as first, $2 as again, '$1' as literal", [1, 2])).toEqual([{ second: 2, first: 1, again: 2, literal: "$1" }]);
  });
});

describe("D1 lifecycle paths", () => {
  it("preserves recovery thresholds and closes incidents only after enough successes", async () => {
    const m = await monitor("recovery");
    await test.db.update(s.monitor).set({ status: "down", recoveryThreshold: 2 }).where(eq(s.monitor.id, m.id));
    await test.repo.openAutoIncident({ organizationId: org, monitorId: m.id, title: "Down", auto: true }, { status: "investigating", body: "Failure" });
    expect(await test.repo.completeRecovery(m, "up", 0)).toBeNull();
    expect(await test.repo.recordRecoveryProgress(m, true)).toEqual({ successes: 1, ready: false });
    expect(await test.repo.completeRecovery(m, "up", 0)).toBeNull();
    expect(await test.repo.recordRecoveryProgress(m, false)).toEqual({ successes: 0, ready: false });
    await test.repo.recordRecoveryProgress(m, true); await test.repo.recordRecoveryProgress(m, true);
    expect(await test.repo.completeRecovery(m, "up", 0)).toHaveLength(1);
    expect(await test.repo.hasOpenIncident(m.id, false)).toBe(false);
  });
  it("supports preview, deduplication, atomic import limits and batches over 100 monitors", async () => {
    const original = await monitor("import template");
    const { id: _id, ...input } = original;
    const imports = [{ source: "test", sourceId: "one", input: { ...input, name: "Imported" } }];
    const preview = await test.repo.importMonitors(org, projectId, imports, { preview: true, maxActive: null });
    expect(preview.rows[0].status).toBe("ready");
    const created = await test.repo.importMonitors(org, projectId, imports, { preview: false, maxActive: null });
    expect(created.rows[0].status).toBe("created");
    expect((await test.repo.importMonitors(org, projectId, imports, { preview: false, maxActive: null })).rows[0].status).toBe("duplicate");
    const blocked = await test.repo.importMonitors(org, projectId, [{ ...imports[0], sourceId: "limited" }], { preview: false, maxActive: 0 });
    expect(blocked.limit?.requested).toBe(1);
    await test.repo.importMonitors(org, projectId, Array.from({ length: 110 }, (_, i) => ({ ...imports[0], sourceId: `bulk-${i}`, input: { ...input, name: `bulk-${i}` } })), { preview: false, maxActive: null });
    expect((await test.repo.listMonitors(org, projectId)).filter(m => m.name.startsWith("bulk-"))).toHaveLength(110);
  });
  it("keeps project scopes and maintenance reminders isolated", async () => {
    const m = await monitor("maintenance");
    const other = await test.repo.createProject(org, "Other");
    expect(await test.repo.getMonitor(org, m.id, [other.id])).toBeNull();
    expect(await test.repo.updateMonitor(org, m.id, [other.id], { name: "forbidden" })).toBeNull();
    const page = await test.repo.createStatusPage(org, projectId, { title: "Maintenance", slug: "maintenance-status" });
    if (!page) throw new Error("expected a new page");
    await test.repo.setPageComponents(page.id, org, [{ monitorId: m.id, groupName: "" }], null);
    const sub = await test.repo.addSubscriber({ pageId: page.id, email: "maintenance@example.test", token: "maintenance-sub", locale: "en", monitorIds: [m.id] });
    await test.repo.confirmSubscriber(sub.token);
    const w = await test.repo.createMaintenance(org, projectId, { name: "Upcoming", startsAt: new Date(Date.now() + 3600000), endsAt: new Date(Date.now() + 7200000), monitorIds: [m.id] });
    expect((await test.repo.pageMaintenance(page, { limit: 10 })).some(row => row.id === w.id)).toBe(true);
    const claimed = (await Promise.all([test.repo.claimMaintenanceReminders(100), test.repo.claimMaintenanceReminders(100)])).flat().filter(r => r.window.id === w.id && r.page.id === page.id);
    expect(claimed).toHaveLength(1); expect(claimed[0].subscribers[0].email).toBe("maintenance@example.test");
    await test.repo.releaseMaintenanceReminder(w.id, page.id);
    expect((await test.repo.claimMaintenanceReminders(100)).some(r => r.window.id === w.id && r.page.id === page.id)).toBe(true);
  });
  it("preserves auth revocation and raw database placeholders", async () => {
    await test.db.insert(s.user).values({ id: "revoke-fixture", name: "Fixture", email: "revoke@example.test", emailVerified: true, twoFactorEnabled: true });
    const database = openDatabase(test.binding);
    await database.query('update "user" set two_factor_enabled = false where id = $1', ["revoke-fixture"]);
    expect((await test.repo.userProfile("revoke-fixture"))?.twoFactorEnabled).toBe(false);
  });
  it("cleans expired data in ranges and preserves the last coverage predecessor", async () => {
    const m = await monitor("purge"); const at = Date.now() - 100 * 86400000;
    await test.db.insert(s.checkResult).values({ monitorId: m.id, ok: false, checkedAt: new Date(at) });
    await test.db.insert(s.monitorObservation).values([{ monitorId: m.id, state: "paused", revision: 0, observedAt: new Date(at) }, { monitorId: m.id, state: "unknown", revision: 1, observedAt: new Date(at + 1000) }]);
    await test.repo.purgeExpired();
    expect((await test.repo.monitorDetail(org, m.id, null))!.results).toHaveLength(0);
    expect((await test.db.select().from(s.monitorObservation).where(eq(s.monitorObservation.monitorId, m.id))).map(o => o.state)).toEqual(["unknown"]);
  });
  it("resolves and annotates a deleted monitor's open incident", async () => {
    const m = await monitor("delete");
    const i = await test.repo.openAutoIncident({ organizationId: org, monitorId: m.id, title: "Down", auto: true }, { status: "investigating", body: "Failure" });
    await test.repo.deleteMonitor(org, m.id, null);
    expect(await test.repo.getMonitor(org, m.id, null)).toBeNull();
    const detail = await test.repo.incidentDetail(org, i!.id, null);
    expect(detail?.incident.status).toBe("resolved"); expect(detail?.updates.some(u => u.body === "The monitor was deleted.")).toBe(true);
    const update = detail!.updates.find(u => u.body === "The monitor was deleted.")!;
    expect(update.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it("deletes a server together with its monitor", async () => {
    const m = await monitor("server agent");
    const host = { hostname: "watched", os: "linux", platform: "linux", kernel: "fixture", arch: "arm64", cpuModel: "fixture", cores: 2, memTotal: 1000, swapTotal: 0, bootTime: null, agentVersion: "fixture" };
    const { server } = await test.repo.createServer(org, projectId, { machineId: "watched-machine", name: "Watched server", intervalSec: 60, monitorId: m.id, host });
    await test.repo.deleteMonitor(org, m.id, null);
    expect(await test.repo.server(org, projectId, server.id)).toBeNull();
  });
});

describe("D1 server metrics", () => {
  it("registers machines idempotently and queries metric buckets", async () => {
    const host = { hostname: "fixture", os: "linux", platform: "linux", kernel: "fixture", arch: "arm64", cpuModel: "fixture", cores: 2, memTotal: 1000, swapTotal: 0, bootTime: null, agentVersion: "fixture" };
    const input = { machineId: "fixture-machine", name: "Fixture server", intervalSec: 60, monitorId: null, host };
    const created = await test.repo.createServer(org, projectId, input);
    expect(created.created).toBe(true); expect((await test.repo.createServer(org, projectId, input)).created).toBe(false);
    const snapshot = { reportId: "server-report-1", at: new Date().toISOString(), metrics: { cpu: 20, memUsed: 500, memCached: 50, swapUsed: 0, diskReadBps: 0, diskWriteBps: 0, netRxBps: 0, netTxBps: 0, load1: 1, load5: 1, load15: 1 }, disks: [], interfaces: [] };
    const store = () => test.repo.recordServerReport(created.server.id, host, snapshot, 200, 1000);
    expect(((await Promise.all([store(), store()])).map((r) => r.stored)).sort()).toEqual([false, true]);
    expect(await test.db.select().from(s.serverMetric).where(eq(s.serverMetric.serverId, created.server.id))).toHaveLength(1);
    const metrics = await test.repo.serverMetrics(created.server.id, new Date(Date.now() - 60000), 60);
    expect(metrics).toHaveLength(1); expect(metrics[0].cpu).toBe(20); expect(metrics[0].t).toBeInstanceOf(Date);
    expect((await test.repo.serverCpuSeries([created.server.id], 5))[created.server.id]).toEqual([20]);
    const key = await test.repo.serverAgentKey(org, projectId);
    expect(await test.repo.serverAgentKeyOwner(key)).toEqual({ orgId: org, projectId });
    await test.repo.deleteServer(org, projectId, created.server.id);
    expect(await test.repo.server(org, projectId, created.server.id)).toBeNull();
  });
});

it("deduplicates concurrent imports at the active-monitor limit", async () => {
  const id = "import-race";
  await test.db.insert(s.organization).values({ id, name: id, slug: id, createdAt: new Date() });
  const p = await test.repo.resolveProject(id);
  const template = await monitor("race template"); const { id: _id, ...input } = template;
  const requests = Array.from({ length: 2 }, () => test.repo.importMonitors(id, p, [{ source: "race", sourceId: "one", input }], { preview: false, maxActive: 1 }));
  const results = await Promise.all(requests);
  expect(results.every(r => r.limit === null)).toBe(true);
  expect(results.flatMap(r => r.rows.map(r => r.status)).sort()).toEqual(["created", "duplicate"]);
  expect(new Set(results.map(r => r.rows[0].monitorId)).size).toBe(1);
});

it("serializes OAuth refreshes and rotates only the current token", async () => {
  const m = await monitor("oauth", "mcp");
  await test.db.update(s.monitor).set({ mcpConfig: { requiredTools: [], schemaCheck: true, toolCall: null,
    oauth: { mode: "refresh_token", issuer: "https://1.1.1.1/oauth", clientId: "fixture-client", refreshToken: "fixture-old" } } }).where(eq(s.monitor.id, m.id));
  const fresh = (await test.repo.getMonitor(org, m.id, null))!;
  let entered = 0;
  const callback = async (repo: typeof test.repo, current: typeof fresh) => {
    entered++; await new Promise(resolve => setTimeout(resolve, 50));
    return repo.rotateMcpRefreshToken(current, "fixture-old", "fixture-next");
  };
  const rotations = await Promise.all([test.repo.withMcpOAuth(fresh, callback), test.repo.withMcpOAuth(fresh, callback)]);
  expect(entered).toBe(1); expect(rotations.filter(Boolean)).toHaveLength(1);
  expect((await test.repo.getMonitor(org, m.id, null))?.mcpConfig?.oauth?.refreshToken).toBe("fixture-next");
  expect(await test.repo.rotateMcpRefreshToken(fresh, "fixture-old", "fixture-late")).toBe(false);
});

it("accepts only the reviewed MCP discovery and appends a configuration fence", async () => {
  const m = await monitor("baseline approval", "mcp");
  const seen = { ...observation, tools: [{ name: "lookup", inputSchema: { type: "object" } }], changes: ["Tool changed"] };
  expect(await test.repo.acceptMcpObservation(m, seen, { ok: false })).toBe(true);
  const saved = (await test.repo.getMonitor(org, m.id, null))!;
  const expected = { observationId: saved.mcpObservation!.id!, schemaHash: saved.mcpObservation!.schemaHash! };
  expect((await test.repo.acceptMcpBaseline(org, m.id, null, { ...expected, schemaHash: "stale" })).status).toBe("stale");
  const result = await test.repo.acceptMcpBaseline(org, m.id, null, expected);
  expect(result.status).toBe("accepted");
  if (result.status === "accepted") expect(result.monitor.mcpBaseline).toEqual(seen.tools);
  expect((await test.db.select().from(s.monitorObservation).where(eq(s.monitorObservation.monitorId, m.id)))[0].state).toBe("unknown");
  expect(await test.repo.withMcpResult(m, async () => "old revision")).toBeNull();
});

it("commits a burst of MCP failures with unique project incident numbers", async () => {
  const id = "mcp-burst";
  await test.db.insert(s.organization).values({ id, name: id, slug: id, createdAt: new Date() });
  const project = await test.repo.createProject(id, "Burst");
  const monitors = [];
  for (let i = 0; i < 20; i++) monitors.push((await test.db.insert(s.monitor).values({ name: `Burst ${i}`, organizationId: id, projectId: project.id, type: "mcp", target: "https://1.1.1.1/mcp" }).returning())[0]);
  const incidents = await Promise.all(monitors.map(m => test.repo.withMcpResult(m, async tx => {
    await tx.setMonitorState(m.id, { status: "down" });
    return tx.openAutoIncident({ organizationId: id, monitorId: m.id, title: `${m.name} down`, auto: true }, { status: "investigating", body: "Failed" });
  })));
  expect(incidents.every(Boolean)).toBe(true);
  expect(incidents.map(i => i!.number).sort((a, b) => a! - b!)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
});

it("keeps project scopes and bulk ID filters within D1's 100-parameter limit", async () => {
  const ids = Array.from({ length: 110 }, () => crypto.randomUUID());
  await test.binding.batch(ids.map(id => test.binding.prepare("insert into project(id, organization_id, name) values (?, ?, ?)").bind(id, org, "Scope fixture")));
  const m = (await test.db.insert(s.monitor).values({ organizationId: org, projectId: ids[109], name: "Last scoped project", target: "https://1.1.1.1/" }).returning())[0];
  const binding = new Proxy(test.binding, { get(target, key) {
    if (key === "prepare") return (query: string) => new Proxy(target.prepare(query), { get(statement, key) {
      if (key === "bind") return (...values: unknown[]) => {
        if (values.length > 100) throw new Error("Too many D1 bound parameters");
        return statement.bind(...values);
      };
      const value = Reflect.get(statement, key); return typeof value === "function" ? value.bind(statement) : value;
    } });
    const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
  } });
  const { createDb, createRepo } = await import("./index"); const bounded = createRepo(createDb(binding));
  expect((await bounded.listMonitors(org, ids)).map(m => m.id)).toEqual([m.id]);
  expect((await bounded.projectOverview(org, ids)).some(p => p.id === ids[109] && p.monitors === 1)).toBe(true);
  expect((await bounded.getMonitor(org, m.id, ids))?.id).toBe(m.id);
  const page = await bounded.createStatusPage(org, ids[109], { title: "Scoped page", slug: "scoped-page" });
  if (!page) throw new Error("expected a new page");
  await bounded.setPageComponents(page.id, org, [{ monitorId: m.id }], ids);
  expect(await bounded.pageMaintenance(page, { limit: 10 })).toEqual([]);
});

it("exports the same timestamp and JSON shapes as the PostgreSQL provider", async () => {
  const uid = "export-shape-fixture"; const expires = new Date(Date.now() + 3600000);
  await test.db.insert(s.user).values({ id: uid, name: "Export", email: "export-fixture@example.test" });
  await test.db.insert(s.member).values({ id: "export-membership", organizationId: org, userId: uid, role: "owner", createdAt: new Date() });
  await test.db.insert(s.session).values({ id: "export-session", token: "fixture-export-session", userId: uid, expiresAt: expires, updatedAt: new Date() });
  const m = await monitor("export JSON");
  await test.db.update(s.monitor).set({ headers: { "X-Fixture": "one" }, tags: ["fixture"] }).where(eq(s.monitor.id, m.id));
  const exported = JSON.parse(JSON.stringify(await test.repo.exportAccount(uid)));
  expect(exported.sessions[0].expires_at).toBe(expires.toISOString());
  const saved = exported.workspaces[0].monitors.find((value: { id: string }) => value.id === m.id);
  expect(saved.headers).toEqual({ "X-Fixture": "one" }); expect(saved.tags).toEqual(["fixture"]);
});

it("inherits workspace alert rules and stores browser subscription keys", async () => {
  const id = "defaults-browser";
  await test.db.insert(s.organization).values({ id, name: id, slug: id, createdAt: new Date() });
  const p = await test.repo.createProject(id, "Default rules");
  await test.repo.saveDefaultAlerting(id, { reminderIntervalMin: 5, reminderEmail: true, escalation: [], groupingMode: "off" as const, groupingTag: null, groupingUpdateMin: 5, groupingRepeatMin: null });
  expect(await test.repo.getProjectAlerting(id, p.id)).toEqual({ reminderIntervalMin: 5, reminderEmail: true, escalation: [], groupingMode: "off" as const, groupingTag: null, groupingUpdateMin: 5, groupingRepeatMin: null, custom: false });
  await test.repo.saveProjectAlerting(id, p.id, { reminderIntervalMin: 10, reminderEmail: false, escalation: [], groupingMode: "off" as const, groupingTag: null, groupingUpdateMin: 5, groupingRepeatMin: null });
  expect((await test.repo.getProjectAlerting(id, p.id))?.custom).toBe(true);
  await test.repo.saveProjectAlerting(id, p.id, { reminderIntervalMin: null, reminderEmail: false, escalation: [], groupingMode: "off" as const, groupingTag: null, groupingUpdateMin: 5, groupingRepeatMin: null, custom: false });
  expect((await test.repo.getProjectAlerting(id, p.id))?.reminderIntervalMin).toBe(5);
  await test.db.insert(s.user).values({ id: "browser-fixture", name: "Browser", email: "browser@example.test", emailVerified: true });
  const device = await test.repo.upsertPushDevice("browser-fixture", { platform: "web", token: "https://push.example.test/fixture", environment: "production", p256dh: "fixture-public-key", auth: "fixture-auth" });
  expect(device.p256dh).toBe("fixture-public-key"); expect(device.auth).toBe("fixture-auth");
  await test.db.insert(s.member).values({ id: "browser-member", userId: "browser-fixture", organizationId: id, role: "owner", createdAt: new Date() });
  expect(await test.repo.addDefaultEmailChannels({ orgId: id })).toBe(1);
  expect(await test.repo.addDefaultEmailChannels({ orgId: id })).toBe(0);
});

it("reverses false alarms in raw checks and every summary", async () => {
  const m = await monitor("false-alarm");
  await test.repo.recordCheck({ monitorId: m.id, ok: false, latencyMs: 75 });
  const incident = await test.repo.createIncident({ organizationId: org, monitorId: m.id, title: "False alarm" }, { status: "investigating", body: "Investigating" });
  await test.repo.resolveIncident(incident.id, "Resolved");
  const marked = await test.repo.markIncidentFalseAlarm(org, incident.id, "revoke-fixture", "Fixture correction");
  expect(marked.ok).toBe(true); if (marked.ok) expect(marked.checks).toBe(1);
  for (const table of [s.checkRollup, s.checkDailyRollup, s.checkRegionRollup]) expect((await test.db.select().from(table).where(eq(table.monitorId, m.id)))[0].ok).toBe(1);
  expect((await test.repo.monitorDetail(org, m.id, null))!.results[0].ok).toBe(true);
  const cleared = await test.repo.clearIncidentFalseAlarm(org, incident.id);
  expect(cleared.ok).toBe(true); if (cleared.ok) expect(cleared.checks).toBe(1);
  for (const table of [s.checkRollup, s.checkDailyRollup, s.checkRegionRollup]) expect((await test.db.select().from(table).where(eq(table.monitorId, m.id)))[0].ok).toBe(0);
  expect((await test.repo.monitorDetail(org, m.id, null))!.results[0].ok).toBe(false);
});

describe("D1 scoped reads and atomic writes", () => {
  it("checks the caller's scope before reading details or changing a status page", async () => {
    const m = await monitor("restricted");
    const other = await test.repo.createProject(org, "Unrelated");
    const scope = [other.id];
    const page = await test.repo.createStatusPage(org, projectId, { title: "Restricted", slug: "restricted-test" });
    if (!page) throw new Error("expected a new page");
    expect(await test.repo.createStatusPage(org, projectId, { title: "Duplicate", slug: page.slug })).toBeNull();
    expect(await test.repo.monitorDetail(org, m.id, scope)).toBeNull();
    expect(await test.repo.setPageComponents(page.id, org, [{ monitorId: m.id }], [projectId])).toBe(true);
    expect(await test.repo.setPageComponents(page.id, org, [], scope)).toBe(false);
    expect(await test.repo.updateStatusPage(org, page.id, scope, { title: "Changed" })).toBe(false);
    expect(await test.repo.deleteStatusPage(org, page.id, scope)).toBe(false);
    expect(await test.repo.pageComponents(page.id)).toMatchObject([{ monitorId: m.id }]);
    const incident = await test.repo.createIncident({ organizationId: org, projectId, title: "Scoped incident" });
    expect(await test.repo.incidentDetail(org, incident.id, scope)).toBeNull();
    expect(await test.repo.incidentVisible("other-workspace", incident.id, null)).toBe(false);
  });

  it("grants the last slot once and refuses an over-limit resume", async () => {
    const id = "cap-race";
    await test.db.insert(s.organization).values({ id, name: id, slug: id, createdAt: new Date() });
    const p = await test.repo.resolveProject(id);
    const { id: _id, ...input } = await monitor("capacity");
    const create = () => test.repo.createMonitorWithinCap(id, p, input, 1);
    const rows = await Promise.all([create(), create()]);
    expect(rows.filter(r => "limit" in r)).toEqual([{ limit: { active: 1, max: 1 } }]);
    const paused = await test.repo.createMonitor(id, p, input);
    await test.repo.updateMonitor(id, paused.id, [p], { paused: true, status: "paused" });
    expect(await test.repo.updateMonitorWithinCap(id, paused.id, [p], { paused: false, status: "pending" }, 1))
      .toEqual({ limit: { active: 1, max: 1 } });
    expect((await test.repo.getMonitor(id, paused.id, null))?.paused).toBe(true);
  });

  it("replays the winning response and holds periodic work until failure or expiry", async () => {
    const input = { scope: "session-1", organizationId: org, method: "POST", path: "/monitors", key: "example", requestHash: "digest" };
    const claim = () => test.repo.claimIdempotencyKey(input);
    const both = await Promise.all([claim(), claim()]);
    const winner = both.find(v => v.claimed);
    if (!winner) throw new Error("missing winner");
    expect(both.filter(v => !v.claimed)).toHaveLength(1);
    await test.repo.releaseIdempotencyKey(input, "unrelated-claim");
    await test.repo.completeIdempotencyKey(input, winner.claimId, { status: 201, body: "ok", contentType: "text/plain" });
    expect(await claim()).toMatchObject({ claimed: false, record: { state: "completed", responseStatus: 201, responseBody: "ok" } });
    const lease = () => test.repo.claimPeriodicWork("maintenance-job", { windowSec: 300, leaseSec: 30 });
    expect((await Promise.all([lease(), lease()])).sort()).toEqual([false, true]);
    await test.repo.finishPeriodicWork("maintenance-job", false);
    expect(await lease()).toBe(true);
    await test.repo.finishPeriodicWork("maintenance-job", true);
    expect(await lease()).toBe(false);
  });

  it("counts unpaused monitors that are overdue", async () => {
    const before = await test.repo.overdueMonitors(600);
    const [late, paused, recent] = [await monitor("late"), await monitor("late but paused"), await monitor("recent")];
    const due = (id: string, secAgo: number, isPaused = 0) =>
      test.db.run(sql`update monitor set next_check_at = ${Date.now() - secAgo * 1000}, paused = ${isPaused} where id = ${id}`);
    await due(late.id, 700);
    await due(paused.id, 700, 1);
    await due(recent.id, 500);
    expect(await test.repo.overdueMonitors(600)).toBe(before + 1);
    for (const m of [late, paused, recent]) await due(m.id, 0, 1);
  });

  it("commits a field baseline and its notification together and rejects stale samples", async () => {
    const m = await monitor("changed field");
    const values = { status: { found: true, value: "new" } };
    const apply = async (tx: typeof test.repo) => {
      await tx.setFieldBaseline(m.id, values, 0);
      await tx.enqueueFieldAlerts([{ eventKey: "field-generation", organizationId: org, monitorId: m.id, recipient: "channel:test", channelId: "test",
        event: { kind: "monitor.changed", monitor: { id: m.id, projectId, name: m.name, target: m.target, type: "http" },
          changes: [{ path: "status", previous: { found: false }, current: values.status }] } }]);
      return true;
    };
    await expect(test.repo.withFieldResult(m, async tx => { await apply(tx); throw new Error("rollback"); })).rejects.toThrow("rollback");
    expect((await test.repo.getMonitor(org, m.id, null))?.changeBaseline).toBeNull();
    expect(await test.repo.claimMcpAlerts(1, m.id)).toHaveLength(0);
    expect(await test.repo.withFieldResult(m, apply)).toBe(true);
    expect(await test.repo.withFieldResult(m, apply)).toBeNull();
    expect(await test.repo.claimMcpAlerts(2, m.id)).toMatchObject([{ event: { kind: "monitor.changed" } }]);
    await test.repo.updateMonitor(org, m.id, null, { changePaths: ["new.path"] });
    expect((await test.repo.getMonitor(org, m.id, null))?.changeBaseline).toBeNull();
  });

  it("commits a multi-region result once and fills the hourly slot", async () => {
    const m = await monitor("regions");
    await test.repo.withMonitorResult(m, async tx => {
      await tx.recordRegionResults(m.id, [{ region: "a", ok: true }, { region: "b", ok: false }], { ok: true });
    });
    const [row] = (await test.repo.listMonitors(org, projectId)).filter(r => r.id === m.id);
    expect(row.hourly).toHaveLength(24);
    expect(row.hourly.at(-1)).toBe(1);
    expect((await test.repo.monitorDetail(org, m.id, null))?.results).toHaveLength(2);
  });
});
