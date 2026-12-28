import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { FIELD_CHANGE_HISTORY_RETENTION_DAYS, type InventoryApplyInput, type MonitorInput, type RedactedFieldChange } from "@openuptime/repo";
import { schema as s } from "./index";
import { testDatabase } from "./test-db";

let test: Awaited<ReturnType<typeof testDatabase>>;
const org = "d1-ported";
let projectId: string;
beforeAll(async () => {
  test = await testDatabase();
  await test.db.insert(s.organization).values({ id: org, name: "Test", slug: org, createdAt: new Date() });
  projectId = await test.repo.resolveProject(org);
}, 30000);
afterAll(async () => { await test?.close(); });
const http = (name: string, extra: Partial<MonitorInput> = {}) => ({ name, type: "http", target: "https://1.1.1.1/", ...extra }) as MonitorInput;
const monitor = async (name: string, extra: Partial<typeof s.monitor.$inferInsert> = {}) =>
  (await test.db.insert(s.monitor).values({ organizationId: org, projectId, name, type: "http", target: "https://1.1.1.1/", ...extra }).returning())[0];
const stored = async (id: string) => (await test.db.select().from(s.monitor).where(eq(s.monitor.id, id)))[0];

describe("D1 server usage alerts", () => {
  const host = { hostname: "h", os: "linux", platform: "linux", kernel: "k", arch: "arm64", cpuModel: "c", cores: 2, memTotal: 1000, swapTotal: 0, bootTime: null, agentVersion: "1" };
  const start = Date.now() - 3600_000; let n = 0;
  const report = (id: string, minute: number, cpu: number, reportId = `r-${++n}`, muted = false) => test.repo.recordServerReport(id, host, {
    reportId, at: new Date(start + minute * 60_000).toISOString(),
    metrics: { cpu, memUsed: 500, memCached: 50, swapUsed: 0, diskReadBps: 0, diskWriteBps: 0, netRxBps: 0, netTxBps: 0, load1: 1, load5: 1, load15: 1 }, disks: [], interfaces: [], processes: [],
  } as never, 200, 1000, muted);
  const server = async (name: string) => (await test.repo.createServer(org, projectId, { machineId: name, name, intervalSec: 60, monitorId: null, host })).server.id;
  const rule = { metric: "cpu" as const, mount: "", threshold: 90, consecutiveReports: 2, recoveryReports: 2, channelIds: ["channel-1"] };

  it("triggers and recovers once, ignoring replays", async () => {
    const id = await server("usage"); await test.repo.replaceServerAlertRules(org, projectId, id, [rule]);
    expect((await report(id, 0, 95)).transitions).toEqual([]);
    const high = await report(id, 1, 96, "again");
    expect(high.transitions).toMatchObject([{ kind: "triggered", value: 96, rule: { active: true } }]);
    expect(await report(id, 1, 96, "again")).toEqual({ stored: false, transitions: [] });
    await report(id, 2, 10);
    expect(await report(id, 1, 96, "again")).toEqual({ stored: false, transitions: [] });
    expect((await report(id, 3, 10)).transitions).toMatchObject([{ kind: "recovered", rule: { active: false, activeSince: null } }]);
    expect(await test.repo.serversUsingChannel(org, "channel-1", null)).toMatchObject([{ id }]);
    expect(await test.repo.serversUsingChannel(org, "channel-1", ["other"])).toEqual([]);
  });
  it("starts counting again after a gap and while muted", async () => {
    const id = await server("gaps"); await test.repo.replaceServerAlertRules(org, projectId, id, [rule]);
    await report(id, 0, 95); expect((await report(id, 10, 95)).transitions).toEqual([]);
    await report(id, 11, 95, undefined, true); expect((await report(id, 12, 95)).transitions).toEqual([]);
    expect((await report(id, 13, 95)).transitions).toHaveLength(1);
  });
  it("counts every one of several simultaneous reports", async () => {
    const id = await server("race"); await test.repo.replaceServerAlertRules(org, projectId, id, [{ ...rule, consecutiveReports: 4 }]);
    const results = await Promise.all([1, 2, 3, 4].map(() => report(id, 5, 95)));
    expect(results.flatMap((r) => r.transitions)).toHaveLength(1);
    expect(await test.db.select().from(s.serverMetric).where(eq(s.serverMetric.serverId, id))).toHaveLength(4);
  });
  it("keeps an open warning when its numbers change and refuses another project", async () => {
    const id = await server("edit"); await test.repo.replaceServerAlertRules(org, projectId, id, [rule]);
    await report(id, 0, 95); await report(id, 1, 95);
    expect(await test.repo.replaceServerAlertRules(org, projectId, id, [{ ...rule, threshold: 80 }])).toMatchObject([{ active: true, aboveStreak: 0, threshold: 80 }]);
    expect(await test.repo.replaceServerAlertRules(org, crypto.randomUUID(), id, [])).toBeNull();
    expect(await test.repo.replaceServerAlertRules(org, projectId, id, [])).toEqual([]);
  });
});

describe("D1 field change history", () => {
  const change = [{ path: "$.v", previous: { found: true, value: 1 }, current: { found: true, value: 2 } }] as unknown as RedactedFieldChange[];
  it("commits history with the baseline inside a check result, and clears its start when the request changes", async () => {
    const m = await monitor("fields", { changePaths: ["$.v"], changeBaseline: { "$.v": 1 } as never });
    const at = new Date();
    expect(await test.repo.withFieldResult(m as never, async (repo, current) => {
      await repo.setFieldBaseline(current.id, { "$.v": 2 } as never, current.changeGeneration ?? 0);
      await repo.recordFieldChange(org, projectId, m.id, at, 1, change); return true;
    })).toBe(true);
    expect((await stored(m.id)).changeHistorySince).toBeInstanceOf(Date);
    const window = [new Date(+at - 1000), new Date(+at + 1000), at] as const;
    expect((await test.repo.fieldChangeHistory(org, projectId, [m.id], ...window, 10)).items).toHaveLength(1);
    expect((await test.repo.fieldChangeHistory("other", projectId, [m.id], ...window, 10)).items).toEqual([]);
    await test.repo.updateMonitor(org, m.id, null, { target: "https://1.0.0.1/" });
    expect(await stored(m.id)).toMatchObject({ changeBaseline: null, changeHistorySince: null });
  });
  it("purges history past its retention and finished probe work", async () => {
    const m = await monitor("old fields"); const old = new Date(Date.now() - (FIELD_CHANGE_HISTORY_RETENTION_DAYS + 1) * 86400_000);
    await test.db.insert(s.fieldChangeEvent).values([{ organizationId: org, projectId, monitorId: m.id, changedAt: old, generation: 1, changes: change },
      { organizationId: org, projectId, monitorId: m.id, changedAt: new Date(), generation: 2, changes: change }] as never);
    await test.repo.purgeExpired();
    expect(await test.db.select().from(s.fieldChangeEvent).where(eq(s.fieldChangeEvent.monitorId, m.id))).toMatchObject([{ generation: 2 }]);
  });
});

describe("D1 enrolled probes", () => {
  it("leases a job to one claim, accepts one result and refuses a revoked probe", async () => {
    const m = await monitor("probed");
    const probe = (await test.repo.createEnrolledProbe({ organizationId: org, projectId, name: "Office", region: "office", tokenHint: "abcd", tokenHash: "hash" }))!;
    expect(await test.repo.createEnrolledProbe({ organizationId: org, projectId, name: "Two", region: "office", tokenHint: "abcd", tokenHash: "hash2" })).toBeNull();
    const job = () => test.repo.createProbeJob({ probeId: probe.id, organizationId: org, projectId, monitorId: m.id, region: "office", payload: { timeoutMs: 1000 } as never, expiresAt: new Date(Date.now() + 60_000) });
    const { id } = await job();
    const claims = (await Promise.all([1, 2, 3].map(() => test.repo.claimProbeJobs(probe.id, 5, 30)))).flat();
    expect(claims).toMatchObject([{ id, state: "leased", attempts: 1 }]);
    const result = { ok: true } as never; const done = (leaseToken: string) => test.repo.completeProbeJob({ probeId: probe.id, jobId: id, leaseToken, result });
    expect(await done(crypto.randomUUID())).toBe("stale");
    expect(await done(claims[0].leaseToken!)).toBe("accepted");
    expect(await done(claims[0].leaseToken!)).toBe("duplicate");
    await job(); await test.repo.revokeEnrolledProbe(org, probe.id, null);
    expect(await test.repo.claimProbeJobs(probe.id, 5, 30)).toEqual([]);
    expect(await done(claims[0].leaseToken!)).toBe("revoked");
    expect(await test.repo.enrolledProbeByRegion(org, projectId, "office")).toBeNull();
    expect(await test.repo.enrolledProbeByRegion(org, projectId, "office", { includeRevoked: true })).toMatchObject({ id: probe.id });
  });
  it("keeps the newest outcome when reports arrive out of order", async () => {
    const at = (sec: number) => new Date(1_700_000_000_000 + sec * 1000);
    await test.repo.recordProbeStatus({ region: "eu", instance: "a", attemptedAt: at(10), succeededAt: at(10) } as never);
    await test.repo.recordProbeStatus({ region: "eu", instance: "a", attemptedAt: at(5), failedAt: at(5), failureReason: "timeout" } as never);
    expect(await test.repo.listProbeStatus(["eu"])).toMatchObject([{ lastAttemptAt: at(10), lastSuccessAt: at(10), lastFailureAt: at(5), lastFailureReason: "timeout" }]);
  });
});

describe("D1 inventories", () => {
  const input = (source: string) => ({ source, name: source, url: "https://example.test/list.json", headers: {}, refreshEnabled: false, refreshIntervalSec: 3600, nextRefreshAt: null });
  const create = async (source: string) => { const row = await test.repo.createInventory(org, projectId, input(source), 100); if (!row || "limit" in row) throw new Error("not created"); return row; };
  const stateHash = async (rows: { id: string; importSourceId?: string | null; name: string }[]) => JSON.stringify(rows.map((r) => [r.id, r.importSourceId, r.name]).sort());
  const managed = (source: string) => test.db.select().from(s.monitor).where(and(eq(s.monitor.projectId, projectId), eq(s.monitor.importSource, source)));
  const apply = async (inventory: Awaited<ReturnType<typeof create>>, plan: Partial<InventoryApplyInput>) => test.repo.applyInventory(org, projectId, inventory.id, {
    source: inventory.source, expectedUpdatedAt: inventory.updatedAt, expectedStateHash: await stateHash(await managed(inventory.source)), stateHash, create: [], update: [], remove: [], maxActive: null, ...plan });

  it("reserves a source against imports and other inventories, and caps the workspace", async () => {
    await monitor("imported", { importSource: "taken", importSourceId: "1" });
    expect(await test.repo.createInventory(org, projectId, input("taken"), 100)).toBeNull();
    await create("mine"); expect(await test.repo.createInventory(org, projectId, input("mine"), 100)).toBeNull();
    expect(await test.repo.createInventory(org, projectId, input("more"), 1)).toEqual({ limit: 1 });
    expect((await test.repo.reservedInventorySources(org, projectId)).sort()).toEqual(["mine", "taken"]);
    expect(await test.repo.importMonitors(org, projectId, [{ source: "mine", sourceId: "1", input: http("no") }], { preview: false, maxActive: null })).toEqual({ rows: [], limit: null, reservedSource: true });
    expect(await managed("mine")).toEqual([]);
  });
  it("creates, updates and removes in one step", async () => {
    const inv = await create("sync");
    expect(await apply(inv, { create: [{ sourceId: "a", input: http("A") }, { sourceId: "b", input: http("B") }] })).toEqual({ status: "applied", created: 2, updated: 0, removed: 0 });
    const by = Object.fromEntries((await managed("sync")).map((m) => [m.importSourceId!, m]));
    const [incident] = await test.db.insert(s.incident).values({ organizationId: org, projectId, monitorId: by.b.id, title: "Down", number: 1 }).returning();
    expect(await apply(inv, { create: [{ sourceId: "c", input: http("C") }], update: [{ id: by.a.id, sourceId: "a", patch: { name: "A2", target: "https://1.0.0.1/" } }], remove: [{ id: by.b.id, sourceId: "b" }] }))
      .toEqual({ status: "applied", created: 1, updated: 1, removed: 1 });
    expect((await managed("sync")).map((m) => m.name).sort()).toEqual(["A2", "C"]);
    expect((await stored(by.a.id)).coverageRevision).toBe(by.a.coverageRevision + 1);
    expect((await test.db.select().from(s.incident).where(eq(s.incident.id, incident.id)))[0]).toMatchObject({ status: "resolved" });
    expect((await test.repo.getInventory(org, inv.id, null))!.lastSyncedAt).toBeInstanceOf(Date);
  });
  it("refuses stale previews, taken ids and plans past the limit without writing", async () => {
    const inv = await create("refuse"); await apply(inv, { create: [{ sourceId: "a", input: http("A") }] });
    expect(await apply(inv, { expectedStateHash: "old", create: [{ sourceId: "b", input: http("B") }] })).toMatchObject({ status: "stale" });
    expect(await apply(inv, { expectedUpdatedAt: new Date(0) })).toMatchObject({ status: "stale" });
    expect(await apply(inv, { create: [{ sourceId: "a", input: http("again") }] })).toEqual({ status: "conflict", sourceId: "a" });
    expect(await apply(inv, { maxActive: 1, create: [{ sourceId: "b", input: http("B") }] })).toMatchObject({ status: "limit", requested: 1, limit: { max: 1 } });
    expect(await apply(inv, { refreshClaim: { nextRefreshAt: null, lastSyncedAt: null } })).toMatchObject({ status: "stale" });
    expect(await managed("refuse")).toHaveLength(1);
    expect(await test.repo.applyInventory(org, projectId, crypto.randomUUID(), { source: "refuse", expectedUpdatedAt: new Date(), expectedStateHash: "", stateHash, create: [], update: [], remove: [], maxActive: null })).toEqual({ status: "not_found" });
  });
  it("notices an edit made while the plan was being compared", async () => {
    const inv = await create("race"); await apply(inv, { create: [{ sourceId: "a", input: http("A") }] });
    const [a] = await managed("race"); let edited = false;
    const result = await apply(inv, { update: [{ id: a.id, sourceId: "a", patch: { name: "From inventory" } }], stateHash: async (rows) => {
      const hash = await stateHash(rows);
      if (!edited) { edited = true; await test.db.update(s.monitor).set({ name: "By hand" }).where(eq(s.monitor.id, a.id)); }
      return hash;
    } });
    expect(result).toMatchObject({ status: "stale" }); expect((await stored(a.id)).name).toBe("By hand");
  });
  it("claims each due refresh once and ignores results of an edited connection", async () => {
    const inv = await create("due"); const on = (await test.repo.updateInventory(org, inv.id, null, { refreshEnabled: true, nextRefreshAt: null }, inv.updatedAt))!;
    expect(await test.repo.updateInventory(org, inv.id, null, { name: "late" }, inv.updatedAt)).toBeNull();
    expect((await test.repo.pendingHousekeeping!()).inventories).toBe(true);
    const claims = (await Promise.all([1, 2].map(() => test.repo.claimDueInventories!(10)))).flat();
    expect(claims.map((c) => c.id)).toEqual([inv.id]); expect(+claims[0].nextRefreshAt!).toBeGreaterThan(Date.now() + 3500_000);
    expect((await test.repo.pendingHousekeeping!()).inventories).toBe(false);
    const at = new Date();
    expect(await test.repo.recordInventoryAttempt(org, inv.id, { at, error: "x".repeat(600), expectedUpdatedAt: on.updatedAt })).toMatchObject({ lastError: "x".repeat(500), lastErrorAt: at });
    expect(await test.repo.recordInventoryAttempt(org, inv.id, { at: new Date(+at - 1), error: null, expectedUpdatedAt: on.updatedAt })).toBeNull();
    expect(await test.repo.recordInventoryAttempt(org, inv.id, { at, error: null, expectedUpdatedAt: inv.updatedAt })).toBeNull();
    expect(await test.repo.deleteInventory(org, inv.id, ["other"])).toBe(false); expect(await test.repo.deleteInventory(org, inv.id, null)).toBe(true);
  });
});
