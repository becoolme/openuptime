import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openDatabase } from "@openuptime/db-pg";
import { FIELD_CHANGE_HISTORY_MAX_PER_MONITOR } from "@openuptime/repo";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app";
import { checkOne } from "./scheduler";
import { configureNetGuard } from "./netguard";
import { drainMcpAlerts } from "./mcp-outbox";
import { newWebhookSecret } from "./webhook-signing";
import { unmetered } from "./entitlements";
import { monitorCreateSchema } from "./routes/monitors";

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("field change notifications", () => {
  const db = url ? openDatabase(url, { max: 4 }) : undefined!;
  const org = `field-changes-${crypto.randomUUID()}`;
  let base = "";
  let body = '{"version":"v1"}';
  let hookStatus = 200;
  let responseStatus = 200;
  const messages: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/hook") {
      let data = "";
      for await (const chunk of req) data += chunk;
      messages.push(JSON.parse(data));
      res.statusCode = hookStatus;
      return res.end("ok");
    }
    res.statusCode = responseStatus;
    res.end(body);
  });
  let channelId = "";
  let projectId = "";
  beforeAll(async () => {
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });
    await db.migrate();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await db.query("insert into organization (id,name,slug,created_at) values ($1,'Fields',$1,now())", [org]);
    projectId = (await db.repo.createProject(org, "Fields")).id;
    channelId = (await db.repo.createChannel(org, projectId, { name: "Hook", type: "webhook", enabled: true, autoEnable: false,
      config: { url: base + "/hook", events: ["monitor.changed"], secret: newWebhookSecret() } })).id;
  });
  beforeEach(() => configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" }));
  afterAll(async () => {
    configureNetGuard({}); server.close();
    await db.query("delete from organization where id=$1", [org]);
    await db.close(1);
  });
  const load = async (id: string) => (await db.repo.getMonitor(org, id, null))!;
  async function monitor() {
    body = '{"version":"v1"}'; hookStatus = 200; responseStatus = 200; messages.length = 0;
    const [row] = await db.query<{ id: string }>(`insert into monitor (organization_id,project_id,name,type,target,change_paths,channel_ids,next_check_at)
      values ($1,$2,'Version','http',$3,'["$.version"]',array[$4::uuid],now()+interval '1 day') returning id`, [org, projectId, base, channelId]);
    return load(row.id);
  }
  it("supports API configuration, validation and backup without exposing runtime values", async () => {
    const app = createApp(openDatabase);
    const origin = "http://localhost:8787";
    const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "field-change-test-secret-not-for-production", BETTER_AUTH_URL: origin, WEB_ORIGIN: origin };
    let cookie = "";
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await app.fetch(new Request(`${origin}/api${path}`, { method,
        headers: { cookie, origin, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never);
      if (response.headers.getSetCookie().length) cookie = response.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
      return { status: response.status, body: await response.json() as any };
    };
    const email = `fields-${crypto.randomUUID()}@example.com`;
    let workspace: string | undefined;
    try {
      expect((await call("POST", "/auth/sign-up/email", { email, name: "Fields", password: "correct horse battery" })).status).toBe(200);
      const created = await call("POST", "/monitors", { name: "Version", target: "https://example.com", changePaths: ["$.version"] });
      expect(created).toMatchObject({ status: 201, body: { changePaths: ["$.version"] } });
      workspace = created.body.organizationId;
      for (const extra of [{ method: "HEAD" }, { type: "tcp", target: "example.com:443" }, { changePaths: ["$..bad"] }, { changePaths: ["$.version", "$.version"] }]) {
        expect((await call("POST", "/monitors", { name: "Invalid", target: "https://example.com", changePaths: ["$.version"], ...extra })).status).toBe(400);
      }
      const path = `/monitors/${created.body.id}`;
      await db.query("update monitor set change_baseline=$1 where id=$2", [JSON.stringify({ "$.version": { found: true, value: "private response" } }), created.body.id]);
      const detail = await call("GET", path);
      expect(detail.status).toBe(200);
      expect(detail.body).not.toHaveProperty("changeBaseline");
      expect(detail.body).not.toHaveProperty("changeGeneration");
      expect((await call("PATCH", path, { method: "HEAD" })).status).toBe(400);
      const exported = await call("GET", "/monitors/export");
      expect(exported.body.monitors[0]).toMatchObject({ changePaths: ["$.version"] });
      expect(JSON.stringify(exported.body)).not.toContain("private response");
      const imported = await call("POST", "/monitors/import", { monitors: exported.body.monitors.map((m: Record<string, unknown>) => ({ ...m, sourceId: "fields-copy" })) });
      expect(imported.body.created).toBe(1);
      expect(await call("PATCH", path, { changePaths: [] })).toMatchObject({ status: 200, body: { changePaths: [] } });
      expect((await db.repo.getMonitor(workspace!, created.body.id, null))?.changeBaseline).toBeNull();
    } finally {
      if (workspace) await db.query("delete from organization where id=$1", [workspace]);
      await db.query('delete from "user" where email=$1', [email]);
    }
  });
  it("notifies once per change with before/after, keeping uptime and incidents independent", async () => {
    let m = await monitor();
    await checkOne(db.repo, m);
    expect(messages).toHaveLength(0);
    m = await load(m.id);
    expect(m.changeBaseline).toEqual({ "$.version": { found: true, value: "v1" } });
    body = '{"version":"v2"}';
    await Promise.all([checkOne(db.repo, m), checkOne(db.repo, m)]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ kind: "monitor.changed", changes: [{ path: "$.version", previous: { found: true, value: "v1" }, current: { found: true, value: "v2" } }] });
    expect(messages[0]).not.toHaveProperty("incident");
    expect((await load(m.id)).status).toBe("up");
    expect(await db.query("select id from incident where monitor_id=$1", [m.id])).toEqual([]);
    const settled = await load(m.id);
    await checkOne(db.repo, settled);
    expect(messages).toHaveLength(1);
    expect((await load(m.id)).changeGeneration).toBe(settled.changeGeneration);
    body = 'invalid JSON';
    await checkOne(db.repo, await load(m.id));
    expect((await load(m.id)).changeBaseline).toEqual({ "$.version": { found: true, value: "v2" } });
    expect((await load(m.id)).status).toBe("up");
    body = '{"version":"v3"}'; responseStatus = 500;
    await checkOne(db.repo, await load(m.id));
    expect((await load(m.id)).changeBaseline).toEqual({ "$.version": { found: true, value: "v2" } });
    expect(messages).toHaveLength(1);
  });
  it("notifies on whole text changes and preserves JSON subfields when a response becomes HTML", async () => {
    const seeded = await monitor();
    await db.repo.updateMonitor(org, seeded.id, null, { changePaths: ["$", "$.version"] });
    await checkOne(db.repo, await load(seeded.id));
    expect(messages).toHaveLength(0);
    body = "<p>hello</p>";
    await checkOne(db.repo, await load(seeded.id));
    expect(messages).toHaveLength(1);
    expect(messages[0].changes).toEqual([{ path: "$", previous: { found: true, value: { version: "v1" } }, current: { found: true, value: body, format: "text" } }]);
    expect((await load(seeded.id)).changeBaseline?.["$.version"]).toEqual({ found: true, value: "v1" });
    await checkOne(db.repo, await load(seeded.id));
    expect(messages).toHaveLength(1);
    body += "\n";
    await checkOne(db.repo, await load(seeded.id));
    expect(messages).toHaveLength(2);
    expect((await load(seeded.id)).status).toBe("up");
  });
  it("durably retries failed delivery without repeating the change on the next check", async () => {
    const m = await monitor(); await checkOne(db.repo, m);
    body = '{"version":"v2"}'; hookStatus = 503;
    await checkOne(db.repo, await load(m.id));
    expect(messages).toHaveLength(1);
    const rows = await db.query<{ status: string; incident_id: string | null }>("select status,incident_id from alert_delivery where monitor_name='Version' and id in (select delivery_id from mcp_alert_outbox where monitor_id=$1)", [m.id]);
    expect(rows).toEqual([{ status: "pending", incident_id: null }]);
    hookStatus = 200;
    await db.query("update mcp_alert_outbox set next_attempt_at=now() where monitor_id=$1", [m.id]);
    await drainMcpAlerts(db.repo, unmetered, 5, m.id);
    expect(messages).toHaveLength(2);
    expect(messages[1].id).toBe(messages[0].id);
    await checkOne(db.repo, await load(m.id));
    expect(messages).toHaveLength(2);
  });
  it("rolls back the baseline if outbox creation fails, and rejects stale results after edits", async () => {
    const m = await monitor();
    await expect(db.repo.withFieldResult(m, async tx => {
      await tx.setFieldBaseline(m.id, { "$.version": { found: true, value: "v1" } }, 0);
      throw new Error("outbox unavailable");
    })).rejects.toThrow("outbox unavailable");
    expect((await load(m.id)).changeBaseline).toBeNull();
    await checkOne(db.repo, m);
    const stale = await load(m.id);
    await db.repo.updateMonitor(org, m.id, null, { changePaths: ["$.other"] });
    expect((await load(m.id)).changeBaseline).toBeNull();
    let accepted = false;
    await db.repo.withFieldResult(stale, async () => { accepted = true; });
    expect(accepted).toBe(false);
    body = '{"other":1}';
    await checkOne(db.repo, await load(m.id));
    expect(messages).toHaveLength(0);
  });
  it("updates the baseline silently while alerts are suppressed by maintenance", async () => {
    const m = await monitor(); await checkOne(db.repo, m);
    const window = await db.repo.createMaintenance(org, projectId, { name: "Quiet", startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 60_000), monitorIds: [m.id], recurrence: null });
    body = '{"version":"v2"}';
    await checkOne(db.repo, await load(m.id));
    expect(messages).toHaveLength(0);
    expect((await load(m.id)).changeBaseline).toEqual({ "$.version": { found: true, value: "v2" } });
    // Even a suppressed change stays in redacted history, independently of notification delivery.
    expect(await db.query("select id from field_change_event where monitor_id=$1", [m.id])).toHaveLength(1);
    await db.query("delete from maintenance_window where id=$1", [window.id]);
    await checkOne(db.repo, await load(m.id));
    expect(messages).toHaveLength(0);
  });
  it("keeps the baseline across a pause or a schedule change, so a change in between is still reported", async () => {
    const m = await monitor(); await checkOne(db.repo, m);
    await db.repo.updateMonitor(org, m.id, null, { paused: true });
    body = '{"version":"v2"}';
    await db.repo.updateMonitor(org, m.id, null, { paused: false, intervalSec: 120 });
    expect((await load(m.id)).changeBaseline).toEqual({ "$.version": { found: true, value: "v1" } });
    await checkOne(db.repo, await load(m.id));
    expect(messages).toHaveLength(1);
    await db.repo.updateMonitor(org, m.id, null, { target: base + "/other" });
    expect((await load(m.id)).changeBaseline).toBeNull();
  });
  it("sends field changes only to webhooks that subscribe to them by name", async () => {
    const all = await db.repo.createChannel(org, projectId, { name: "All", type: "webhook", enabled: true, autoEnable: false,
      config: { url: base + "/hook", secret: newWebhookSecret() } });
    const off = await db.repo.createChannel(org, projectId, { name: "Off", type: "webhook", enabled: false, autoEnable: false,
      config: { url: base + "/hook", events: ["monitor.changed"], secret: newWebhookSecret() } });
    const m = await monitor();
    await db.query("update monitor set channel_ids=array[$1::uuid,$2::uuid,$3::uuid] where id=$4", [channelId, all.id, off.id, m.id]);
    await checkOne(db.repo, await load(m.id));
    body = '{"version":"v2"}';
    await checkOne(db.repo, await load(m.id));
    expect(messages).toHaveLength(1);
    expect(await db.query("select channel_id from mcp_alert_outbox where monitor_id=$1", [m.id])).toEqual([{ channel_id: channelId }]);
  });
  it("redacts nested credentials in whole-response history before storing it", async () => {
    const m = await monitor();
    await db.query("update monitor set change_paths=$1 where id=$2", [JSON.stringify(["$"]), m.id]);
    for (const version of ["first", "second"]) {
      body = JSON.stringify({ version, metadata: [{ authorization: "sample-auth", token: 123456, password: ["sample-value"] }] });
      await checkOne(db.repo, await load(m.id));
    }
    const rows = await db.query("select changes from field_change_event where monitor_id=$1", [m.id]);
    expect(rows).toHaveLength(1);
    const saved = JSON.stringify(rows[0]);
    expect(saved).toContain("second");
    expect(saved).not.toMatch(/sample-auth|123456|sample-value/);
  });

  it("keeps bounded, redacted history independently of channels and delivery", async () => {
    await db.query("update alert_channel set enabled=false where id=$1", [channelId]);
    try {
      const m = await monitor();
      await db.query("update monitor set change_paths=$1, headers=$2::jsonb where id=$3", [JSON.stringify(["$.value", "$.token"]), JSON.stringify({ authorization: "Bearer own-monitor-secret-1234" }), m.id]);
      body = JSON.stringify({ value: "own-monitor-secret-1234", token: "token-old-secret-1234" });
      await checkOne(db.repo, await load(m.id));
      body = JSON.stringify({ value: "new-value-5678", token: "token-new-secret-5678" });
      await checkOne(db.repo, await load(m.id));
      const rows = await db.query<{ changes: unknown; generation: number }>("select changes, generation from field_change_event where monitor_id=$1 order by changed_at", [m.id]);
      expect(rows).toHaveLength(1);
      const serialized = JSON.stringify(rows[0].changes);
      for (const secret of ["own-monitor-secret-1234", "token-old-secret-1234", "token-new-secret-5678"]) expect(serialized).not.toContain(secret);
      expect(serialized).toContain("$.value");
      expect(serialized).toContain("new-value-5678");
      expect(serialized).toContain("[redacted]");
      expect(messages).toHaveLength(0);
      // Storage keeps at most the configured per-monitor cap and drops expired rows.
      const old = await db.repo.createMonitor(org, projectId, monitorCreateSchema.parse({ name: "Old history", target: base, changePaths: ["$.version"] }));
      await db.query(`insert into field_change_event (organization_id, project_id, monitor_id, changed_at, generation, changes)
        select $1, $2, $3, now() - interval '1 minute', n, '[{"path":"$.v","previous":{"found":true,"text":"a"},"current":{"found":true,"text":"b"}}]'::jsonb
        from generate_series(1, 505) n`, [org, projectId, old.id]);
      await db.repo.recordFieldChange(org, projectId, old.id, new Date(), 506, [{ path: "$.v", previous: { found: true, text: "b" }, current: { found: true, text: "c" } }]);
      const [{ n }] = await db.query<{ n: number }>("select count(*)::int as n from field_change_event where monitor_id=$1", [old.id]);
      expect(n).toBe(FIELD_CHANGE_HISTORY_MAX_PER_MONITOR);
      await db.query("update field_change_event set changed_at = now() - interval '40 days' where monitor_id=$1", [old.id]);
      await db.repo.recordFieldChange(org, projectId, old.id, new Date(), 507, [{ path: "$.v", previous: { found: true, text: "c" }, current: { found: true, text: "d" } }]);
      const [{ n: fresh }] = await db.query<{ n: number }>("select count(*)::int as n from field_change_event where monitor_id=$1", [old.id]);
      expect(fresh).toBe(1);
    } finally {
      await db.query("update alert_channel set enabled=true where id=$1", [channelId]);
    }
  });
});
