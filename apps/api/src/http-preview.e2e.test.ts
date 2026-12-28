import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openDatabase } from "@openuptime/db-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import type { Edition } from "./edition";
import { unmetered } from "./entitlements";
import { configureNetGuard } from "./netguard";
import { MASK } from "./secrets";

const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "http://localhost:8787";
const env = {
  DATABASE_URL: url, BETTER_AUTH_SECRET: "http-preview-test-secret-not-for-production", BETTER_AUTH_URL: ORIGIN, WEB_ORIGIN: ORIGIN, CRON_SECRET: "cron",
  PROBE_SECRET: "probe-secret", PROBE_REGIONS: JSON.stringify({ "eu-central": "https://probe.test/api/probe/eu-central" }), ALLOW_PRIVATE_TARGETS: "true" as "true" | undefined,
};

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

describe.skipIf(!url)("HTTP monitor preview", () => {
  const app = createApp(openDatabase, { edition });
  const hits: { method?: string; url?: string; authorization?: string }[] = [];
  const server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined });
    if (req.url === "/slow") return setTimeout(() => res.end("late"), 3000);
    if (req.url === "/invalid") return res.end("{not-json");
    if (req.url === "/big") return res.end("x".repeat(40 * 1024));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      echo: req.headers.authorization ?? null,
      nested: { secret: "nested-secret", ok: false, count: 0, deleted: null },
      contact: "person@example.com",
    }));
  });
  let base = "";

  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ORIGIN}${path}`, init), env as never);
  async function signedIn() {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
    const su = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: `http-preview-${crypto.randomUUID()}@example.com`, password: "correct horse battery", name: "Preview" }),
    });
    expect(su.status).toBe(200);
    const cookie = su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await raw(`/api${path}`, { method, headers: { cookie, origin: ORIGIN, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => null)) as any, headers: r.headers, cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
    };
    return { call, cookie };
  }
  const preview = (call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any; headers?: Headers }>, body: Record<string, unknown>) => call("POST", "/monitors/http/preview", body);
  const count = async (db: ReturnType<typeof openDatabase>, sqlText: string, params: unknown[]) => Number((await db.query<{ n: number | string }>(sqlText, params))[0]?.n ?? 0);

  beforeAll(async () => {
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    configureNetGuard({});
    server.close();
  });

  it("runs one unsaved GET, redacts echoed credentials and writes no monitor, history or incident", async () => {
    const db = openDatabase(url!, { max: 1 });
    try {
      const owner = await signedIn();
      const orgId = (await owner.call("GET", "/me")).body.organization.id as string;
      const beforeHits = hits.length;
      const before = {
        monitors: await count(db, `select count(*)::int as n from monitor where organization_id = $1`, [orgId]),
        checks: await count(db, `select count(*)::int as n from check_result r join monitor m on m.id = r.monitor_id where m.organization_id = $1`, [orgId]),
        incidents: await count(db, `select count(*)::int as n from incident where organization_id = $1`, [orgId]),
        fieldEvents: await count(db, `select count(*)::int as n from field_change_event where organization_id = $1`, [orgId]),
        deliveries: await count(db, `select count(*)::int as n from alert_delivery where organization_id = $1`, [orgId]),
        notifications: await count(db, `select count(*)::int as n from mcp_alert_outbox where organization_id = $1`, [orgId]),
        credits: spentByOrg.get(orgId) ?? 0,
      };
      const rejected = await preview(owner.call, { target: `${base}/json`, method: "POST", requestBody: "must-not-be-sent", region: "auto" });
      expect(rejected.status).toBe(400);
      expect(rejected.headers?.get("cache-control")).toBe("no-store");
      expect(hits.length).toBe(beforeHits);
      const oversized = await preview(owner.call, {
        target: `${base}/json`, region: "auto",
        headers: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`x-pad-${i}`, "x".repeat(1900)])),
      });
      expect(oversized.status).toBe(413);
      expect(oversized.headers?.get("cache-control")).toBe("no-store");
      expect(hits.length).toBe(beforeHits);

      const secret = "fixture-secret-value";
      const r = await preview(owner.call, {
        target: `${base}/json`, region: "auto",
        headers: { Authorization: `Bearer ${secret}` },
        jsonAssertions: [
          { path: "$.nested.ok", op: "equals", value: "false", type: "boolean" },
          { path: "$.nested.count", op: "equals", value: "0", type: "number" },
          { path: "$.nested.deleted", op: "equals", value: "null", type: "null" },
        ],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.headers?.get("cache-control")).toBe("no-store");
      expect(r.body).toMatchObject({ ok: true, region: "auto", result: { ok: true, statusCode: 200 } });
      expect(typeof r.body.result.latencyMs).toBe("number");
      expect(r.body.result.responsePreview.truncated).toBe(false);
      expect(JSON.stringify(r.body)).not.toContain(secret);
      expect(JSON.stringify(r.body)).not.toContain("person@example.com");
      const body = JSON.parse(r.body.result.responsePreview.body);
      expect(body.echo).toBe("[redacted]");
      expect(body.nested).toMatchObject({ secret: "[redacted]", ok: false, count: 0, deleted: null });
      expect(hits.length).toBe(beforeHits + 1);
      expect(hits.at(-1)).toMatchObject({ method: "GET", url: "/json", authorization: `Bearer ${secret}` });
      expect(await count(db, `select count(*)::int as n from monitor where organization_id = $1`, [orgId])).toBe(before.monitors);
      expect(await count(db, `select count(*)::int as n from check_result r join monitor m on m.id = r.monitor_id where m.organization_id = $1`, [orgId])).toBe(before.checks);
      expect(await count(db, `select count(*)::int as n from incident where organization_id = $1`, [orgId])).toBe(before.incidents);
      expect(await count(db, `select count(*)::int as n from field_change_event where organization_id = $1`, [orgId])).toBe(before.fieldEvents);
      expect(await count(db, `select count(*)::int as n from alert_delivery where organization_id = $1`, [orgId])).toBe(before.deliveries);
      expect(await count(db, `select count(*)::int as n from mcp_alert_outbox where organization_id = $1`, [orgId])).toBe(before.notifications);
      expect(spentByOrg.get(orgId)).toBe(before.credits + 1);

      const wrongNull = await preview(owner.call, {
        target: `${base}/json`, region: "auto",
        jsonAssertions: [{ path: "$.nested.count", op: "equals", value: "null", type: "null" }],
      });
      expect(wrongNull.status).toBe(200);
      expect(wrongNull.body.result).toMatchObject({ ok: false, statusCode: 200 });
      expect(wrongNull.body.result.error).toContain("null");

      const secretFailure = await preview(owner.call, {
        target: `${base}/json`, region: "auto",
        jsonAssertions: [{ path: "$.nested.secret", op: "equals", value: "expected-secret" }],
      });
      expect(secretFailure.status).toBe(200);
      expect(secretFailure.body.result.ok).toBe(false);
      expect(secretFailure.body.result.error).toContain("[redacted]");
      expect(JSON.stringify(secretFailure.body)).not.toContain("nested-secret");
      expect(JSON.stringify(secretFailure.body)).not.toContain("expected-secret");
    } finally {
      await db.close(1);
    }
  });

  it("lets members use caller-supplied headers but never stored masked headers", async () => {
    const db = openDatabase(url!, { max: 1 });
    try {
      const owner = await signedIn();
      const memberUser = await signedIn();
      const orgId = (await owner.call("GET", "/me")).body.organization.id as string;
      const memberId = (await memberUser.call("GET", "/me")).body.userId as string;
      await db.query(`insert into member (id, organization_id, user_id, role, created_at) values ($1, $2, $3, 'member', now())`, [crypto.randomUUID(), orgId, memberId]);
      const active = await memberUser.call("POST", "/auth/organization/set-active", { organizationId: orgId });
      expect(active.status).toBe(200);
      const memberCookie = active.cookie || memberUser.cookie;
      const member = async (method: string, path: string, body?: unknown) => {
        const r = await raw(`/api${path}`, { method, headers: { cookie: memberCookie, origin: ORIGIN, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: r.status, body: (await r.json().catch(() => null)) as any };
      };

      const secret = "stored-fixture-secret";
      const mon = await owner.call("POST", "/monitors", { name: "Protected", type: "http", target: `${base}/json`, headers: { Authorization: `Bearer ${secret}` }, changePaths: ["$.nested.count"] });
      expect(mon.status, JSON.stringify(mon.body)).toBe(201);
      const baseline = { "$.nested.count": { found: true, value: 0 } };
      await db.query(`update monitor set change_baseline = $2::jsonb, change_history_since = now() where id = $1`, [mon.body.id, JSON.stringify(baseline)]);
      expect((await member("GET", `/monitors/${mon.body.id}`)).body.headers).toEqual({ Authorization: MASK });

      const beforeHits = hits.length;
      const beforeWrites = {
        monitors: await count(db, `select count(*)::int as n from monitor where organization_id = $1`, [orgId]),
        checks: await count(db, `select count(*)::int as n from check_result r join monitor m on m.id = r.monitor_id where m.organization_id = $1`, [orgId]),
        incidents: await count(db, `select count(*)::int as n from incident where organization_id = $1`, [orgId]),
        fieldEvents: await count(db, `select count(*)::int as n from field_change_event where organization_id = $1`, [orgId]),
        deliveries: await count(db, `select count(*)::int as n from alert_delivery where organization_id = $1`, [orgId]),
        notifications: await count(db, `select count(*)::int as n from mcp_alert_outbox where organization_id = $1`, [orgId]),
      };
      const denied = await member("POST", "/monitors/http/preview", { monitorId: mon.body.id, target: `${base}/json`, headers: { Authorization: MASK }, region: "auto" });
      expect(denied).toMatchObject({ status: 403, body: { code: "protected_request_headers" } });
      expect(hits.length).toBe(beforeHits);

      const own = await preview(member, { target: `${base}/json`, headers: { Authorization: "Bearer member-supplied-value" }, region: "auto" });
      expect(own.status).toBe(200);
      expect(hits.at(-1)?.authorization).toBe("Bearer member-supplied-value");
      expect(JSON.stringify(own.body)).not.toContain("member-supplied-value");

      const allowed = await owner.call("POST", "/monitors/http/preview", { monitorId: mon.body.id, target: `${base}/json`, headers: { Authorization: MASK }, region: "auto" });
      expect(allowed.status).toBe(200);
      expect(hits.at(-1)?.authorization).toBe(`Bearer ${secret}`);
      expect(JSON.stringify(allowed.body)).not.toContain(secret);
      expect(await count(db, `select count(*)::int as n from monitor where organization_id = $1`, [orgId])).toBe(beforeWrites.monitors);
      expect(await count(db, `select count(*)::int as n from check_result r join monitor m on m.id = r.monitor_id where m.organization_id = $1`, [orgId])).toBe(beforeWrites.checks);
      expect(await count(db, `select count(*)::int as n from incident where organization_id = $1`, [orgId])).toBe(beforeWrites.incidents);
      expect(await count(db, `select count(*)::int as n from field_change_event where organization_id = $1`, [orgId])).toBe(beforeWrites.fieldEvents);
      expect(await count(db, `select count(*)::int as n from alert_delivery where organization_id = $1`, [orgId])).toBe(beforeWrites.deliveries);
      expect(await count(db, `select count(*)::int as n from mcp_alert_outbox where organization_id = $1`, [orgId])).toBe(beforeWrites.notifications);
      expect((await db.repo.getMonitor(orgId, mon.body.id, null))?.changeBaseline).toEqual(baseline);
    } finally {
      await db.close(1);
    }
  });

  it("returns invalid and truncated bodies safely without offering them as complete JSON", async () => {
    const owner = await signedIn();
    const invalid = await preview(owner.call, { target: `${base}/invalid`, region: "auto" });
    expect(invalid.status, JSON.stringify(invalid.body)).toBe(200);
    expect(invalid.body.result.responsePreview).toEqual({ body: "{not-json", truncated: false });
    const big = await preview(owner.call, { target: `${base}/big`, region: "auto" });
    expect(big.status).toBe(200);
    expect(big.body.result.responsePreview.truncated).toBe(true);
    expect(new TextEncoder().encode(big.body.result.responsePreview.body).byteLength).toBeLessThanOrEqual(16 * 1024);
  });

  it("reports timeouts, blocked targets and unavailable regions without turning them into checks", async () => {
    const owner = await signedIn();
    const orgId = (await owner.call("GET", "/me")).body.organization.id as string;
    const credits = spentByOrg.get(orgId) ?? 0;
    const timeout = await preview(owner.call, { target: `${base}/slow`, timeoutMs: 1000, region: "auto" });
    expect(timeout.status, JSON.stringify(timeout.body)).toBe(200);
    expect(timeout.body.result).toMatchObject({ ok: false });
    expect(timeout.body.result.statusCode).toBeUndefined();
    expect(timeout.body.result.responsePreview).toBeUndefined();
    expect(typeof timeout.body.result.error).toBe("string");
    expect(spentByOrg.get(orgId)).toBe(credits + 1);

    env.ALLOW_PRIVATE_TARGETS = undefined;
    try {
      const blocked = await preview(owner.call, { target: `${base}/json`, region: "auto" });
      expect(blocked).toMatchObject({ status: 400, body: { code: "target_not_allowed" } });
    } finally {
      env.ALLOW_PRIVATE_TARGETS = "true";
    }

    const unknown = await preview(owner.call, { target: "https://example.com/", region: "nowhere" });
    expect(unknown).toMatchObject({ status: 400, body: { code: "unknown_region" } });
    expect(unknown.headers?.get("cache-control")).toBe("no-store");

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connect ECONNREFUSED"); }));
    try {
      const unreachable = await preview(owner.call, { target: "https://example.com/", region: "eu-central" });
      expect(unreachable).toMatchObject({ status: 502, body: { code: "probe_unreachable", region: "eu-central" } });
      expect(unreachable.headers?.get("cache-control")).toBe("no-store");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(spentByOrg.get(orgId)).toBe(credits + 1);
  });

  it("refuses an exhausted credit allowance before the target is requested", async () => {
    const owner = await signedIn();
    const orgId = (await owner.call("GET", "/me")).body.organization.id as string;
    spentByOrg.set(orgId, 1000);
    const beforeHits = hits.length;
    const refused = await preview(owner.call, { target: `${base}/json`, region: "auto" });
    expect(refused).toMatchObject({ status: 402, body: { code: "credits_exhausted" } });
    expect(hits.length).toBe(beforeHits);
    expect(spentByOrg.get(orgId)).toBe(1000);
  });

  it("rate limits previews in the manual-check allowance before spending more credits", async () => {
    const owner = await signedIn();
    const orgId = (await owner.call("GET", "/me")).body.organization.id as string;
    const beforeHits = hits.length;
    const beforeCredits = spentByOrg.get(orgId) ?? 0;
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await preview(owner.call, { target: `${base}/invalid`, region: "auto" })).status);
    expect(statuses.slice(0, 20)).toEqual(Array(20).fill(200));
    expect(statuses[20]).toBe(429);
    expect(hits.length).toBe(beforeHits + 20);
    expect(spentByOrg.get(orgId)).toBe(beforeCredits + 20);
  });
});
