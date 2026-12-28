import { openDatabase } from "@openuptime/db-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { probeInstanceKey } from "./probe-contact";
import { resetProbeHealthCache } from "./probe-health";
import { configureProbes } from "./probes";

const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "http://localhost:8787";
const BASE_CAPS = ["body-changes-v1", "field-changes-v1", "http-request-body-v1", "mcp-monitor-v2", "json-assert-v1", "json-assert-v2", "status-spec-v1", "keyword-regex-v1", "api-flow-v1"];
const PROBES = {
  "new-probe": "https://probe.test/api/probe/new-probe",
  "idle-probe": "https://probe.test/api/probe/idle-probe",
  "target-fail": "https://probe.test/api/probe/target-fail",
  "unsupported": "https://probe.test/api/probe/unsupported",
  "unreachable": "https://probe.test/api/probe/unreachable",
  "stale-probe": "https://probe.test/api/probe/stale-probe",
  "old-probe": "https://probe.test/api/probe/old-probe",
  "shared-probe": "https://probe.test/api/probe/shared-probe",
  "private-probe": "https://probe.test/api/probe/private-probe?token=probe-endpoint-secret",
};
const env = {
  DATABASE_URL: url, BETTER_AUTH_SECRET: "probe-health-test-secret-123456", BETTER_AUTH_URL: ORIGIN, WEB_ORIGIN: ORIGIN, CRON_SECRET: "cron",
  PROBE_SECRET: "probe-secret", PROBE_REGIONS: JSON.stringify({ ...PROBES, "private-probe": { url: PROBES["private-probe"], private: true } }),
};

describe.skipIf(!url)("probe health view", () => {
  const app = createApp(openDatabase);
  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ORIGIN}${path}`, init), env as never);
  const realFetch = globalThis.fetch;
  const calls: { method: string; url: string }[] = [];
  const down = new Set<string>();

  beforeAll(async () => {
    const db = openDatabase(url!, { max: 1 });
    try {
      await db.migrate();
      for (const region of Object.keys(PROBES)) await db.query("delete from probe_status where region = $1", [region]);
    } finally {
      await db.close(1);
    }
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      if (!u.startsWith("https://probe.test/")) return realFetch(input, init);
      calls.push({ method, url: u });
      const parsed = new URL(u);
      const match = parsed.pathname.match(/^\/api\/probe\/([^/]+)(\/ready)?$/);
      const region = match?.[1] ?? "";
      const isReady = Boolean(match?.[2]);
      if (down.has(region)) throw new Error("connect ECONNREFUSED");
      if (method === "GET" && isReady) {
        if (region === "old-probe") return Response.json({ ok: true, region, capabilities: BASE_CAPS });
        return Response.json({ ok: true, ready: true, region, version: "0.1.0" });
      }
      if (method === "GET") {
        if (region === "old-probe") return Response.json({ ok: true, region, capabilities: ["http-request-body-v1"] });
        if (region === "unsupported") return Response.json({ ok: true, region, version: "0.1.0", capabilities: BASE_CAPS.filter((c) => c !== "status-spec-v1") });
        return Response.json({ ok: true, region, version: "0.1.0", capabilities: BASE_CAPS });
      }
      if (method === "POST") {
        if (region === "target-fail") return Response.json({ ok: false, statusCode: 503, latencyMs: 20, error: "Expected 200, got 503" });
        return Response.json({ ok: true, statusCode: 200, latencyMs: 10 });
      }
      return new Response(null, { status: 405 });
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    configureProbes({});
  });

  async function signedIn() {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
    const su = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `probe-health-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`, password: "correct horse battery", name: "Ada" }),
    });
    expect(su.status).toBe(200);
    const cookie = su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await raw(`/api${path}`, { method, headers: { cookie, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    return { call, cookie };
  }
  const monitor = (name: string, regions: string[], extra: Record<string, unknown> = {}) => ({ name, type: "http", target: "https://example.com/private-target?token=target-secret", regions, headers: { Authorization: "Bearer monitor-credential" }, ...extra });

  it("distinguishes new, idle, healthy-with-target-failure, unsupported, unreachable and stale probes and survives a restart", async () => {
    const { call, cookie } = await signedIn();
    const first = (await call("GET", "/projects")).body[0].id as string;

    const idle = (await call("POST", "/monitors", monitor("Idle monitor", ["idle-probe"]))).body;
    expect((await call("POST", `/monitors/${idle.id}/check`, { region: "idle-probe" })).status).toBe(200);
    expect((await call("PATCH", `/monitors/${idle.id}`, { paused: true })).status).toBe(200);

    // A failed target check is still successful probe contact.
    const failing = (await call("POST", "/monitors", monitor("Target failure", ["target-fail"]))).body;
    expect((await call("POST", `/monitors/${failing.id}/check`)).status).toBe(200);

    const unsupported = (await call("POST", "/monitors", monitor("Status list", ["unsupported"], { acceptedStatuses: "200-299" }))).body;
    const blockedCheck = await call("POST", `/monitors/${unsupported.id}/check`, { region: "unsupported" });
    expect(blockedCheck.status).toBe(502);
    expect(blockedCheck.body).toMatchObject({ code: "probe_unreachable", region: "unsupported" });

    const unreachable = (await call("POST", "/monitors", monitor("Unreachable", ["unreachable"]))).body;
    down.add("unreachable");
    expect((await call("POST", `/monitors/${unreachable.id}/check`, { region: "unreachable" })).status).toBe(502);

    const stale = (await call("POST", "/monitors", monitor("Stale monitor", ["stale-probe"]))).body;
    expect(stale.id).toBeTruthy();
    const db = openDatabase(url!, { max: 1 });
    try {
      const old = new Date(Date.now() - 60 * 60_000);
      await db.repo.recordProbeStatus({ region: "stale-probe", instance: await probeInstanceKey(PROBES["stale-probe"]), attemptedAt: old, succeededAt: old });
    } finally {
      await db.close(1);
    }

    const beforeView = (await call("GET", `/monitors/${failing.id}`)).body;
    calls.length = 0;
    const view = await call("GET", "/probes");
    expect(view.status).toBe(200);
    expect(view.body.scope).toMatchObject({ projectId: first, allProjects: false, projectIds: [first] });
    expect(view.body.probes.map((p: any) => p.region)).toEqual(Object.keys(PROBES));
    const by = Object.fromEntries(view.body.probes.map((p: any) => [p.region, p]));
    const serialized = JSON.stringify(view.body);
    expect(serialized).not.toContain("probe.test");
    expect(serialized).not.toContain("probe-endpoint-secret");
    expect(serialized).not.toContain("target-secret");
    expect(serialized).not.toContain("monitor-credential");
    // Reading the view sends no check request.
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);

    expect(by["new-probe"]).toMatchObject({
      state: "new", readiness: "ready", version: "0.1.0", lastAttemptAt: null, lastSuccessAt: null, stale: false, selectedMonitors: 0,
      workload: { checks: 0, ok: 0, failed: 0 },
    });
    expect(by["new-probe"].capabilities).toEqual(BASE_CAPS);

    expect(by["idle-probe"]).toMatchObject({ state: "idle", readiness: "ready", selectedMonitors: 0 });
    expect(by["idle-probe"].lastSuccessAt).toBeTruthy();

    expect(by["target-fail"]).toMatchObject({
      state: "healthy", readiness: "ready", selectedMonitors: 1, reason: null,
      workload: { checks: 1, ok: 0, failed: 1 },
    });
    expect(by["target-fail"].lastSuccessAt).toBeTruthy();
    expect(by["target-fail"].lastAttemptAt).toBeTruthy();
    // The health view changes no verdict, opens no incident and records no new check.
    expect((await call("GET", "/incidents")).body).toEqual([]);
    const afterView = (await call("GET", `/monitors/${failing.id}`)).body;
    expect(afterView.status).toBe(beforeView.status);
    expect(afterView.lastCheckedAt).toBe(beforeView.lastCheckedAt);
    expect(afterView.status).not.toBe("down");

    expect(by["unsupported"]).toMatchObject({ state: "unsupported", readiness: "ready", blockedCount: 1 });
    expect(by["unsupported"].blocked[0]).toMatchObject({
      monitorId: unsupported.id, monitorName: "Status list", reason: "Probe upgrade required for status lists and ranges",
    });
    expect(by["unsupported"].lastSuccessAt).toBeTruthy();

    expect(by["unreachable"]).toMatchObject({ state: "unreachable", lastSuccessAt: null });
    expect(by["unreachable"].lastAttemptAt).toBeTruthy();
    expect(by["unreachable"].lastFailureAt).toBeTruthy();
    expect(by["unreachable"].lastFailureReason).toContain("Probe unreachable");

    expect(by["stale-probe"]).toMatchObject({ state: "stale", stale: true, selectedMonitors: 1 });
    expect(by["old-probe"]).toMatchObject({ state: "new", readiness: "unknown", version: null });
    expect(by["old-probe"].capabilities).toEqual(["http-request-body-v1"]);

    // A new app instance (restart or another Worker) reads the same shared record and project scope.
    const restarted = createApp(openDatabase);
    const afterRestart = await restarted.fetch(new Request(`${ORIGIN}/api/probes`, { headers: { cookie } }), env as never);
    expect(afterRestart.status).toBe(200);
    const restartedBy = Object.fromEntries(((await afterRestart.json()) as any).probes.map((p: any) => [p.region, p]));
    expect(restartedBy["target-fail"]).toMatchObject({ state: "healthy", workload: { checks: 1, ok: 0, failed: 1 } });
    expect(restartedBy["target-fail"].lastSuccessAt).toBe(by["target-fail"].lastSuccessAt);
    expect(restartedBy["target-fail"].lastAttemptAt).toBe(by["target-fail"].lastAttemptAt);
    expect(restartedBy["unreachable"].lastFailureAt).toBe(by["unreachable"].lastFailureAt);
    expect(restartedBy["idle-probe"]).toMatchObject({ state: "idle" });
    expect(restartedBy["old-probe"].version).toBeNull();
  });

  it("merges two Workers reporting at different times newest-wins per field, even out of order", async () => {
    const { call } = await signedIn();
    await call("GET", "/me");
    // Take the live probe out of the picture so the persisted cross-worker metadata is the evidence shown.
    down.add("shared-probe");
    resetProbeHealthCache();
    const db = openDatabase(url!, { max: 1 });
    const instance = await probeInstanceKey(PROBES["shared-probe"]);
    const t1 = new Date(Date.now() - 15 * 60_000);
    const t2 = new Date(Date.now() - 10 * 60_000);
    const t3 = new Date(Date.now() - 60_000);
    try {
      // Worker B reports a successful contact; Worker A then reports an older failure late.
      await db.repo.recordProbeStatus({ region: "shared-probe", instance, attemptedAt: t2, succeededAt: t2, info: { observedAt: t2, version: "0.2.0", capabilities: ["status-spec-v1"] } });
      await db.repo.recordProbeStatus({ region: "shared-probe", instance, attemptedAt: t1, failedAt: t1, failureReason: "Probe did not answer in time", info: { observedAt: t1, version: "0.1.0", capabilities: [] } });
      const afterOrder = Object.fromEntries((await call("GET", "/probes")).body.probes.map((p: any) => [p.region, p]));
      expect(afterOrder["shared-probe"]).toMatchObject({
        version: "0.2.0", lastAttemptAt: t2.toISOString(), lastSuccessAt: t2.toISOString(),
        lastFailureAt: t1.toISOString(), lastFailureReason: "Probe did not answer in time",
        metadataObservedAt: t2.toISOString(),
      });
      expect(afterOrder["shared-probe"].capabilities).toEqual(["status-spec-v1"]);
      expect(afterOrder["shared-probe"].stale).toBe(true);

      // Another Worker reports a newer failure: it becomes the latest contact and failure reason.
      await db.repo.recordProbeStatus({ region: "shared-probe", instance, attemptedAt: t3, failedAt: t3, failureReason: "Probe answered 503" });
      const afterFailure = Object.fromEntries((await call("GET", "/probes")).body.probes.map((p: any) => [p.region, p]));
      expect(afterFailure["shared-probe"]).toMatchObject({
        state: "unreachable", lastAttemptAt: t3.toISOString(), lastSuccessAt: t2.toISOString(),
        lastFailureAt: t3.toISOString(), lastFailureReason: "Probe answered 503",
      });

      // A second probe of the region has a record of its own.
      await db.repo.recordProbeStatus({ region: "shared-probe", instance: "removed-probe", attemptedAt: t3, succeededAt: t3 });
      const rows = await db.repo.listProbeStatus(["shared-probe"]);
      expect(rows.map((r) => [r.instance, r.lastSuccessAt?.getTime()]).sort()).toEqual([[instance, t2.getTime()], ["removed-probe", t3.getTime()]].sort());
      down.delete("shared-probe");
      resetProbeHealthCache();
    } finally {
      await db.close(1);
    }
  });

  it("shows unknown contact history when the shared record is lost", async () => {
    const { call } = await signedIn();
    await call("GET", "/me");
    const db = openDatabase(url!, { max: 1 });
    try {
      await db.query("delete from probe_status where region = $1", ["shared-probe"]);
      const by = Object.fromEntries((await call("GET", "/probes")).body.probes.map((p: any) => [p.region, p]));
      expect(by["shared-probe"]).toMatchObject({
        state: "new", lastAttemptAt: null, lastSuccessAt: null, lastFailureAt: null, lastFailureReason: null,
        stale: false, readiness: "ready",
      });
      expect(by["shared-probe"].lastSuccessAt).toBeNull();
      expect(by["shared-probe"].lastAttemptAt).toBeNull();
    } finally {
      await db.close(1);
    }
  });

  it("scopes workload and blockers to the active project, the all-projects view and limited keys", async () => {
    const { call, cookie } = await signedIn();
    const first = (await call("GET", "/projects")).body[0].id as string;
    const second = (await call("POST", "/projects", { name: "Other project" })).body.id as string;
    const mine = (await call("POST", "/monitors", monitor("Mine", ["target-fail"]), { "x-project-id": first })).body;
    expect((await call("POST", `/monitors/${mine.id}/check`, undefined, { "x-project-id": first })).status).toBe(200);
    const secret = (await call("POST", "/monitors", monitor("Secret monitor", ["target-fail"]), { "x-project-id": second })).body;
    expect((await call("POST", `/monitors/${secret.id}/check`, undefined, { "x-project-id": second })).status).toBe(200);
    const otherBlocked = (await call("POST", "/monitors", monitor("Secret status list", ["unsupported"], { acceptedStatuses: "200-299" }), { "x-project-id": second })).body;
    expect(otherBlocked.id).toBeTruthy();

    const projectView = (await call("GET", "/probes", undefined, { "x-project-id": first })).body;
    const byProject = Object.fromEntries(projectView.probes.map((p: any) => [p.region, p]));
    expect(projectView.scope).toMatchObject({ projectId: first, allProjects: false, projectIds: [first] });
    expect(byProject["target-fail"].workload).toMatchObject({ checks: 1, failed: 1 });
    expect(JSON.stringify(projectView)).not.toContain("Secret monitor");
    expect(JSON.stringify(projectView)).not.toContain(second);

    const allView = (await call("GET", "/probes", undefined, { "x-project-id": "all" })).body;
    const byAll = Object.fromEntries(allView.probes.map((p: any) => [p.region, p]));
    expect(allView.scope).toMatchObject({ projectId: null, allProjects: true });
    expect(allView.scope.projectIds.sort()).toEqual([first, second].sort());
    expect(byAll["target-fail"].workload).toMatchObject({ checks: 2, failed: 2 });
    expect(byAll["unsupported"].blocked.map((b: any) => b.monitorName)).toContain("Secret status list");

    const org = (await call("GET", "/me")).body.organization.id as string;
    const key = (await call("POST", "/auth/api-key/create", { name: "probe key", metadata: { organizationId: org, projectIds: [first] } })).body.key as string;
    const limited = await raw("/api/probes", { headers: { "x-api-key": key, "x-project-id": "all" } });
    expect(limited.status).toBe(200);
    const limitedBody = await limited.json() as any;
    expect(limitedBody.scope.projectIds).toEqual([first]);
    expect(Object.fromEntries(limitedBody.probes.map((p: any) => [p.region, p]))["target-fail"].workload.checks).toBe(1);
    expect(JSON.stringify(limitedBody)).not.toContain("Secret monitor");

    expect((await raw("/api/probes")).status).toBe(401);
    expect((await raw("/api/probes", { headers: { cookie } })).status).toBe(200);
  });
});
