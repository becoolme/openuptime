import { openDatabase } from "@openuptime/db-pg";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";

// Runs only when TEST_DATABASE_URL points at a database (shared with the other end-to-end tests).
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123", BETTER_AUTH_URL: ORIGIN, WEB_ORIGIN: ORIGIN, CRON_SECRET: "cron" };

describe.skipIf(!url)("Idempotency-Key on create endpoints", () => {
  const app = createApp(openDatabase);
  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ORIGIN}${path}`, init), env as never);

  async function signup() {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
    const su = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `idem-${crypto.randomUUID()}@example.com`, password: "correct horse battery", name: "Idem" }),
    });
    expect(su.status).toBe(200);
    return su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  }

  const createMonitor = (cookie: string, key: string | undefined, name = "Once") =>
    raw("/api/monitors", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ name, type: "heartbeat" }),
    });

  const names = async (cookie: string) => {
    const list = await (await raw("/api/monitors", { headers: { cookie } })).json() as { name: string }[];
    return list.map((m) => m.name);
  };

  it("replays the first response on a retry with the same key and body", async () => {
    const cookie = await signup();
    const key = `mon-${crypto.randomUUID()}`;
    const first = await createMonitor(cookie, key);
    expect(first.status).toBe(201);
    const created = await first.clone().json() as { id: string };

    const retry = await createMonitor(cookie, key);
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotency-replayed")).toBe("true");
    expect(await retry.json()).toMatchObject({ id: created.id });
    expect((await names(cookie)).filter((n) => n === "Once")).toHaveLength(1);
  });

  it("refuses the same key with a different body, and creates afresh under a new key", async () => {
    const cookie = await signup();
    const key = `mon-${crypto.randomUUID()}`;
    expect((await createMonitor(cookie, key, "First")).status).toBe(201);
    const clash = await createMonitor(cookie, key, "Different");
    expect(clash.status).toBe(422);
    expect(await clash.json()).toMatchObject({ code: "idempotency_key_mismatch" });

    const fresh = await createMonitor(cookie, `${key}-2`, "Different");
    expect(fresh.status).toBe(201);
    expect(await names(cookie)).toEqual(expect.arrayContaining(["First", "Different"]));
  });

  it("creates exactly one monitor under concurrent duplicates of one key", async () => {
    const cookie = await signup();
    const key = `mon-${crypto.randomUUID()}`;
    const [a, b] = await Promise.all([createMonitor(cookie, key, "Race"), createMonitor(cookie, key, "Race")]);
    const bodies = [await a.json(), await b.json()] as { id: string; code?: string }[];
    // one request creates; the other either replays that creation or is told it is still in progress
    expect([a.status, b.status].filter((s) => s === 201)).toHaveLength(a.status === 409 || b.status === 409 ? 1 : 2);
    if (a.status === 201 && b.status === 201) expect(bodies[1].id).toBe(bodies[0].id);
    if (a.status === 409 || b.status === 409) expect(bodies.find((x) => x.code)).toMatchObject({ code: "idempotency_in_progress" });
    expect((await names(cookie)).filter((n) => n === "Race")).toHaveLength(1);

    const retry = await createMonitor(cookie, key, "Race");
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotency-replayed")).toBe("true");
    expect((await names(cookie)).filter((n) => n === "Race")).toHaveLength(1);
  });

  it("scopes the key to the caller: another account's same key creates its own record", async () => {
    const mine = await signup();
    const theirs = await signup();
    const key = `shared-${crypto.randomUUID()}`;
    const a = await createMonitor(mine, key, "Mine");
    const b = await createMonitor(theirs, key, "Mine");
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers.get("idempotency-replayed")).toBeNull();
    expect((await b.json() as { id: string }).id).not.toBe((await a.json() as { id: string }).id);
  });

  it("scopes the key to the project: the same key in another project creates a record there", async () => {
    const cookie = await signup();
    const project = await raw("/api/projects", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "Second" }) });
    expect(project.status).toBe(201);
    const { id: second } = await project.json() as { id: string };
    const key = `proj-${crypto.randomUUID()}`;
    const a = await createMonitor(cookie, key, "Twin");
    const b = await raw("/api/monitors", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "idempotency-key": key, "x-project-id": second },
      body: JSON.stringify({ name: "Twin", type: "heartbeat" }),
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers.get("idempotency-replayed")).toBeNull();
    const created = await b.json() as { id: string; projectId: string };
    expect(created.id).not.toBe((await a.json() as { id: string }).id);
    expect(created.projectId).toBe(second);
  });

  it("rejects a malformed key, and leaves keyless creates alone", async () => {
    const cookie = await signup();
    const bad = await createMonitor(cookie, "not a key!");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "invalid_idempotency_key" });

    const one = await createMonitor(cookie, undefined, "Plain");
    const two = await createMonitor(cookie, undefined, "Plain");
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    expect((await two.json() as { id: string }).id).not.toBe((await one.json() as { id: string }).id);
  });

  it("does not pin a key to a refused request: the corrected retry runs", async () => {
    const cookie = await signup();
    const key = `mon-${crypto.randomUUID()}`;
    const bad = await raw("/api/monitors", { method: "POST", headers: { cookie, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ type: "heartbeat" }) });
    expect(bad.status).toBe(400);
    const fixed = await createMonitor(cookie, key, "Fixed after refusal");
    expect(fixed.status).toBe(201);
    expect(fixed.headers.get("idempotency-replayed")).toBeNull();
  });

  it("replays a created workspace too", async () => {
    const cookie = await signup();
    const key = `ws-${crypto.randomUUID()}`;
    const create = () => raw("/api/workspaces", { method: "POST", headers: { cookie, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ name: "Second space" }) });
    const first = await create();
    expect(first.status).toBe(201);
    const id = (await first.json() as { id: string }).id;
    // Rewriting the original membership can change physical row order, but not the caller's workspace.
    const db = openDatabase(url!, { max: 1 });
    try {
      const [owner] = await db.query<{ user_id: string }>("select user_id from member where organization_id = $1", [id]);
      await db.query("update member set created_at = created_at - interval '1 day' where user_id = $1 and organization_id <> $2", [owner.user_id, id]);
      expect(await db.repo.anyWorkspaceOf(owner.user_id)).not.toBe(id);
    } finally {
      await db.close(1);
    }
    const retry = await create();
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotency-replayed")).toBe("true");
    expect(await retry.json()).toMatchObject({ id });
  });
});
