import { openDatabase } from "@openuptime/db-pg";
import type { Plan } from "./entitlements";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { unmetered } from "./entitlements";
import { refreshDueInventories } from "./inventory";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "inventory-test-secret-not-for-production", BETTER_AUTH_URL: origin, WEB_ORIGIN: origin };

type Reply = (url: string, init?: RequestInit) => Response | Promise<Response>;
const inventoryUrl = "https://1.1.1.1/inventory.json";
const services = (...entries: Record<string, unknown>[]) => JSON.stringify({ version: 1, services: entries });
const service = (id: string, name: string, path = "/health", extra: Record<string, unknown> = {}) =>
  ({ id, name, target: `https://1.1.1.1${path}`, ...extra });

describe.skipIf(!url)("JSON monitor inventories", () => {
  const db = url ? openDatabase(url, { max: 3 }) : null;
  const app = createApp(openDatabase);
  let reply: Reply = () => new Response("not configured", { status: 404 });
  let calls: { url: string; headers: Headers }[] = [];
  const createdInventories: string[] = [];
  let planValue: Plan | null = null;
  const dynamic = createApp(openDatabase, {
    edition: { entitlements: () => ({ ...unmetered, plan: async () => planValue }) },
  });

  beforeAll(async () => {
    await db!.migrate();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      calls.push({ url: target, headers });
      if (target.startsWith("https://1.1.1.1/inventory") || target.startsWith("https://8.8.8.8/")) return reply(target, init);
      throw new Error(`Unexpected outbound fetch in inventory test: ${target}`);
    });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (db && createdInventories.length) {
      await db.query("update monitor_inventory set refresh_enabled = false, next_refresh_at = null where id = any($1::uuid[])", [createdInventories]).catch(() => {});
    }
    await db?.close(1);
  });
  beforeEach(() => {
    calls = [];
    planValue = null;
  });

  async function account(use = app) {
    const signup = await use.fetch(new Request(origin + "/api/auth/sign-up/email", {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email: `inventory-${crypto.randomUUID()}@example.com`, password: "correct horse battery", name: "Inventory" }),
    }), env as never);
    expect(signup.status).toBe(200);
    const payload = await signup.clone().json() as { user: { id: string } };
    const cookie = signup.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await use.fetch(new Request(origin + "/api" + path, {
        method,
        headers: { origin, "content-type": "application/json", ...headers, cookie: headers.cookie ? `${cookie}; ${headers.cookie}` : cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      }), env as never);
      const text = await res.text();
      let parsed: unknown = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
      return { status: res.status, body: parsed as any, headers: res.headers };
    };
    const me = await call("GET", "/me");
    return { call, cookie, userId: payload.user.id, orgId: me.body.organization.id as string };
  }

  const createInventory = async (call: Awaited<ReturnType<typeof account>>["call"], extra: Record<string, unknown> = {}) => {
    const result = await call("POST", "/monitors/inventories", { name: "Production inventory", source: "inventory:prod", url: inventoryUrl, ...extra });
    if (result.status === 201 && result.body?.id) createdInventories.push(result.body.id);
    return result;
  };

  const preview = (call: Awaited<ReturnType<typeof account>>["call"], id: string, headers: Record<string, string> = {}) =>
    call("POST", `/monitors/inventories/${id}/preview`, undefined, headers);
  const apply = (call: Awaited<ReturnType<typeof account>>["call"], id: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    call("POST", `/monitors/inventories/${id}/apply`, body, headers);

  it("validates the connection, masks credentials and reserves a dedicated source namespace", async () => {
    const { call, orgId } = await account();
    reply = () => Response.json(JSON.parse(services(service("api", "API"))));
    const badUrl = await createInventory(call, { url: "http://1.1.1.1/inventory.json" });
    expect(badUrl.status).toBe(400);
    expect(badUrl.body.code).toBe("inventory_url_not_allowed");
    expect((await createInventory(call, { url: "https://127.0.0.1/inventory.json" })).status).toBe(400);
    expect((await createInventory(call, { headers: { Host: "evil.example" } })).status).toBe(400);
    expect((await createInventory(call, { headers: { Authorization: "••••••••" } })).status).toBe(400);
    expect((await createInventory(call, { source: "bad namespace" })).status).toBe(400);

    const created = await createInventory(call, { headers: { Authorization: "Bearer inventory-secret" } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ source: "inventory:prod", refreshEnabled: false, refreshIntervalSec: 3600, headers: { Authorization: "••••••••" } });
    expect(JSON.stringify(created.body)).not.toContain("inventory-secret");
    const stored = await db!.query<{ headers: Record<string, string> }>("select headers from monitor_inventory where id = $1", [created.body.id]);
    expect(stored[0].headers).toEqual({ Authorization: "Bearer inventory-secret" });

    // the source namespace belongs to this inventory only
    expect((await createInventory(call, { source: "inventory:prod" })).status).toBe(409);
    expect((await call("POST", "/monitors/import", { source: "inventory:prod", monitors: [service("manual", "Manual")] })).status).toBe(409);
    const existing = await call("POST", "/monitors/import", { source: "inventory:old", monitors: [service("legacy", "Legacy")] });
    expect(existing.status).toBe(201);
    expect((await createInventory(call, { source: "inventory:old" })).status).toBe(409);

    const patched = await call("PATCH", `/monitors/inventories/${created.body.id}`, { headers: { Authorization: "••••••••", "X-Env": "prod" }, refreshEnabled: true, refreshIntervalSec: 300 });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ headers: { Authorization: "••••••••", "X-Env": "••••••••" }, refreshEnabled: true, refreshIntervalSec: 300 });
    expect(patched.body.nextRefreshAt).toBeTruthy();
    expect((await call("PATCH", `/monitors/inventories/${created.body.id}`, { source: "inventory:other" })).status).toBe(400);
    expect((await call("PATCH", `/monitors/inventories/${created.body.id}`, { url: "http://1.1.1.1/inventory.json" })).status).toBe(400);
    const headersAfter = await db!.query<{ headers: Record<string, string> }>("select headers from monitor_inventory where id = $1", [created.body.id]);
    expect(headersAfter[0].headers).toEqual({ Authorization: "Bearer inventory-secret", "X-Env": "prod" });

    // a plain member can read masked connections but cannot manage or apply them
    const member = await account();
    await db!.query("insert into member (id, organization_id, user_id, role, created_at) values ($1,$2,$3,'member',now())", [crypto.randomUUID(), orgId, member.userId]);
    const active = await app.fetch(new Request(origin + "/api/auth/organization/set-active", {
      method: "POST", headers: { origin, "content-type": "application/json", cookie: member.cookie },
      body: JSON.stringify({ organizationId: orgId }),
    }), env as never);
    expect(active.status).toBe(200);
    const refreshed = active.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ") || member.cookie;
    const memberCall = (method: string, path: string, body?: unknown) => member.call(method, path, body, { cookie: refreshed });
    expect((await memberCall("GET", "/monitors/inventories")).status).toBe(200);
    expect((await preview(memberCall, created.body.id)).status).toBe(403);
    expect((await memberCall("PATCH", `/monitors/inventories/${created.body.id}`, { name: "Nope" })).status).toBe(403);
  });

  it("requires fresh headers when moving a connection to another origin", async () => {
    const { call } = await account();
    const created = await createInventory(call, { headers: { Authorization: "Bearer inventory-fixture" } });
    const path = `/monitors/inventories/${created.body.id}`;
    const url = "https://8.8.8.8/new.json";
    expect((await call("PATCH", path, { url })).status).toBe(400);
    expect((await call("PATCH", path, { url, headers: created.body.headers })).status).toBe(400);
    expect((await call("PATCH", path, { url, headers: {} })).status).toBe(200);
    reply = () => new Response(services(service("a", "A")));
    expect((await preview(call, created.body.id)).status).toBe(200);
    expect(calls.at(-1)?.headers.has("authorization")).toBe(false);
  });

  it("rejects a connection change that races the apply fetch", async () => {
    const { call } = await account();
    const { id } = (await createInventory(call)).body;
    const document = services(service("a", "A"));
    reply = () => new Response(document);
    const { destination, previewToken } = (await preview(call, id)).body;
    reply = async () => {
      const edit = await call("PATCH", `/monitors/inventories/${id}`, { url: "https://1.1.1.1/inventory-v2" });
      expect(edit.status).toBe(200);
      return new Response(document);
    };
    const result = await apply(call, id, { destination, previewToken });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe("inventory_preview_stale");
    expect((await call("GET", "/monitors")).body).toEqual([]);
  });

  it("checks the actual merged request and keeps omitted local names and credentials in place", async () => {
    const { call } = await account();
    const { id } = (await createInventory(call)).body;
    const target = "https://1.1.1.1/health";
    reply = () => new Response(services(service("a", "Local", "/health", { method: "POST", requestBody: "fixture", headers: { "X-Local": "fixture" } })));
    const { destination, previewToken } = (await preview(call, id)).body;
    expect((await apply(call, id, { destination, previewToken })).status).toBe(200);
    reply = () => new Response(services({ id: "a", target, intervalSec: 120 }));
    const { body } = await preview(call, id);
    expect(body.edits[0].changes.map((c: { field: string }) => c.field)).toEqual(["intervalSec"]);
    expect(body.edits[0].name).toBe("Local");
    reply = () => new Response(services({ id: "a", target, method: "GET" }));
    expect((await preview(call, id)).body).toMatchObject({ edits: [], skipped: [expect.objectContaining({ sourceId: "a" })] });
    reply = () => new Response(services({ id: "a", target: "https://8.8.8.8/health" }));
    const blocked = await preview(call, id);
    expect(blocked.body).toMatchObject({ edits: [], conflicts: [expect.objectContaining({ sourceId: "a" })] });
    expect(JSON.stringify(blocked.body)).not.toContain("fixture");
    reply = () => new Response(services({ id: "a", target: "https://8.8.8.8/health", method: "GET", headers: {}, requestBody: null }));
    const clear = await preview(call, id);
    expect(clear.body.edits[0].changes).toContainEqual({ field: "requestBody", from: "••••••••", to: null });
    expect((await apply(call, id, { destination, previewToken: clear.body.previewToken })).status).toBe(200);
    expect((await call("GET", "/monitors")).body[0]).toMatchObject({ name: "Local", headers: {}, requestBody: null, method: "GET" });
  });

  it("requires a new preview when the effective plan-adjusted changes differ", async () => {
    const { call } = await account(dynamic);
    const { id } = (await createInventory(call)).body;
    reply = () => new Response(services(service("a", "A", "/a", { intervalSec: 60 })));
    const { destination, previewToken } = (await preview(call, id)).body;
    planValue = { id: "limited", name: "Limited", maxActiveMonitors: 5, minIntervalSec: 600, maxRegions: 1, upgradeUrl: "/upgrade" };
    expect((await apply(call, id, { destination, previewToken })).status).toBe(409);
    expect((await call("GET", "/monitors")).body).toEqual([]);
  });

  it("previews, applies idempotently, renames in place, keeps local fields and explicit removals", async () => {
    const { call } = await account();
    const inventory = await createInventory(call, { headers: { Authorization: "Bearer inventory-secret" } });
    expect(inventory.status).toBe(201);
    const id = inventory.body.id;
    reply = () => Response.json(JSON.parse(services(
      service("web", "Website", "/health", { tags: ["prod"] }),
      service("api", "API", "/api", { keyword: "ok" }),
    )));

    const first = await preview(call, id);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ preview: true, autoChannelCount: 0 });
    expect(first.body.additions.map((a: any) => a.sourceId)).toEqual(["web", "api"]);
    expect(first.body.missing).toEqual([]);
    expect(first.body.previewToken).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(first.body)).not.toContain("inventory-secret");
    expect((await call("GET", "/monitors")).body).toEqual([]);

    const wrongProject = await apply(call, id, { destination: { organizationId: first.body.destination.organizationId, projectId: crypto.randomUUID() }, previewToken: first.body.previewToken });
    expect(wrongProject.status).toBe(409);
    expect((await call("GET", "/monitors")).body).toEqual([]);

    const done = await apply(call, id, { destination: first.body.destination, previewToken: first.body.previewToken });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ applied: true, created: 2, updated: 0, removed: 0 });
    // the same apply retried is an idempotent no-op
    const replay = await apply(call, id, { destination: first.body.destination, previewToken: first.body.previewToken });
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ applied: true, created: 0, updated: 0, removed: 0 });
    let monitors = (await call("GET", "/monitors")).body;
    expect(monitors).toHaveLength(2);
    const web = monitors.find((m: any) => m.importSourceId === "web");
    const api = monitors.find((m: any) => m.importSourceId === "api");
    expect(web).toMatchObject({ name: "Website", importSource: "inventory:prod", tags: ["prod"], headers: {} });
    expect(api).toMatchObject({ name: "API", keyword: "ok" });
    // inventory source credentials never become monitor credentials
    expect(JSON.stringify(monitors)).not.toContain("inventory-secret");

    await db!.query("insert into check_result (monitor_id, ok, checked_at) values ($1, true, now())", [web.id]);
    const manual = await call("POST", "/monitors", { name: "Made in app", type: "http", target: "https://1.1.1.1/manual" });
    expect(manual.status).toBe(201);
    // applying the same inventory again is a no-op
    const again = await preview(call, id);
    expect(again.body).toMatchObject({ additions: [], edits: [], missing: [], canApply: false });
    expect(again.body.unchanged.map((u: any) => u.sourceId).sort()).toEqual(["api", "web"]);
    const againApply = await apply(call, id, { destination: again.body.destination, previewToken: again.body.previewToken });
    expect(againApply.status).toBe(200);
    expect(againApply.body).toMatchObject({ created: 0, updated: 0, removed: 0 });
    expect((await call("GET", "/monitors")).body).toHaveLength(3);
    // local edits stay local when the next feed omits those fields
    expect((await call("PATCH", `/monitors/${web.id}`, { tags: ["local"], headers: { "X-Local": "1" } })).status).toBe(200);

    // rename/target edit keeps the monitor row and its history; omitted fields stay local; api disappears as missing, kept
    reply = () => Response.json(JSON.parse(services(
      service("web", "Website 2", "/health-v2", { intervalSec: 120 }),
    )));
    const changed = await preview(call, id);
    expect(changed.body.edits).toEqual([expect.objectContaining({
      sourceId: "web", monitorId: web.id,
      changes: expect.arrayContaining([
        expect.objectContaining({ field: "name", from: "Website", to: "Website 2" }),
        expect.objectContaining({ field: "target" }),
        expect.objectContaining({ field: "intervalSec" }),
      ]),
    })]);
    expect(changed.body.missing).toEqual([expect.objectContaining({ sourceId: "api", monitorId: api.id })]);
    const changedApply = await apply(call, id, { destination: changed.body.destination, previewToken: changed.body.previewToken });
    expect(changedApply.status).toBe(200);
    expect(changedApply.body).toMatchObject({ created: 0, updated: 1, removed: 0 });
    monitors = (await call("GET", "/monitors")).body;
    expect(monitors).toHaveLength(3);
    const renamed = monitors.find((m: any) => m.id === web.id);
    expect(renamed).toMatchObject({ name: "Website 2", target: "https://1.1.1.1/health-v2", intervalSec: 120, tags: ["local"], headers: { "X-Local": "1" } });
    expect(monitors.find((m: any) => m.id === api.id)).toBeTruthy();
    expect(monitors.find((m: any) => m.id === manual.body.id)).toMatchObject({ name: "Made in app" });
    expect((await db!.query<{ n: number }>("select count(*)::int as n from check_result where monitor_id = $1", [web.id]))[0].n).toBe(1);

    // feed goes from two services to one and back: the returning service keeps its original monitor identity
    reply = () => Response.json(JSON.parse(services(
      service("web", "Website 2", "/health-v2", { intervalSec: 120 }),
      service("api", "API", "/api", { keyword: "ok" }),
    )));
    const back = await preview(call, id);
    expect(back.body).toMatchObject({ additions: [], edits: [], missing: [] });
    expect(back.body.unchanged.map((u: any) => u.sourceId).sort()).toEqual(["api", "web"]);
    const backApply = await apply(call, id, { destination: back.body.destination, previewToken: back.body.previewToken });
    expect(backApply.status).toBe(200);
    expect(backApply.body).toMatchObject({ created: 0, updated: 0, removed: 0 });
    expect((await call("GET", "/monitors")).body.find((m: any) => m.importSourceId === "api").id).toBe(api.id);
    expect((await call("GET", "/monitors")).body.find((m: any) => m.importSourceId === "api").id).toBe(api.id);

    // a stale preview cannot apply a changed project or changed feed
    const beforeStale = (await call("GET", "/monitors")).body;
    const stalePreview = await preview(call, id);
    reply = () => Response.json(JSON.parse(services(service("api", "API renamed", "/api", { keyword: "ok" }))));
    const stale = await apply(call, id, { destination: stalePreview.body.destination, previewToken: stalePreview.body.previewToken });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("inventory_preview_stale");
    expect((await call("GET", "/monitors")).body.map((m: any) => m.name).sort()).toEqual(beforeStale.map((m: any) => m.name).sort());

    // removals are explicit: missing monitors are kept unless named, and manually created monitors stay untouched
    const missingPreview = await preview(call, id);
    expect(missingPreview.body.missing.map((m: any) => m.sourceId)).toEqual(["web"]);
    const stillThere = await apply(call, id, { destination: missingPreview.body.destination, previewToken: missingPreview.body.previewToken });
    expect(stillThere.status).toBe(200);
    expect((await call("GET", "/monitors")).body).toHaveLength(3);
    const removePreview = await preview(call, id);
    const removed = await apply(call, id, { destination: removePreview.body.destination, previewToken: removePreview.body.previewToken, remove: ["web"] });
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ removed: 1, created: 0, updated: 0 });
    monitors = (await call("GET", "/monitors")).body;
    expect(monitors.find((m: any) => m.id === web.id)).toBeFalsy();
    expect(monitors.find((m: any) => m.id === manual.body.id)).toBeTruthy();
    // a still-present service cannot be removed in the same request
    const presentPreview = await preview(call, id);
    const refuseRemoval = await apply(call, id, { destination: presentPreview.body.destination, previewToken: presentPreview.body.previewToken, remove: ["api"] });
    expect(refuseRemoval.status).toBe(400);
    expect(refuseRemoval.body.code).toBe("inventory_removal_not_missing");
  });

  it("never moves a monitor off the project's own outbound probe", async () => {
    const { call } = await account();
    const region = `office-${crypto.randomUUID().slice(0, 8)}`;
    const enrolled = await call("POST", "/probes", { name: "Office network", region });
    expect(enrolled.status).toBe(201);
    const id = (await createInventory(call)).body.id;

    // a new entry, an exported private monitor and one whose region was chosen here after an earlier sync
    reply = () => Response.json(JSON.parse(services(service("local", "Local"))));
    const first = await preview(call, id);
    expect((await apply(call, id, { destination: first.body.destination, previewToken: first.body.previewToken })).status).toBe(200);
    const [local] = (await call("GET", "/monitors")).body as { id: string }[];
    expect((await call("PATCH", `/monitors/${local.id}`, { regions: [region] })).status).toBe(200);
    const feed = [service("local", "Renamed", "/health", { regions: ["auto"] }), service("named", "Named", "/a", { regions: [region] }), service("export", "Export", "/b", { outboundOnly: true })];
    reply = () => Response.json(JSON.parse(services(...feed)));
    const named = await preview(call, id);
    expect(named.body.skipped.map((s: { sourceId: string }) => s.sourceId)).toEqual(["named", "export"]);

    // leaving the region out keeps it local, so the row is skipped rather than applied with another region
    reply = () => Response.json(JSON.parse(services(service("local", "Renamed"), ...feed.slice(1))));
    const kept = await preview(call, id);
    expect(kept.body).toMatchObject({ additions: [], edits: [], missing: [], canApply: false });
    expect(kept.body.skipped).toHaveLength(3);
    expect(kept.body.skipped[0].error).toMatch(/outbound probes/);

    // the region stays reserved after the probe is revoked
    expect((await call("DELETE", `/probes/${enrolled.body.probe.id}`)).status).toBeLessThan(300);
    expect((await preview(call, id)).body.skipped).toHaveLength(3);
    const monitors = (await call("GET", "/monitors")).body as { regions: string[] }[];
    expect(monitors.map((m) => m.regions)).toEqual([[region]]);
  });

  it("skips invalid rows, rejects duplicate IDs and checks redirect destinations without forwarding credentials", async () => {
    const { call } = await account();
    const inventory = await createInventory(call, { headers: { Authorization: "Bearer inventory-secret" } });
    const id = inventory.body.id;

    reply = () => Response.json(JSON.parse(services(service("dup", "One"), service(" dup ", "Two"))));
    const duplicate = await preview(call, id);
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.error).toMatch(/Duplicate service ID/i);
    expect((await call("GET", `/monitors/inventories/${id}`)).body.lastError).toMatch(/Duplicate service ID/i);

    reply = () => Response.json(JSON.parse(services(
      service("good", "Good"),
      { id: "private", name: "Private", target: "http://127.0.0.1/admin" },
      service("cred", "Cred", "/x", { basic_auth_user: "u" }),
      { name: "No ID", target: "https://1.1.1.1/no-id" },
      service("tcp", "TCP", "/x", { type: "tcp" }),
      service("masked", "Masked", "/x", { headers: { Authorization: "••••••••" } }),
      { id: "relative", name: "Relative", target: "not-a-url" },
    )));
    const mixed = await preview(call, id);
    expect(mixed.status).toBe(200);
    expect(mixed.body.additions.map((a: any) => a.sourceId)).toEqual(["good"]);
    expect(mixed.body.skipped.map((s: any) => s.sourceId ?? null)).toEqual(["private", "cred", null, "tcp", "masked", "relative"]);
    expect(mixed.body.skipped.every((s: any) => typeof s.error === "string" && s.error.length > 0)).toBe(true);
    expect(JSON.stringify(mixed.body)).not.toContain("inventory-secret");
    const applied = await apply(call, id, { destination: mixed.body.destination, previewToken: mixed.body.previewToken });
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({ created: 1, updated: 0 });
    expect((await call("GET", "/monitors")).body.map((m: any) => m.importSourceId)).toEqual(["good"]);

    // redirects: credentials are sent only to the original origin, and the redirected document is validated and applied
    reply = (target) => target.startsWith("https://1.1.1.1/")
      ? new Response(null, { status: 302, headers: { location: "https://8.8.8.8/redirected.json" } })
      : Response.json(JSON.parse(services(service("redirected", "Redirected"))));
    calls = [];
    const redirected = await preview(call, id);
    expect(redirected.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[0].headers.get("authorization")).toBe("Bearer inventory-secret");
    expect(calls[1].headers.get("authorization")).toBeNull();
    expect(redirected.body.additions.map((a: any) => a.sourceId)).toEqual(["redirected"]);

    reply = () => new Response(null, { status: 302, headers: { location: "http://1.1.1.1/insecure.json" } });
    const downgrade = await preview(call, id);
    expect(downgrade.status).toBe(502);
    expect(downgrade.body.error).toMatch(/https:\/\//i);

    reply = () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/private.json" } });
    const forbidden = await preview(call, id);
    expect(forbidden.status).toBe(502);
    expect(forbidden.body.error).toMatch(/not allowed/i);
    // earlier monitors were never paused or deleted by failed retrievals
    const monitors = (await call("GET", "/monitors")).body;
    expect(monitors.map((m: any) => m.importSourceId)).toEqual(["good"]);
    expect(monitors.every((m: any) => !m.paused)).toBe(true);
  });

  it("keeps monitors and the last successful sync across timeouts, invalid or empty documents and incomplete fetches", async () => {
    const { call } = await account();
    const inventory = await createInventory(call);
    const id = inventory.body.id;
    reply = () => Response.json(JSON.parse(services(service("web", "Website"), service("api", "API", "/api"))));
    const p = await preview(call, id);
    expect(p.status).toBe(200);
    const firstApply = await apply(call, id, { destination: p.body.destination, previewToken: p.body.previewToken });
    expect(firstApply.status).toBe(200);
    const synced = (await call("GET", `/monitors/inventories/${id}`)).body;
    expect(synced.lastSyncedAt).toBeTruthy();
    expect(synced.lastError).toBeNull();
    const stableSyncedAt = synced.lastSyncedAt;

    const failures: [string, Reply, number, RegExp][] = [
      ["invalid JSON", () => new Response("{", { headers: { "content-type": "application/json" } }), 400, /not valid JSON/i],
      ["empty response", () => new Response(""), 502, /empty/i],
      ["timeout", () => Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })), 502, /timed out/i],
      ["incomplete", () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"services":[')); controller.error(new Error("closed")); },
      })), 502, /incomplete/i],
      ["server error", () => new Response("down", { status: 503 }), 502, /HTTP 503/],
      ["empty list", () => Response.json({ services: [] }), 400, /no services/i],
    ];
    for (const [label, failure, status, message] of failures) {
      reply = failure;
      const result = await preview(call, id);
      expect(result.status, label).toBe(status);
      expect(result.body.error, label).toMatch(message);
      const inventoryNow = (await call("GET", `/monitors/inventories/${id}`)).body;
      expect(inventoryNow.lastError, label).toMatch(message);
      expect(inventoryNow.lastSyncedAt, label).toBe(stableSyncedAt);
      const monitors = (await call("GET", "/monitors")).body;
      expect(monitors, label).toHaveLength(2);
      expect(monitors.every((m: any) => !m.paused), label).toBe(true);
    }

    // a later successful preview clears the failure reason, and applying updates lastSyncedAt
    reply = () => Response.json(JSON.parse(services(service("web", "Website"), service("api", "API", "/api"))));
    const good = await preview(call, id);
    expect(good.status).toBe(200);
    const afterGood = (await call("GET", `/monitors/inventories/${id}`)).body;
    expect(afterGood.lastError).toBeNull();
    expect(afterGood.lastErrorAt).toBeNull();
    expect(afterGood.lastFetchedAt).toBeTruthy();
    const applied = await apply(call, id, { destination: good.body.destination, previewToken: good.body.previewToken });
    expect(applied.status).toBe(200);
    const final = (await call("GET", `/monitors/inventories/${id}`)).body;
    expect(Date.parse(final.lastSyncedAt)).toBeGreaterThanOrEqual(Date.parse(stableSyncedAt));
  });

  it("rechecks capacity, interval limits, destination and project access on apply", async () => {
    const { call, orgId } = await account(dynamic);
    planValue = { id: "one", name: "One", maxActiveMonitors: 1, minIntervalSec: 300, maxRegions: 1, upgradeUrl: "/upgrade" };
    const inventory = await createInventory(call);
    const id = inventory.body.id;
    reply = () => Response.json(JSON.parse(services(
      service("a", "A", "/a", { intervalSec: 60, regions: ["auto", "eu"] }),
      service("b", "B", "/b", { intervalSec: 60 }),
    )));
    const p1 = await preview(call, id);
    expect(p1.status).toBe(200);
    expect(p1.body.capacity).toEqual({ active: 0, max: 1, requested: 2 });
    expect(p1.body.canApply).toBe(false);
    expect(p1.body.additions[0]).toMatchObject({ intervalSec: 300, regions: ["auto"] });
    expect(p1.body.additions[0].warnings).toEqual(expect.arrayContaining(["Regions adjusted to this deployment and plan", "Interval raised to the plan minimum"]));
    const limited = await apply(call, id, { destination: p1.body.destination, previewToken: p1.body.previewToken });
    expect(limited.status).toBe(402);
    expect(limited.body).toMatchObject({ code: "monitor_limit", limit: 1, active: 0, plan: "one", upgradeUrl: "/upgrade" });
    expect((await call("GET", "/monitors")).body).toEqual([]);

    reply = () => Response.json(JSON.parse(services(service("a", "A", "/a", { intervalSec: 60 }))));
    const p2 = await preview(call, id);
    expect(p2.body.canApply).toBe(true);
    expect((await apply(call, id, { destination: p2.body.destination, previewToken: p2.body.previewToken })).status).toBe(200);
    const [monitor] = (await call("GET", "/monitors")).body;
    expect(monitor.intervalSec).toBe(300);

    // a plan change is re-applied on the next apply: the interval cannot drop below the new minimum
    planValue = { ...planValue!, minIntervalSec: 900 };
    reply = () => Response.json(JSON.parse(services(service("a", "A", "/a", { intervalSec: 60, keyword: "new" }))));
    const p3 = await preview(call, id);
    expect(p3.body.edits[0].changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "intervalSec", to: 900 }),
      expect.objectContaining({ field: "keyword", to: "new" }),
    ]));
    expect((await apply(call, id, { destination: p3.body.destination, previewToken: p3.body.previewToken })).status).toBe(200);
    expect((await call("GET", "/monitors")).body[0].intervalSec).toBe(900);

    // project access and destination are checked on preview and apply
    const otherProject = (await call("POST", "/projects", { name: "Other" })).body.id;
    expect((await preview(call, id, { "x-project-id": otherProject })).status).toBe(404);
    expect((await preview(call, id, { "x-project-id": crypto.randomUUID() })).status).toBe(403);
    const current = await preview(call, id);
    const wrongDestination = await apply(call, id, { destination: { organizationId: orgId, projectId: otherProject }, previewToken: current.body.previewToken });
    expect(wrongDestination.status).toBe(409);
    expect(wrongDestination.body.code).toBe("inventory_destination_changed");

    // a different workspace cannot see or apply this inventory
    const stranger = await account();
    expect((await preview(stranger.call, id)).status).toBe(404);
    expect((await apply(stranger.call, id, { destination: current.body.destination, previewToken: current.body.previewToken })).status).toBe(404);
  });

  it("discards a scheduled response if refresh was disabled during the fetch", async () => {
    const { call } = await account();
    const { id } = (await createInventory(call, { url: "https://1.1.1.1/inventory-slow", refreshEnabled: true })).body;
    reply = async (url) => {
      if (url.endsWith("inventory-slow")) {
        const disabled = await call("PATCH", `/monitors/inventories/${id}`, { refreshEnabled: false });
        expect(disabled.status).toBe(200);
      }
      return new Response(services(service("stale", "Outdated")));
    };
    await refreshDueInventories(db!.repo, unmetered);
    expect((await call("GET", "/monitors")).body).toEqual([]);
    expect((await call("GET", `/monitors/inventories/${id}`)).body).toMatchObject({ refreshEnabled: false, lastSyncedAt: null, lastError: null });
  });

  it("reserves a source atomically when an import and connection creation race", async () => {
    const { call } = await account();
    const source = "inventory:race";
    const [connection, imported] = await Promise.all([
      createInventory(call, { source }),
      call("POST", "/monitors/import", { source, monitors: [service("service", "Manual")] }),
    ]);
    expect([connection.status, imported.status].sort()).toEqual([201, 409]);
    expect((await call("GET", "/monitors")).body.length + (await call("GET", "/monitors/inventories")).body.length).toBe(1);
  });

  it("serializes overlapping syncs and periodically refreshes additions and managed fields without removing anything", async () => {
    const { call } = await account();
    const inventory = await createInventory(call, { refreshEnabled: true, refreshIntervalSec: 60 });
    const id = inventory.body.id;
    reply = () => Response.json(JSON.parse(services(service("a", "A", "/a"), service("b", "B", "/b"))));
    const initial = await preview(call, id);
    await apply(call, id, { destination: initial.body.destination, previewToken: initial.body.previewToken });
    const before = (await call("GET", "/monitors")).body;
    expect(before).toHaveLength(2);

    // overlapping applies of the same reviewed change: both succeed idempotently and never duplicate a monitor
    reply = () => Response.json(JSON.parse(services(service("a", "A", "/a"), service("b", "B", "/b"), service("c", "C", "/c"))));
    const reviewed = await preview(call, id);
    const body = { destination: reviewed.body.destination, previewToken: reviewed.body.previewToken };
    const [r1, r2] = await Promise.all([apply(call, id, body), apply(call, id, body)]);
    expect([r1.status, r2.status].every((s) => s === 200 || s === 409)).toBe(true);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect((r1.body.created + r2.body.created)).toBe(1);
    let monitors = (await call("GET", "/monitors")).body;
    expect(monitors).toHaveLength(3);
    expect(new Set(monitors.map((m: any) => m.importSourceId)).size).toBe(3);

    // periodic refresh claims due connections; a missing service is kept, never removed, and valid edits apply in place
    const due = async () => db!.query("update monitor_inventory set next_refresh_at = now() - interval '1 minute' where id = $1", [id]);
    reply = () => Response.json(JSON.parse(services(service("a", "A renamed", "/a"))));
    await due();
    const one = await refreshDueInventories(db!.repo, unmetered);
    expect(one.checked).toBeGreaterThanOrEqual(1);
    expect(one.failed).toBe(0);
    monitors = (await call("GET", "/monitors")).body;
    expect(monitors).toHaveLength(3);
    expect(monitors.find((m: any) => m.importSourceId === "a")).toMatchObject({ name: "A renamed" });
    expect(monitors.find((m: any) => m.importSourceId === "b")).toBeTruthy();
    expect(monitors.every((m: any) => !m.paused)).toBe(true);

    // the feed returns to two services: the returning service keeps its original identity
    const bId = monitors.find((m: any) => m.importSourceId === "b").id;
    reply = () => Response.json(JSON.parse(services(service("a", "A renamed", "/a"), service("b", "B", "/b"))));
    await due();
    expect((await refreshDueInventories(db!.repo, unmetered)).failed).toBe(0);
    monitors = (await call("GET", "/monitors")).body;
    expect(monitors.find((m: any) => m.importSourceId === "b").id).toBe(bId);
    expect(monitors).toHaveLength(3);

    // a failed periodic fetch records a readable reason, keeps lastSyncedAt and changes no monitor
    const synced = (await call("GET", `/monitors/inventories/${id}`)).body.lastSyncedAt;
    reply = () => new Response("{", { status: 200 });
    await due();
    const failed = await refreshDueInventories(db!.repo, unmetered);
    expect(failed.failed).toBeGreaterThanOrEqual(1);
    const failedInventory = (await call("GET", `/monitors/inventories/${id}`)).body;
    expect(failedInventory.lastError).toMatch(/not valid JSON/i);
    expect(failedInventory.lastSyncedAt).toBe(synced);
    monitors = (await call("GET", "/monitors")).body;
    expect(monitors).toHaveLength(3);
    expect(monitors.every((m: any) => !m.paused)).toBe(true);

    // empty documents are failures too, not removals
    reply = () => Response.json({ services: [] });
    await due();
    expect((await refreshDueInventories(db!.repo, unmetered)).failed).toBeGreaterThanOrEqual(1);
    expect((await call("GET", `/monitors/inventories/${id}`)).body.lastError).toMatch(/no services/i);
    expect((await call("GET", "/monitors")).body).toHaveLength(3);
  });

  it("records a sync that ran out of time and writes nothing afterwards", async () => {
    const { call } = await account();
    const { id } = (await createInventory(call, { refreshEnabled: true })).body;
    let answer: (r: Response) => void = () => {};
    reply = () => new Promise<Response>((resolve) => { answer = resolve; });
    await db!.query("update monitor_inventory set next_refresh_at = now() - interval '1 minute' where id = $1", [id]);
    expect((await refreshDueInventories(db!.repo, unmetered, { deadlineMs: 100 })).failed).toBeGreaterThanOrEqual(1);
    answer(new Response(services(service("late", "Late"))));
    await new Promise((r) => setTimeout(r, 200));
    const stored = (await call("GET", `/monitors/inventories/${id}`)).body;
    expect(stored.lastError).toMatch(/took too long/);
    expect(stored.lastSyncedAt).toBeNull();
    expect((await call("GET", "/monitors")).body).toEqual([]);
  });

  it("caps the connections of a workspace, also when they are created at once", async () => {
    const { call } = await account();
    const results = await Promise.all(Array.from({ length: 22 }, (_, i) => createInventory(call, { source: `inventory:n${i}` })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(20);
    const refused = results.filter((r) => r.status !== 201);
    expect(refused.map((r) => [r.status, r.body.code])).toEqual([[409, "inventory_connection_limit"], [409, "inventory_connection_limit"]]);
  });

  it("imports rows that name their own source when only the unused default is an inventory's", async () => {
    const { call } = await account();
    await createInventory(call);
    const own = { ...service("x", "X"), source: "manual", sourceId: "x" };
    const mixed = await call("POST", "/monitors/import", { source: "inventory:prod", monitors: [own] });
    expect(mixed.status).toBe(201);
    expect((await call("POST", "/monitors/import", { source: "inventory:prod", monitors: [own, service("y", "Y")] })).status).toBe(409);
  });
});
