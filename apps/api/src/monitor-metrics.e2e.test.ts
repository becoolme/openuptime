import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openDatabase } from "@openuptime/db-pg";
import type { MonitorMetric } from "@openuptime/repo";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkOne } from "./scheduler";
import { configureNetGuard } from "./netguard";
import { newWebhookSecret } from "./webhook-signing";
import { unmetered } from "./entitlements";
import { createApp } from "./app";

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("monitor metric readings and threshold alerts", () => {
  const db = url ? openDatabase(url, { max: 4 }) : undefined!;
  const org = `monitor-metrics-${crypto.randomUUID()}`;
  let base = "";
  let body = '{"depth":0}';
  const messages: Record<string, any>[] = [];
  let hits = 0;
  const server = createServer(async (req, res) => {
    if (req.url === "/hook") {
      let data = "";
      for await (const chunk of req) data += chunk;
      messages.push(JSON.parse(data));
      res.statusCode = 200;
      return res.end("ok");
    }
    hits++;
    res.statusCode = 200;
    res.end(body);
  });
  let channelId = "";
  let projectId = "";
  beforeAll(async () => {
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });
    await db.migrate();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await db.query("insert into organization (id,name,slug,created_at) values ($1,'Metrics',$1,now())", [org]);
    projectId = (await db.repo.createProject(org, "Metrics")).id;
    channelId = (await db.repo.createChannel(org, projectId, { name: "Hook", type: "webhook", enabled: true, autoEnable: false,
      config: { url: base + "/hook", events: ["monitor.metric", "monitor.metric.recovered"], secret: newWebhookSecret() } })).id;
  });
  beforeEach(() => { configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" }); messages.length = 0; hits = 0; body = '{"depth":0}'; });
  afterAll(async () => {
    configureNetGuard({}); server.close();
    await db.query("delete from organization where id=$1", [org]);
    await db.close(1);
  });
  const load = async (id: string) => (await db.repo.getMonitor(org, id, null))!;
  async function monitor(metrics: MonitorMetric[] = [{ path: "$.depth", name: "Queue depth", unit: " jobs", above: { threshold: 100, consecutive: 2, recovery: 1 } }]) {
    const [row] = await db.query<{ id: string }>(`insert into monitor (organization_id,project_id,name,type,target,metrics,channel_ids,next_check_at)
      values ($1,$2,'Queue','http',$3,$4::jsonb,array[$5::uuid],now()+interval '1 day') returning id`, [org, projectId, base, JSON.stringify(metrics), channelId]);
    return load(row.id);
  }

  it("warns once and recovers once over 90, 110, 120, 130, 80 without changing availability", async () => {
    let m = await monitor();
    for (const depth of [90, 110, 120, 130, 80]) {
      body = JSON.stringify({ depth });
      await checkOne(db.repo, m);
      m = await load(m.id);
    }
    expect(messages.map(message => message.kind)).toEqual(["monitor.metric", "monitor.metric.recovered"]);
    expect(messages[0]).toMatchObject({ metric: { name: "Queue depth", unit: " jobs" }, region: "auto", direction: "above", value: 120, threshold: 100, active: true });
    expect(messages[1]).toMatchObject({ value: 80, active: false });
    expect(m.status).toBe("up");
    expect(await db.query("select id from incident where monitor_id=$1", [m.id])).toEqual([]);
    const history = await db.repo.metricHistory(org, m.id, null, { days: 1 });
    expect(history?.points.map(point => point.values?.["$.depth"])).toEqual([90, 110, 120, 130, 80]);
    expect(history?.points.every(point => point.region === "auto" && point.ok)).toBe(true);
    // The readings came from the five responses the checks already downloaded.
    expect(hits).toBe(5);
  });

  it("does not duplicate a sample or advance a streak twice when a scheduled run is retried", async () => {
    const seeded = await monitor([{ path: "$.depth", name: "Queue depth", above: { threshold: 100, consecutive: 1, recovery: 1 } }]);
    await db.query("update monitor set run_generation=7 where id=$1", [seeded.id]);
    const m = await load(seeded.id);
    body = '{"depth":120}';
    await checkOne(db.repo, m, unmetered, true);
    await checkOne(db.repo, m, unmetered, true);
    expect(messages).toHaveLength(1);
    const history = await db.repo.metricHistory(org, m.id, null, { days: 1 });
    expect(history?.points).toHaveLength(1);
  });

  it("accepts metric configuration through the API, rejects impossible setups and serves the history", async () => {
    const app = createApp(openDatabase);
    const origin = "http://localhost:8787";
    const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "monitor-metrics-test-secret-not-for-production", BETTER_AUTH_URL: origin, WEB_ORIGIN: origin, ALLOW_PRIVATE_TARGETS: "true" };
    let cookie = "";
    const call = async (method: string, path: string, payload?: unknown) => {
      const response = await app.fetch(new Request(`${origin}/api${path}`, { method,
        headers: { cookie, origin, "content-type": "application/json" }, body: payload === undefined ? undefined : JSON.stringify(payload) }), env as never);
      if (response.headers.getSetCookie().length) cookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
      return { status: response.status, body: await response.json() as any };
    };
    const email = `metrics-${crypto.randomUUID()}@example.com`;
    let workspace: string | undefined;
    try {
      expect((await call("POST", "/auth/sign-up/email", { email, name: "Metrics", password: "correct horse battery" })).status).toBe(200);
      const created = await call("POST", "/monitors", { name: "Queue", target: base, metrics: [{ path: "$.depth", name: "Queue depth", unit: " jobs", above: { threshold: 100, consecutive: 2, recovery: 1 } }] });
      expect(created).toMatchObject({ status: 201, body: { metrics: [{ path: "$.depth", name: "Queue depth", unit: "jobs", above: { threshold: 100, consecutive: 2, recovery: 1 } }] } });
      workspace = created.body.organizationId;
      for (const extra of [
        { method: "HEAD" },
        { type: "tcp", target: "example.com:443" },
        { metrics: [{ path: "$.depth", name: "One" }, { path: "$.depth", name: "Two" }] },
        { metrics: Array.from({ length: 6 }, (_, i) => ({ path: `$.v${i}`, name: `V${i}` })) },
        { metrics: [{ path: "$..bad", name: "Bad" }] },
      ]) {
        expect((await call("POST", "/monitors", { name: "Invalid", target: base, metrics: [{ path: "$.depth", name: "Queue depth" }], ...extra })).status).toBe(400);
      }
      const exported = await call("GET", "/monitors/export");
      expect(exported.body.monitors[0]).toMatchObject({ metrics: [{ path: "$.depth", name: "Queue depth", unit: "jobs" }] });
      const repo = db.repo;
      body = '{"depth":42}';
      const current = await repo.getMonitor(workspace!, created.body.id, null);
      if (!current) throw new Error("created monitor is missing");
      await checkOne(repo, current);
      const history = await call("GET", `/monitors/${created.body.id}/metric-history?days=1`);
      expect(history).toMatchObject({ status: 200, body: { points: [{ region: "auto", ok: true, values: { "$.depth": 42 } }], truncated: false } });
      expect(history.body).not.toHaveProperty("metricStates");
      expect((await call("GET", `/monitors/${created.body.id}`)).body).not.toHaveProperty("metricStates");
    } finally {
      if (workspace) await db.query("delete from organization where id=$1", [workspace]);
      await db.query('delete from "user" where email=$1', [email]);
    }
  });

  it("holds threshold streaks during maintenance and a down dependency", async () => {
    const maintained = await monitor([{ path: "$.depth", name: "Queue depth", above: { threshold: 100, consecutive: 1, recovery: 1 } }]);
    await db.query("insert into maintenance_window (organization_id,project_id,name,starts_at,ends_at,monitor_ids) values ($1,$2,'Window',now()-interval '1 minute',now()+interval '1 hour',array[$3::uuid])", [org, projectId, maintained.id]);
    body = '{"depth":120}';
    await checkOne(db.repo, await load(maintained.id));
    await checkOne(db.repo, await load(maintained.id));
    expect(messages).toHaveLength(0);
    await db.query("update maintenance_window set ends_at=now()-interval '1 second' where organization_id=$1", [org]);
    await checkOne(db.repo, await load(maintained.id));
    expect(messages.map(message => message.kind)).toEqual(["monitor.metric"]);

    messages.length = 0;
    const parent = await monitor([]);
    await db.query("update monitor set status='down' where id=$1", [parent.id]);
    const child = await monitor([{ path: "$.depth", name: "Queue depth", above: { threshold: 100, consecutive: 1, recovery: 1 } }]);
    await db.repo.updateMonitor(org, child.id, null, { dependsOnMonitorId: parent.id });
    await checkOne(db.repo, await load(child.id));
    expect(messages).toHaveLength(0);
    await db.query("update monitor set status='up' where id=$1", [parent.id]);
    await checkOne(db.repo, await load(child.id));
    expect(messages.map(message => message.kind)).toEqual(["monitor.metric"]);
  });

  it("records gaps for missing and non-numeric readings and never uses them to recover", async () => {
    const m = await monitor([{ path: "$.depth", name: "Queue depth", above: { threshold: 100, consecutive: 1, recovery: 2 } }]);
    for (const payload of [{ depth: 120 }, { other: 1 }, { depth: "120" }, { depth: null }, { depth: 80 }]) {
      body = JSON.stringify(payload);
      await checkOne(db.repo, await load(m.id));
    }
    expect(messages.map(message => message.kind)).toEqual(["monitor.metric"]);
    const history = await db.repo.metricHistory(org, m.id, null, { days: 1 });
    expect(history?.points.map(point => point.values?.["$.depth"])).toEqual([120, null, null, null, 80]);
  });

  it("removes metric readings with the workspace raw-check retention", async () => {
    const m = await monitor([{ path: "$.depth", name: "Queue depth" }]);
    await db.query("insert into workspace_setting (organization_id,check_retention_days) values ($1,1) on conflict (organization_id) do update set check_retention_days=1", [org]);
    await db.query(`insert into check_result (monitor_id,region,ok,metrics,checked_at) values ($1,'auto',true,'{"$.depth":1}'::jsonb,now()-interval '2 days')`, [m.id]);
    expect((await db.repo.metricHistory(org, m.id, null, { days: 30 }))?.points).toEqual([]);
    await db.repo.purgeExpired();
    expect((await db.repo.metricHistory(org, m.id, null, { days: 30 }))?.points).toEqual([]);
  });

});
