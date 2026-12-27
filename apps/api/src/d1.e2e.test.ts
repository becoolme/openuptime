import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openDatabase as openPostgres } from "@openuptime/db-pg";
import { openDatabase as openD1 } from "@openuptime/db-d1";
import { testDatabase } from "../../../packages/db-d1/src/test-db";
import { createApp } from "./app";
import { openWorkerDatabase } from "./database";
import type { Bindings } from "./env";
import { checkOne } from "./scheduler";
import { measure } from "./probes";
vi.mock("./probes", async original => ({ ...await original<typeof import("./probes")>(), measure: vi.fn() }));
import { unmetered } from "./entitlements";

let database: Awaited<ReturnType<typeof testDatabase>>;
const origin = "https://uptime.example";
let env: Bindings;
let app: ReturnType<typeof createApp>;
let cookie = "";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
beforeAll(async () => {
  database = await testDatabase();
  env = { DATABASE_PROVIDER: "d1", DB: database.binding, BETTER_AUTH_SECRET: "fixture-secret-".repeat(6), BETTER_AUTH_URL: origin, WEB_ORIGIN: origin };
  app = createApp(openPostgres, { resolveDatabase: (env, opts) => openWorkerDatabase(env, opts) });
}, 30000);
afterAll(async () => { await database?.close(); });
const request = (path: string, method = "GET", body?: unknown) => app.fetch(new Request(origin + path, {
  method, headers: { origin, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
}), env, ctx);

describe("D1 deployment", () => {
  it("fails invalid provider configurations without silently using Postgres", () => {
    expect(() => openWorkerDatabase({ ...env, DB: undefined }, { max: 1 })).toThrow("requires the DB binding");
    expect(() => openWorkerDatabase({ ...env, DATABASE_PROVIDER: "invalid" as never }, { max: 1 })).toThrow("Unknown DATABASE_PROVIDER");
    expect(openWorkerDatabase({ ...env, DATABASE_PROVIDER: undefined, DATABASE_URL: "postgres://fixture:fixture@127.0.0.1:1/none" }, { max: 1 }).dialect).toBeUndefined();
    expect(openD1(database.binding).dialect).toBe("sqlite");
  });
  it("signs up, authenticates, creates monitors, and reads lists through the normal API", async () => {
    const signup = await request("/api/auth/sign-up/email", "POST", { name: "D1 fixture", email: "d1-fixture@example.test", password: "fixture-password-long-enough" });
    expect(signup.status, await signup.clone().text()).toBe(200);
    cookie = signup.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    expect(cookie).toContain("session_token");
    const projects = await request("/api/projects");
    expect(projects.status, await projects.clone().text()).toBe(200);
    expect(await projects.json()).toHaveLength(1);
    const created = await request("/api/monitors", "POST", { name: "D1 API", type: "http", target: "https://1.1.1.1/" });
    expect(created.status, await created.clone().text()).toBe(201);
    const monitor = await created.json() as { id: string };
    const list = await request("/api/monitors"); expect(list.status).toBe(200);
    expect(await list.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: monitor.id, name: "D1 API" })]));
    const detail = await request(`/api/monitors/${monitor.id}`); expect(detail.status, await detail.clone().text()).toBe(200);
    const signIn = await request("/api/auth/sign-in/email", "POST", { email: "d1-fixture@example.test", password: "fixture-password-long-enough" });
    expect(signIn.status, await signIn.clone().text()).toBe(200);
  });
  it("runs heartbeat failure and recovery through the scheduler using the D1 repo", async () => {
    const repo = database.repo;
    const user = (await database.db.query.user.findFirst())!;
    const org = (await repo.workspacesOf(user.id))[0].id;
    const projectId = await repo.resolveProject(org);
    const created = await request("/api/monitors", "POST", { name: "Heartbeat", type: "heartbeat", target: "", failureThreshold: 1 });
    expect(created.status, await created.clone().text()).toBe(201);
    const monitor = await created.json() as { id: string };
    const stored = await repo.getMonitor(org, monitor.id, null);
    expect(stored?.projectId).toBe(projectId); await checkOne(repo, stored!, unmetered, false);
    expect((await repo.getMonitor(org, monitor.id, null))?.status).toBe("down");
    expect(await repo.hasOpenIncident(monitor.id, false)).toBe(true);
    const heartbeat = await request(`/api/heartbeat/${stored!.heartbeatToken}`, "POST");
    expect(heartbeat.status, await heartbeat.clone().text()).toBe(200);
    expect((await repo.getMonitor(org, monitor.id, null))?.status).toBe("up");
    expect(await repo.hasOpenIncident(monitor.id, false)).toBe(false);
  });
  it("applies MCP failure, recovery and schema drift through the scheduler", async () => {
    const repo = database.repo;
    const user = (await database.db.query.user.findFirst())!;
    const orgId = (await repo.workspacesOf(user.id))[0].id;
    const projectId = await repo.resolveProject(orgId);
    const m = (await database.db.insert((await import("@openuptime/db-d1")).schema.monitor).values({ organizationId: orgId, projectId, name: "MCP scheduler", type: "mcp", target: "https://1.1.1.1/mcp", failureThreshold: 1,
      mcpConfig: { requiredTools: [], schemaCheck: true, toolCall: null } }).returning())[0];
    const seen = { stage: "complete" as const, tools: [], toolsComplete: true, changes: [], timings: { total: 100 }, regions: [] };
    vi.mocked(measure).mockResolvedValue({ out: { ok: false, error: "MCP failed", mcp: seen }, results: [{ region: "auto", ok: false, error: "MCP failed" }] });
    await checkOne(repo, m, unmetered);
    const failed = (await repo.getMonitor(orgId, m.id, null))!;
    expect(failed.status).toBe("down"); expect(await repo.hasOpenIncident(m.id, false)).toBe(true);
    vi.mocked(measure).mockResolvedValue({ out: { ok: true, latencyMs: 100, mcp: seen }, results: [{ region: "auto", ok: true, latencyMs: 100 }] });
    await checkOne(repo, failed, unmetered);
    const recovered = (await repo.getMonitor(orgId, m.id, null))!;
    expect(recovered.status).toBe("up"); expect(await repo.hasOpenIncident(m.id, false)).toBe(false);
    expect(recovered.mcpBaseline).toEqual([]);
    vi.mocked(measure).mockResolvedValue({ out: { ok: true, degraded: true, latencyMs: 100, mcp: { ...seen, changes: ["Tool removed"] } }, results: [{ region: "auto", ok: true, latencyMs: 100 }] });
    await checkOne(repo, recovered, unmetered);
    expect(await repo.hasOpenIncident(m.id, true)).toBe(true);
    expect((await repo.mcpHistory(orgId, m.id, null))?.metrics.samples).toBe(2);
  });

});
