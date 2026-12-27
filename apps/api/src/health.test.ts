import type { Database, OpenDatabase, Repo } from "@openuptime/repo";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { community, type Edition } from "./edition";
import { SCHEDULER_STALE_MS, expectSchedulerTicks, inc, noteSchedulerTickFinished, resetMetrics } from "./metrics";

const env = {
  DATABASE_URL: "postgres://u:p@127.0.0.1:1/none",
  BETTER_AUTH_SECRET: "x".repeat(64),
  BETTER_AUTH_URL: "https://uptime.example",
  WEB_ORIGIN: "https://uptime.example",
  CRON_SECRET: "metrics-secret-for-test",
};
const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

function fakeApp(query: (text: string) => Promise<unknown[]>, edition: Edition = community) {
  const database = { repo: {} as Repo, authDatabase: {}, migrate: async () => [], query: query as Database["query"], close: async () => {} } as unknown as Database;
  const open: OpenDatabase = () => database;
  return createApp(open, { edition });
}
const get = (app: ReturnType<typeof createApp>, path: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`https://uptime.example${path}`, { headers }), env, ctx);

type ConsoleSpy = { mock: { calls: unknown[][] } };
const logLines = (spy: ConsoleSpy) => spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

describe("health endpoints", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetMetrics();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    resetMetrics();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("liveness passes while readiness fails when the database is down", async () => {
    const app = fakeApp(async () => { throw new Error("connect ECONNREFUSED"); });
    const live = await get(app, "/live");
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({ ok: true });
    expect((await get(app, "/api/live")).status).toBe(200);
    for (const path of ["/health", "/api/health"]) expect((await get(app, path)).status, path).toBe(200);
    for (const path of ["/ready", "/api/ready"]) {
      const res = await get(app, path, { "x-request-id": "probe-req-1" });
      expect(res.status, path).toBe(503);
      expect(await res.json()).toMatchObject({ ok: false, database: false });
      expect(res.headers.get("x-request-id")).toBe("probe-req-1");
    }
    const logged = logLines(warn).find((l) => l.msg === "readiness check failed");
    expect(logged).toMatchObject({ requestId: "probe-req-1", databaseOk: false });
    expect((logged?.err as { message?: string })?.message).toContain("ECONNREFUSED");
  });

  it("readiness passes when the database answers", async () => {
    const app = fakeApp(async () => [{ ok: 1 }]);
    const res = await get(app, "/ready");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, database: true, scheduler: { stale: false } });
  });

  it("readiness fails when the database does not answer in time", async () => {
    vi.useFakeTimers();
    const app = fakeApp(() => new Promise(() => {}));
    const pending = get(app, "/ready");
    await vi.advanceTimersByTimeAsync(2000);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, database: false });
  });

  it("readiness fails on a stale scheduler tick where the loop is expected, then recovers", async () => {
    const app = fakeApp(async () => [{ ok: 1 }]);
    expectSchedulerTicks(Date.now() - SCHEDULER_STALE_MS - 1000);
    const stale = await get(app, "/ready");
    expect(stale.status).toBe(503);
    expect(await stale.json()).toMatchObject({ ok: false, database: true, scheduler: { stale: true } });
    noteSchedulerTickFinished(true);
    expect((await get(app, "/ready")).status).toBe(200);
  });

  it("logs API errors as structured JSON carrying the response request id", async () => {
    const edition: Edition = {
      ...community,
      mount: ({ app }) => app.get("/boom", () => { throw new Error("boom-detail"); }),
    };
    const app = fakeApp(async () => [{ ok: 1 }], edition);
    const res = await get(app, "/boom", { "x-request-id": "req-fixed-1" });
    expect(res.status).toBe(500);
    expect(res.headers.get("x-request-id")).toBe("req-fixed-1");
    expect(await res.text()).not.toContain("boom-detail");
    const logged = logLines(error).find((l) => l.msg === "request failed");
    expect(logged).toMatchObject({ requestId: "req-fixed-1", method: "GET", path: "/boom" });
    expect((logged?.err as { message?: string })?.message).toBe("boom-detail");

    const regenerated = await get(app, "/boom", { "x-request-id": "bad id/with" });
    const id = regenerated.headers.get("x-request-id");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const lines = logLines(error).filter((l) => l.msg === "request failed");
    expect(lines.at(-1)).toMatchObject({ requestId: id });

    const preflight = await app.fetch(new Request("https://uptime.example/api/me", { method: "OPTIONS", headers: { origin: "https://uptime.example", "access-control-request-method": "GET", "x-request-id": "preflight-1" } }), env, ctx);
    expect(preflight.headers.get("x-request-id")).toBe("preflight-1");
  });

  it("serves funnel counters at /internal/metrics behind the cron secret only", async () => {
    inc("openuptime_checks_claimed_total", 3);
    inc("openuptime_check_outcomes_total", 2, { type: "http", outcome: "failed" });
    const app = fakeApp(async () => [{ ok: 1 }]);
    expect((await get(app, "/internal/metrics")).status).toBe(403);
    expect((await get(app, "/internal/metrics", { "x-cron-secret": "wrong" })).status).toBe(403);
    const res = await get(app, "/internal/metrics", { "x-cron-secret": "metrics-secret-for-test" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const body = await res.text();
    expect(body).toContain("# TYPE openuptime_checks_claimed_total counter");
    expect(body).toContain("openuptime_checks_claimed_total 3");
    expect(body).toContain('openuptime_check_outcomes_total{outcome="failed",type="http"} 2');
    expect(body).toContain("openuptime_scheduler_expected 0");
  });
});
