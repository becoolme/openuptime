import { openDatabase } from "@openuptime/db-pg";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import type { Edition } from "./edition";
import { unmetered } from "./entitlements";

// Runs only when TEST_DATABASE_URL points at a database (shared with the other end-to-end tests).
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123", BETTER_AUTH_URL: ORIGIN, WEB_ORIGIN: ORIGIN, CRON_SECRET: "cron" };

/** An edition with a small plan: two active monitors, checks no more often than every 5 minutes. */
const small: Edition = {
  entitlements: () => ({
    ...unmetered,
    plan: async () => ({ id: "small", name: "Small", maxActiveMonitors: 2, minIntervalSec: 300, upgradeUrl: "https://example.com/upgrade" }),
  }),
};

describe.skipIf(!url)("plan limits", () => {
  const app = createApp(openDatabase, { edition: small });
  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ORIGIN}${path}`, init), env as never);

  it("refuses monitors and intervals beyond the plan, and lets paused monitors go free", async () => {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
    const su = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `plan-${Date.now()}@example.com`, password: "correct horse battery", name: "Ada" }),
    });
    const cookie = su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await raw(`/api${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    const m = (name: string, intervalSec = 300) => ({ name, type: "http", target: "https://example.com", intervalSec });

    const fast = await call("POST", "/monitors", m("Fast", 60));
    expect(fast.status).toBe(402);
    expect(fast.body).toMatchObject({ code: "interval_not_allowed", minIntervalSec: 300, upgradeUrl: "https://example.com/upgrade" });

    const a = (await call("POST", "/monitors", m("A"))).body;
    expect((await call("POST", "/monitors", m("B"))).status).toBe(201);
    const full = await call("POST", "/monitors", m("C"));
    expect(full.status).toBe(402);
    expect(full.body).toMatchObject({ code: "monitor_limit", limit: 2, active: 2 });

    // the usage endpoint reports the plan and what is used
    const usage = (await call("GET", "/usage")).body;
    expect(usage).toMatchObject({ metered: true, activeMonitors: 2, plan: { id: "small", maxActiveMonitors: 2 } });

    // pausing frees a slot; resuming takes it back; a faster interval is refused
    expect((await call("PATCH", `/monitors/${a.id}`, { paused: true })).status).toBe(200);
    expect((await call("POST", "/monitors", m("C"))).status).toBe(201);
    expect((await call("PATCH", `/monitors/${a.id}`, { paused: false })).status).toBe(402);
    expect((await call("PATCH", `/monitors/${a.id}`, { intervalSec: 60 })).status).toBe(402);

    // an import is all-or-nothing against the cap, and intervals below the floor are raised to it
    expect((await call("POST", "/monitors/import", [m("I1"), m("I2")])).status).toBe(402);
  });

  const freshUser = async (name: string) => {
    const su = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `${name}-${Date.now()}${Math.floor(Math.random() * 1e6)}@example.com`, password: "correct horse battery", name }),
    });
    expect(su.status).toBe(200);
    return su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  };
  const post = (cookie: string, path: string, body: unknown) =>
    raw(`/api${path}`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  const m = (name: string) => ({ name, type: "http", target: "https://example.com", intervalSec: 300 });

  it("admits only up to the cap when creates race", async () => {
    const cookie = await freshUser("race");
    const attempts = await Promise.all([post(cookie, "/monitors", m("R1")), post(cookie, "/monitors", m("R2")), post(cookie, "/monitors", m("R3")), post(cookie, "/monitors", m("R4"))]);
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 201, 402, 402]);
    for (const r of attempts) if (r.status === 402) expect(await r.json()).toMatchObject({ code: "monitor_limit", limit: 2, active: 2 });
    const usage = await (await raw("/api/usage", { headers: { cookie } })).json() as { activeMonitors: number };
    expect(usage.activeMonitors).toBe(2);
  });

  /** A one-monitor plan, with its own app and raw caller. */
  const oneApp = () => {
    const one: Edition = {
      entitlements: () => ({ ...unmetered, plan: async () => ({ id: "one", name: "One", maxActiveMonitors: 1, minIntervalSec: 300 }) }),
    };
    const oneRawApp = createApp(openDatabase, { edition: one });
    return (path: string, init: RequestInit = {}) => oneRawApp.fetch(new Request(`${ORIGIN}${path}`, init), env as never);
  };

  it("counts a racing create and import against one cap", async () => {
    const oneRaw = oneApp();
    const cookie = await freshUser("raceimport");
    const call = (path: string, body: unknown) => oneRaw(`/api${path}`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
    const [single, imported] = await Promise.all([call("/monitors", m("Single")), call("/monitors/import", [m("Imported")])]);
    expect([single.status, imported.status].sort()).toEqual([201, 402]);
    const usage = await (await oneRaw("/api/usage", { headers: { cookie } })).json() as { activeMonitors: number };
    expect(usage.activeMonitors).toBe(1);
  });

  it("counts a racing resume and create against one cap", async () => {
    const oneRaw = oneApp();
    const cookie = await freshUser("raceresume");
    const call = (method: string, path: string, body?: unknown) =>
      oneRaw(`/api${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const a = await (await call("POST", "/monitors", m("A"))).json() as { id: string };
    expect((await call("PATCH", `/monitors/${a.id}`, { paused: true })).status).toBe(200);
    const [resumed, created] = await Promise.all([
      call("PATCH", `/monitors/${a.id}`, { paused: false }),
      call("POST", "/monitors", m("B")),
    ]);
    // exactly one of the resume and the create takes the free slot; the other is refused under the cap
    expect([resumed.status, created.status].filter((s) => s === 402)).toHaveLength(1);
    expect(resumed.status === 200 || created.status === 201).toBe(true);
    const usage = await (await oneRaw("/api/usage", { headers: { cookie } })).json() as { activeMonitors: number };
    expect(usage.activeMonitors).toBe(1);
  });
});
