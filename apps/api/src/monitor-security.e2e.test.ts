import { openDatabase } from "@openuptime/db-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { configureProbes } from "./probes";
import type { Edition } from "./edition";
import { unmetered } from "./entitlements";

// Runs only when TEST_DATABASE_URL points at a database (shared with the other end-to-end tests).
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "http://localhost:8787";
const env = {
  DATABASE_URL: url, BETTER_AUTH_SECRET: "monitor-security-test-secret-123456", BETTER_AUTH_URL: ORIGIN, WEB_ORIGIN: ORIGIN, CRON_SECRET: "cron",
  PROBE_SECRET: "probe-secret", PROBE_REGIONS: JSON.stringify({ "eu-central": "https://probe.test/api/probe/eu-central" }),
};

/** Credits spent per workspace, so a test can see exactly what a manual check charged. */
const spentByOrg = new Map<string, number>();
const edition: Edition = {
  entitlements: () => ({
    ...unmetered,
    spendCredits: async (orgId: string, n: number) => {
      spentByOrg.set(orgId, (spentByOrg.get(orgId) ?? 0) + n);
      return n;
    },
    creditBalance: async (orgId: string) => ({
      limit: 1000, used: spentByOrg.get(orgId) ?? 0,
      periodStart: new Date(Date.UTC(2026, 0, 1)), periodEnd: new Date(Date.UTC(2027, 0, 1)),
    }),
  }),
};

describe.skipIf(!url)("monitor security", () => {
  const app = createApp(openDatabase, { edition });
  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ORIGIN}${path}`, init), env as never);
  const realFetch = globalThis.fetch;
  const answers: Record<string, { ok: boolean; statusCode?: number; latencyMs?: number; error?: string }> = {};

  beforeAll(() => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input instanceof Request ? input.url : input);
      if (!u.startsWith("https://probe.test/")) return realFetch(input, init);
      const a = answers[u.split("/").pop()!];
      if (!a) throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify(a), { headers: { "content-type": "application/json" } });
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
      body: JSON.stringify({ email: `monsec-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`, password: "correct horse battery", name: "Ada" }),
    });
    expect(su.status).toBe(200);
    const cookie = su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await raw(`/api${path}`, { method, headers: { cookie, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    return { call, cookie };
  }

  it("hides heartbeat tokens from members in list, detail and create responses", async () => {
    const db = openDatabase(url!, { max: 1 });
    try {
      const owner = await signedIn();
      const orgId = (await owner.call("GET", "/me")).body.organization.id as string;
      const hb = (await owner.call("POST", "/monitors", { name: "Cron", type: "heartbeat", intervalSec: 3600 })).body;
      expect(hb.heartbeatToken).toBeTruthy();
      expect((await raw(`/api/heartbeat/${hb.heartbeatToken}`)).status).toBe(200);
      // the owner still sees the token they configured the ping with
      expect((await owner.call("GET", `/monitors/${hb.id}`)).body.heartbeatToken).toBe(hb.heartbeatToken);

      // a second user joins the workspace as a plain member
      const email = `monsec-member-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
      const su = await raw("/api/auth/sign-up/email", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery", name: "Mel" }),
      });
      expect(su.status).toBe(200);
      await db.query(`update "user" set email_verified = true where email = $1`, [email]);
      const login = await raw("/api/auth/sign-in/email", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery" }),
      });
      expect(login.status).toBe(200);
      const memberCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
      const asMember = async (method: string, path: string, body?: unknown) => {
        const r = await raw(`/api${path}`, { method, headers: { cookie: memberCookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: r.status, body: (await r.json().catch(() => null)) as any, headers: r.headers };
      };
      const invite = await owner.call("POST", "/auth/organization/invite-member", { organizationId: orgId, email, role: "member" });
      expect(invite.status).toBe(200);
      expect((await asMember("POST", "/auth/organization/accept-invitation", { invitationId: invite.body.id })).status).toBe(200);
      const active = await asMember("POST", "/auth/organization/set-active", { organizationId: orgId });
      expect(active.status).toBe(200);
      const cookie2 = active.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") || memberCookie;
      const member = async (method: string, path: string, body?: unknown) => {
        const r = await raw(`/api${path}`, { method, headers: { cookie: cookie2, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: r.status, body: (await r.json().catch(() => null)) as any };
      };

      const list = (await member("GET", "/monitors")).body as any[];
      const listed = list.find((m) => m.id === hb.id);
      expect(listed).toBeTruthy();
      expect(listed.heartbeatToken).toBeFalsy();
      expect(JSON.stringify(list)).not.toContain(hb.heartbeatToken);
      const detail = (await member("GET", `/monitors/${hb.id}`)).body;
      expect(detail.heartbeatToken).toBeFalsy();
      expect(JSON.stringify(detail)).not.toContain(hb.heartbeatToken);
      const created = (await member("POST", "/monitors", { name: "Member cron", type: "heartbeat", intervalSec: 3600 })).body;
      expect(created.heartbeatToken).toBeFalsy();
    } finally {
      await db.close(1);
    }
  });

  it("rate limits heartbeat pings for one token", async () => {
    const { call } = await signedIn();
    const hb = (await call("POST", "/monitors", { name: "Flooded cron", type: "heartbeat", intervalSec: 3600 })).body;
    const statuses: number[] = [];
    for (let i = 0; i < 320 && !statuses.includes(429); i++) {
      statuses.push((await raw(`/api/heartbeat/${hb.heartbeatToken}`)).status);
    }
    expect(statuses[0]).toBe(200);
    expect(statuses).toContain(429);
    expect(statuses.filter((s) => s !== 429).every((s) => s === 200)).toBe(true);
  });

  it("does not charge for an unreachable probe, charges an attempted check, and rate limits manual checks", async () => {
    const { call } = await signedIn();
    const orgId = (await call("GET", "/me")).body.organization.id as string;
    const m = (await call("POST", "/monitors", { name: "Spot", type: "http", target: "https://example.com", regions: ["eu-central"] })).body;
    expect(m.id).toBeTruthy();

    const before = spentByOrg.get(orgId) ?? 0;
    const down = await call("POST", `/monitors/${m.id}/check`, { region: "eu-central" });
    expect(down.status).toBe(502);
    expect(down.body).toMatchObject({ code: "probe_unreachable", region: "eu-central" });
    expect(spentByOrg.get(orgId) ?? 0).toBe(before);

    answers["eu-central"] = { ok: true, statusCode: 200, latencyMs: 42 };
    const up = await call("POST", `/monitors/${m.id}/check`, { region: "eu-central" });
    expect(up.status).toBe(200);
    expect(spentByOrg.get(orgId) ?? 0).toBe(before + 1);
    delete answers["eu-central"];

    // repeated manual checks are refused with 429 once the allowance for this user is used up
    let saw429 = false;
    for (let i = 0; i < 25 && !saw429; i++) {
      saw429 = (await call("POST", `/monitors/${m.id}/check`, { region: "eu-central" })).status === 429;
    }
    expect(saw429).toBe(true);
    expect(spentByOrg.get(orgId) ?? 0).toBe(before + 1);
  });

  it("rejects alert channels from another project on create, patch, bulk and import", async () => {
    const { call } = await signedIn();
    const projects = (await call("GET", "/projects")).body as { id: string }[];
    const projectA = projects[0].id;
    const projectB = (await call("POST", "/projects", { name: "Other project" })).body.id as string;
    expect(projectB).toBeTruthy();

    const inB = (await call("POST", "/channels", { type: "email", name: "B mail", config: { to: "b@example.com" }, scope: "project" }, { "x-project-id": projectB })).body;
    expect(inB.projectId).toBe(projectB);
    const shared = (await call("POST", "/channels", { type: "email", name: "All mail", config: { to: "all@example.com" } })).body;
    expect(shared.projectId).toBeNull();

    const web = { name: "Cross", type: "http", target: "https://example.com" };
    const cross = await call("POST", "/monitors", { ...web, channelIds: [inB.id] });
    expect(cross.status).toBe(400);
    expect(cross.body).toMatchObject({ code: "channel_wrong_project" });
    const unknown = await call("POST", "/monitors", { ...web, channelIds: [crypto.randomUUID()] });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ code: "unknown_channel" });
    const ok = await call("POST", "/monitors", { ...web, channelIds: [shared.id] });
    expect(ok.status).toBe(201);
    expect(ok.body.channelIds).toContain(shared.id);

    const patched = await call("PATCH", `/monitors/${ok.body.id}`, { channelIds: [inB.id] });
    expect(patched.status).toBe(400);
    expect(patched.body).toMatchObject({ code: "channel_wrong_project" });
    expect((await call("PATCH", `/monitors/${ok.body.id}`, { channelIds: [inB.id, shared.id] })).status).toBe(400);
    expect((await call("GET", `/monitors/${ok.body.id}`)).body.channelIds).toEqual([shared.id]);

    const bulk = await call("POST", "/monitors/bulk", { ids: [ok.body.id], action: "add_channels", channelIds: [inB.id] });
    expect(bulk.status).toBe(400);
    expect((await call("GET", `/monitors/${ok.body.id}`)).body.channelIds).toEqual([shared.id]);

    const imported = await call("POST", "/monitors/import", [{ ...web, name: "Imported cross", channelIds: [inB.id] }]);
    expect(imported.status).toBe(400);
    expect(imported.body.report[0].error).toMatch(/another project/);
    const names = ((await call("GET", "/monitors")).body as any[]).map((m) => m.name);
    expect(names).not.toContain("Imported cross");
    expect((await call("POST", "/monitors/import", [{ ...web, name: "Imported fine", channelIds: [shared.id] }])).status).toBe(201);
    // the importing caller is in project A throughout
    expect(projectA).toBeTruthy();
  });
});
