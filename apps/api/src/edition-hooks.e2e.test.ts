import { openDatabase } from "@openuptime/db-pg";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { community, runPeriodic, type AuditEvent, type Edition } from "./edition";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123", BETTER_AUTH_URL: origin, WEB_ORIGIN: origin, CRON_SECRET: "cron" };

describe("community edition hooks", () => {
  it("defaults periodic and audit to no-ops", async () => {
    await expect(community.periodic!({ database: undefined as never, env: undefined as never })).resolves.toBeUndefined();
    await expect(community.audit!({ database: undefined as never, env: undefined as never }, {} as AuditEvent)).resolves.toBeUndefined();
  });

  it("isolates a periodic failure from the tick that hosts it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const edition: Edition = { entitlements: community.entitlements, periodic: async () => { throw new Error("billing sync down"); } };
      await expect(runPeriodic(edition, { database: undefined as never, env: undefined as never })).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/"msg":"edition periodic work failed".*"err":\{/));
    } finally {
      error.mockRestore();
    }
  });
});

function harness(extra: Partial<Edition> = {}) {
  const events: AuditEvent[] = [];
  let periodicCalls = 0;
  const edition: Edition = {
    ...community,
    periodic: async () => { periodicCalls++; },
    audit: async (_ctx, event) => { events.push(event); },
    ...extra,
  };
  const app = createApp(openDatabase, { edition });
  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${origin}${path}`, init), env as never);
  async function signup() {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
    const result = await raw("/api/auth/sign-up/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `hooks-${crypto.randomUUID()}@example.com`, password: "correct horse battery", name: "Hooks" }) });
    expect(result.status).toBe(200);
    return result.headers.getSetCookie().map((s) => s.split(";")[0]).join("; ");
  }
  return { raw, events, signup, periodicCalls: () => periodicCalls };
}

describe.skipIf(!url)("edition periodic and audit hooks", () => {
  it("audits a successful authenticated mutation once, with the verified actor", async () => {
    const h = harness();
    const cookie = await h.signup();
    h.events.length = 0;
    const created = await h.raw("/api/monitors", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "Audited", type: "heartbeat" }) });
    expect(created.status).toBe(201);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ kind: "mutation", method: "POST", path: "/api/monitors", status: 201 });
    expect(h.events[0].userId).toBeTruthy();
    expect(h.events[0].workspaceId).toBeTruthy();
    expect(h.events[0].at).toBeInstanceOf(Date);
  });

  it("does not audit reads, refusals, or unauthenticated calls", async () => {
    const h = harness();
    const cookie = await h.signup();
    h.events.length = 0;
    expect((await h.raw("/api/monitors", { headers: { cookie } })).status).toBe(200);
    expect((await h.raw("/api/monitors", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ type: "heartbeat" }) })).status).toBe(400);
    expect((await h.raw("/api/monitor-templates/spring-boot-actuator-health/draft", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ inputs: { healthUrl: "https://api.example.com/actuator/health" } }) })).status).toBe(200);
    expect((await h.raw("/api/channels/preview", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ type: "slack" }) })).status).toBe(200);
    expect((await h.raw("/api/monitors/import/preview", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ source: "audit-test", monitors: [{ type: "heartbeat", name: "Audit preview" }] }) })).status).toBe(200);
    expect((await h.raw("/api/monitors", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "No", type: "heartbeat" }) })).status).toBe(401);
    expect(h.events).toEqual([]);
  });

  it("still answers when the audit sink fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = harness({ audit: async () => { throw new Error("sink down"); } });
      const cookie = await h.signup();
      const created = await h.raw("/api/monitors", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "Kept", type: "heartbeat" }) });
      expect(created.status).toBe(201);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/"msg":"edition audit failed".*"err":\{/));
    } finally {
      error.mockRestore();
    }
  });

  // run-checks also runs every due monitor in the shared test database inline, which takes as long as it takes
  it("runs periodic after run-checks, and a failure does not fail the tick", async () => {
    const h = harness();
    await h.signup();
    const ok = await h.raw("/internal/run-checks", { method: "POST", headers: { "x-cron-secret": "cron" } });
    expect(ok.status).toBe(200);
    expect(h.periodicCalls()).toBe(1);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing = harness({ periodic: async () => { throw new Error("settlement down"); } });
      const res = await failing.raw("/internal/run-checks", { method: "POST", headers: { "x-cron-secret": "cron" } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ checked: expect.any(Number) });
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/"msg":"edition periodic work failed".*"err":\{/));
    } finally {
      error.mockRestore();
    }
  }, 120_000);
});
