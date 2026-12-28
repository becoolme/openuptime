import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getRequestListener } from "@hono/node-server";
import { openDatabase } from "@openuptime/db-pg";
import type { Database } from "@openuptime/repo";
import { createApp } from "./app";
import { configureProbes, measure } from "./probes";
import { configureNetGuard } from "./netguard";
import { OutboundProbe } from "../../probe/src/outbound";
import { parseTargetPolicy } from "../../probe/src/target-policy";

// Runs only when TEST_DATABASE_URL points at a database (shared with the other end-to-end tests).
const url = process.env.TEST_DATABASE_URL;
const silent = { info() {}, warn() {}, error() {} } as never;

describe.skipIf(!url)("outbound private probes", () => {
  let admin: Database;
  let server: ReturnType<typeof createHttpServer>;
  let origin = "";
  let app: ReturnType<typeof createApp>;
  let env: Record<string, unknown>;
  let httpTarget: ReturnType<typeof createHttpServer>;
  let tcpTarget: ReturnType<typeof createTcpServer>;
  let httpBase = "";
  let tcpPort = 0;
  let tcpHits = 0;
  let slowActive = 0;
  let slowPeak = 0;
  const hits = new Map<string, number>();

  beforeAll(async () => {
    admin = openDatabase(url!, { max: 2 });
    await admin.migrate();
    httpTarget = createHttpServer((req, res) => {
      const path = req.url ?? "/";
      hits.set(path, (hits.get(path) ?? 0) + 1);
      if (path === "/fail") { res.statusCode = 503; res.end("down"); return; }
      if (path === "/echo-auth") { res.statusCode = 500; res.end(`upstream saw ${req.headers.authorization ?? ""}`); return; }
      if (path === "/hang") { setTimeout(() => res.end("late"), 3000).unref(); return; }
      if (path === "/slow") {
        slowActive++;
        slowPeak = Math.max(slowPeak, slowActive);
        setTimeout(() => { slowActive--; res.statusCode = 200; res.end("slow ok"); }, 120);
        return;
      }
      res.statusCode = 200;
      res.end("ok");
    });
    await new Promise<void>((resolve) => httpTarget.listen(0, "127.0.0.1", resolve));
    httpBase = `http://127.0.0.1:${(httpTarget.address() as AddressInfo).port}`;
    tcpTarget = createTcpServer((socket) => { tcpHits++; socket.end(); });
    await new Promise<void>((resolve) => tcpTarget.listen(0, "127.0.0.1", resolve));
    tcpPort = (tcpTarget.address() as AddressInfo).port;

    let listener: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => { res.statusCode = 503; res.end(); };
    server = createHttpServer((req, res) => listener(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    env = {
      DATABASE_URL: url, BETTER_AUTH_SECRET: "x".repeat(64), BETTER_AUTH_URL: origin, WEB_ORIGIN: origin,
      CRON_SECRET: "cron-secret", ALLOW_PRIVATE_TARGETS: "true",
    };
    app = createApp(openDatabase);
    const hono = getRequestListener((req) => app.fetch(req, env as never));
    listener = hono;
    // the outbound runner's own check uses the same private-target policy a probe operator would configure
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });
  });

  afterAll(async () => {
    configureNetGuard({});
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await new Promise<void>((resolve) => httpTarget?.close(() => resolve()));
    tcpTarget?.close();
    await admin?.close(0);
  });

  async function signUp() {
    const email = `probe-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
    const res = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "correct horse battery", name: "Ada" }),
    });
    const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(`${origin}/api${path}`, { method, headers: { cookie, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    const me = (await call("GET", "/me")).body;
    return { call, orgId: me.organization.id as string, projectId: me.projectId as string };
  }

  async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 8000): Promise<T> {
    const started = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  const claim = (token: string, body: Record<string, unknown> = {}) =>
    fetch(`${origin}/api/probe/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const submit = (token: string, jobId: string, leaseToken: string, result: unknown) =>
    fetch(`${origin}/api/probe/jobs/${jobId}/result`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ leaseToken, result }) });

  const payload = (over: Record<string, unknown> = {}) => ({ type: "http", target: `${httpBase}/ok`, method: "GET", expectedStatus: 200, timeoutMs: 2000, keyword: null, keywordMode: "contains", expectedLocation: null, headers: {}, wsMessage: null, requestBody: null, ...over });

  /** Keeps other suites' scheduler ticks in the shared test database from claiming these manual-check monitors. */
  const park = (id: string) => admin.query("update monitor set next_check_at = now() + interval '1 day' where id = $1", [id]);

  it("enrolls a probe, runs private HTTP GET and TCP checks, and treats a disconnected private region as inconclusive", async () => {
    const { call, orgId, projectId } = await signUp();
    const suffix = Math.random().toString(36).slice(2, 8);
    const region = `office-${suffix}`;
    const enrolled = await call("POST", "/probes", { name: "Office network", region });
    expect(enrolled.status).toBe(201);
    expect(enrolled.body.token).toMatch(/^oup_[a-f0-9]{64}$/);
    expect(enrolled.body.probe).toMatchObject({ name: "Office network", region, connection: "disconnected" });
    const token = enrolled.body.token as string;
    const probeId = enrolled.body.probe.id as string;

    const listed = await call("GET", "/probes");
    expect(JSON.stringify(listed.body)).not.toContain(token);
    const regions = await call("GET", "/regions");
    expect(regions.body.regions).toEqual(expect.arrayContaining([expect.objectContaining({ id: region, private: true, outbound: true })]));

    const httpMonitor = await call("POST", "/monitors", { name: "Internal web", type: "http", target: `${httpBase}/ok`, regions: [region], failureThreshold: 1 });
    expect(httpMonitor.status).toBe(201);
    await park(httpMonitor.body.id);
    const postMonitor = await call("POST", "/monitors", { name: "Internal post", type: "http", target: `${httpBase}/ok`, method: "POST", regions: [region] });
    expect(postMonitor.status).toBe(400);
    expect(postMonitor.body.code).toBe("regions_not_supported");
    const mixed = await call("POST", "/monitors", { name: "Mixed", type: "http", target: `${httpBase}/ok`, regions: [region, "auto"] });
    expect(mixed.status).toBe(400);
    expect(mixed.body.code).toBe("regions_mixed_private");
    const tcpMonitor = await call("POST", "/monitors", { name: "Internal tcp", type: "tcp", target: `127.0.0.1:${tcpPort}`, regions: [region], failureThreshold: 1 });
    expect(tcpMonitor.status).toBe(201);
    await park(tcpMonitor.body.id);

    const runner = new OutboundProbe({ apiUrl: origin, token, concurrency: 2, pollMs: 30, log: silent });
    const started = runner.start();
    try {
      await waitFor(async () => (await call("GET", "/probes")).body.enrolled.find((p: { id: string }) => p.id === probeId)?.connection === "connected");

      const httpCheck = await call("POST", `/monitors/${httpMonitor.body.id}/check`);
      expect(httpCheck.status).toBe(200);
      expect(httpCheck.body).toEqual({ ok: true });
      const httpDetail = await call("GET", `/monitors/${httpMonitor.body.id}`);
      expect(httpDetail.body.results[0]).toMatchObject({ region, ok: true, statusCode: 200 });
      expect(httpDetail.body.status).toBe("up");

      const tcpCheck = await call("POST", `/monitors/${tcpMonitor.body.id}/check`);
      expect(tcpCheck.status).toBe(200);
      const tcpDetail = await call("GET", `/monitors/${tcpMonitor.body.id}`);
      expect(tcpDetail.body.results[0]).toMatchObject({ region, ok: true });

      // a genuine target failure from a connected probe follows normal thresholds
      const failing = await call("POST", "/monitors", { name: "Internal failing", type: "http", target: `${httpBase}/fail`, regions: [region], failureThreshold: 2 });
      expect(failing.status).toBe(201);
      await park(failing.body.id);
      expect((await call("POST", `/monitors/${failing.body.id}/check`)).status).toBe(200);
      expect((await call("POST", `/monitors/${failing.body.id}/check`)).status).toBe(200);
      const failingDetail = await call("GET", `/monitors/${failing.body.id}`);
      expect(failingDetail.body.status).toBe("down");
      expect(failingDetail.body.results).toHaveLength(2);
      expect(failingDetail.body.results.every((r: { ok: boolean; region: string }) => !r.ok && r.region === region)).toBe(true);
      const incidents = await call("GET", "/incidents");
      expect(incidents.body.some((i: { monitorId: string }) => i.monitorId === failing.body.id)).toBe(true);

      // disconnect (last seen older than the connection window): inconclusive, nothing recorded, coordinator not retried
      runner.stop();
      await started;
      await admin.repo.touchEnrolledProbe(probeId, { at: new Date(Date.now() - 60_000), capabilities: [], version: "" });
      await waitFor(async () => (await call("GET", "/probes")).body.enrolled.find((p: { id: string }) => p.id === probeId)?.connection === "disconnected");
      const before = hits.get("/ok") ?? 0;
      const offline = await call("POST", `/monitors/${httpMonitor.body.id}/check`);
      expect(offline.status).toBe(502);
      expect(offline.body.code).toBe("probe_unreachable");
      expect(hits.get("/ok")).toBe(before);
      const stillOne = await call("GET", `/monitors/${httpMonitor.body.id}`);
      expect(stillOne.body.results).toHaveLength(1);

      // reconnect: the probe polls again and checks succeed
      const restarted = new OutboundProbe({ apiUrl: origin, token, concurrency: 2, pollMs: 30, log: silent });
      const again = restarted.start();
      try {
        await waitFor(async () => (await call("GET", "/probes")).body.enrolled.find((p: { id: string }) => p.id === probeId)?.connection === "connected");
        expect((await call("POST", `/monitors/${httpMonitor.body.id}/check`)).status).toBe(200);
        const reconnected = await call("GET", `/monitors/${httpMonitor.body.id}`);
        expect(reconnected.body.results).toHaveLength(2);
      } finally {
        restarted.stop();
        await again;
      }
    } finally {
      runner.stop();
      await started;
    }
    expect(orgId).toBeTruthy();
    expect(projectId).toBeTruthy();
  });

  it("runs an unsaved HTTP preview through an enrolled private probe", async () => {
    const { call } = await signUp();
    const suffix = Math.random().toString(36).slice(2, 8);
    const region = `preview-${suffix}`;
    const enrolled = await call("POST", "/probes", { name: "Preview network", region });
    expect(enrolled.status).toBe(201);
    const token = enrolled.body.token as string;
    const probeId = enrolled.body.probe.id as string;
    const runner = new OutboundProbe({ apiUrl: origin, token, concurrency: 1, pollMs: 30, log: silent });
    const started = runner.start();
    try {
      await waitFor(async () => (await call("GET", "/probes")).body.enrolled.find((p: { id: string }) => p.id === probeId)?.connection === "connected");
      const before = hits.get("/ok") ?? 0;
      const preview = await call("POST", "/monitors/http/preview", { target: `${httpBase}/ok`, region });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body).toMatchObject({ ok: true, region, result: { ok: true, statusCode: 200, responsePreview: { body: "ok", truncated: false } } });
      expect(hits.get("/ok")).toBe(before + 1);
      const monitors = await call("GET", "/monitors");
      expect(monitors.body).toEqual([]);
    } finally {
      runner.stop();
      await started;
    }
  });

  it("keeps spot checks and mixed legacy configurations inside the chosen private regions", async () => {
    const { call, orgId } = await signUp();
    const region = "spot-office";
    const enrollment = await call("POST", "/probes", { name: "Spot", region });
    const monitor = await call("POST", "/monitors", { name: "Spot", type: "http", target: `${httpBase}/spot`, regions: [region] });
    expect(monitor.status).toBe(201);
    await park(monitor.body.id);
    const check = () => call("POST", `/monitors/${monitor.body.id}/check`, { region: "auto" });
    expect((await check()).status).toBe(400);
    const stored = (await admin.repo.getMonitor(orgId, monitor.body.id, null))!;
    const mixed = await measure({ ...stored, regions: [region, "auto"] }, admin.repo);
    expect(mixed.out.inconclusive).toBe(true);
    expect(mixed.results).toEqual([]);
    expect((await call("DELETE", `/probes/${enrollment.body.probe.id}`)).status).toBe(204);
    expect((await check()).status).toBe(400);
    expect(hits.get("/spot") ?? 0).toBe(0);
  });

  it("does not send an enrolled region's checks to a URL probe configured later with the same name", async () => {
    const { call, orgId } = await signUp();
    const region = "same-name";
    await call("POST", "/probes", { name: "Network", region });
    const monitor = await call("POST", "/monitors", { name: "Collision", type: "http", target: `${httpBase}/internal`, regions: [region] });
    expect(monitor.status).toBe(201);
    await park(monitor.body.id);
    const stored = (await admin.repo.getMonitor(orgId, monitor.body.id, null))!;
    configureProbes({ PROBE_REGIONS: JSON.stringify({ [region]: `${httpBase}/static-probe` }), PROBE_SECRET: "fixture-only" });
    try {
      expect((await measure(stored, admin.repo)).out.inconclusive).toBe(true);
      expect(hits.get("/static-probe") ?? 0).toBe(0);
    } finally {
      configureProbes({});
    }
  });

  it("never changes private imports to auto when a region is mixed, missing, revoked or unsupported", async () => {
    const { call } = await signUp();
    const region = "office-import";
    const enrollment = await call("POST", "/probes", { name: "Office", region });
    const item = { name: "Imported", type: "http", target: `${httpBase}/import`, regions: [region] };
    const preview = await call("POST", "/monitors/import/preview", [
      item, { ...item, name: "Mixed", regions: [region, "auto"] }, { ...item, name: "Method", method: "POST" },
    ]);
    expect(preview.body.report.map((r: { status: string }) => r.status)).toEqual(["ready", "skipped", "skipped"]);
    const created = await call("POST", "/monitors", item);
    expect(created.status).toBe(201);
    await park(created.body.id);
    const backup = (await call("GET", "/monitors/export")).body;
    expect(backup.monitors[0]).toMatchObject({ outboundOnly: true, regions: [region] });
    const other = await signUp();
    expect((await other.call("POST", "/monitors/import", backup)).body.created).toBe(0);
    expect((await call("DELETE", `/probes/${enrollment.body.probe.id}`)).status).toBe(204);
    const revoked = await call("POST", "/monitors/import/preview", [item]);
    expect(revoked.body.report[0].error).toMatch(/outbound/i);
  });

  it("restricts targets locally and keeps jobs inside the probe's project", async () => {
    const { call, orgId, projectId } = await signUp();
    const suffix = Math.random().toString(36).slice(2, 8);
    const regionA = `office-a-${suffix}`;
    const enrolledA = await call("POST", "/probes", { name: "Office A", region: regionA });
    expect(enrolledA.status).toBe(201);
    const tokenA = enrolledA.body.token as string;
    const probeAId = enrolledA.body.probe.id as string;

    const otherProject = await call("POST", "/projects", { name: "Other" });
    expect(otherProject.status).toBe(201);
    const projectB = otherProject.body.id as string;
    const otherCall = (method: string, path: string, body?: unknown) => call(method, path, body, { "x-project-id": projectB });
    expect((await otherCall("GET", "/regions")).body.regions.map((r: { id: string }) => r.id)).not.toContain(regionA);
    expect((await otherCall("POST", "/monitors", { name: "Cross", type: "http", target: `${httpBase}/ok`, regions: [regionA] })).status).toBe(400);

    const regionB = `office-b-${suffix}`;
    const enrolledB = await otherCall("POST", "/probes", { name: "Office B", region: regionB });
    expect(enrolledB.status).toBe(201);
    const tokenB = enrolledB.body.token as string;
    const probeBId = enrolledB.body.probe.id as string;
    const jobB = await admin.repo.createProbeJob({ probeId: probeBId, organizationId: orgId, projectId: projectB, monitorId: null, region: regionB, payload: payload(), expiresAt: new Date(Date.now() + 30_000) });

    // probe A cannot see or answer project B's job
    const claimedA = await (await claim(tokenA, { limit: 10 })).json() as { jobs: { id: string }[] };
    expect(claimedA.jobs.map((j) => j.id)).not.toContain(jobB.id);
    expect((await submit(tokenA, jobB.id, "11111111-1111-1111-1111-111111111111", { ok: true })).status).toBe(404);

    const claimedB = await (await claim(tokenB, { limit: 1 })).json() as { jobs: { id: string; leaseToken: string }[] };
    expect(claimedB.jobs[0].id).toBe(jobB.id);
    expect((await submit(tokenA, jobB.id, claimedB.jobs[0].leaseToken, { ok: true })).status).toBe(404);
    expect((await submit(tokenB, jobB.id, claimedB.jobs[0].leaseToken, { ok: true, statusCode: 200, latencyMs: 3 })).status).toBe(200);

    // a revoked probe receives no more jobs and cannot submit an accepted result
    const jobA = await admin.repo.createProbeJob({ probeId: probeAId, organizationId: orgId, projectId, monitorId: null, region: regionA, payload: payload(), expiresAt: new Date(Date.now() + 30_000) });
    const claimA = await (await claim(tokenA, { limit: 1 })).json() as { jobs: { id: string; leaseToken: string }[] };
    expect(claimA.jobs[0].id).toBe(jobA.id);
    expect((await call("DELETE", `/probes/${probeAId}`)).status).toBe(204);
    const afterRevoke = await claim(tokenA, { limit: 1 });
    expect(afterRevoke.status).toBe(401);
    expect(await afterRevoke.json()).toMatchObject({ code: "invalid_probe_token" });
    expect((await submit(tokenA, jobA.id, claimA.jobs[0].leaseToken, { ok: true })).status).toBe(401);
    expect((await admin.repo.probeJob(jobA.id))?.state).toBe("expired");
    const revokedRow = await admin.query<{ payload: unknown }>("select payload from probe_job where id = $1", [jobA.id]);
    expect(revokedRow[0].payload).toEqual({});

    // local target allowlist: a job for another port is refused without touching the target
    hits.clear();
    tcpHits = 0;
    const policy = parseTargetPolicy(`127.0.0.1:${new URL(httpBase).port}`);
    const runner = new OutboundProbe({ apiUrl: origin, token: tokenB, concurrency: 1, pollMs: 20, policy, log: silent });
    const started = runner.start();
    try {
      await waitFor(async () => (await otherCall("GET", "/probes")).body.enrolled.find((p: { id: string }) => p.id === probeBId)?.connection === "connected");
      const tcpMonitor = await otherCall("POST", "/monitors", { name: "Denied tcp", type: "tcp", target: `127.0.0.1:${tcpPort}`, regions: [regionB] });
      expect(tcpMonitor.status).toBe(201);
      await park(tcpMonitor.body.id);
      const refused = await otherCall("POST", `/monitors/${tcpMonitor.body.id}/check`);
      expect(refused.status).toBe(502);
      expect(refused.body.code).toBe("probe_unreachable");
      expect(tcpHits).toBe(0);
      expect((await otherCall("GET", `/monitors/${tcpMonitor.body.id}`)).body.results).toHaveLength(0);
    } finally {
      runner.stop();
      await started;
    }
  });

  it("rejects duplicate and stale results and lets a new lease reclaim an expired one", async () => {
    const { call, orgId, projectId } = await signUp();
    const suffix = Math.random().toString(36).slice(2, 8);
    const region = `lease-${suffix}`;
    const enrolled = await call("POST", "/probes", { name: "Lease", region });
    const token = enrolled.body.token as string;
    const probeId = enrolled.body.probe.id as string;
    const makeJob = (expiresAt: Date) => admin.repo.createProbeJob({ probeId, organizationId: orgId, projectId, monitorId: null, region, payload: payload(), expiresAt });

    const job1 = await makeJob(new Date(Date.now() + 30_000));
    const claim1 = await (await claim(token, { limit: 1, leaseSec: 5 })).json() as { jobs: { id: string; leaseToken: string }[] };
    expect(claim1.jobs[0].id).toBe(job1.id);
    expect((await submit(token, job1.id, claim1.jobs[0].leaseToken, { ok: true, statusCode: 200, latencyMs: 4 })).status).toBe(200);
    const duplicate = await submit(token, job1.id, claim1.jobs[0].leaseToken, { ok: true, statusCode: 200, latencyMs: 4 });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ code: "duplicate_result" });

    const job2 = await makeJob(new Date(Date.now() + 30_000));
    const firstLease = await (await claim(token, { limit: 1, leaseSec: 1 })).json() as { jobs: { id: string; leaseToken: string }[] };
    expect(firstLease.jobs[0].id).toBe(job2.id);
    await new Promise((r) => setTimeout(r, 1100));
    const secondLease = await (await claim(token, { limit: 1, leaseSec: 5 })).json() as { jobs: { id: string; leaseToken: string }[] };
    expect(secondLease.jobs[0].id).toBe(job2.id);
    expect(secondLease.jobs[0].leaseToken).not.toBe(firstLease.jobs[0].leaseToken);
    const stale = await submit(token, job2.id, firstLease.jobs[0].leaseToken, { ok: true });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "stale_lease" });
    expect((await submit(token, job2.id, secondLease.jobs[0].leaseToken, { ok: true, statusCode: 200, latencyMs: 5 })).status).toBe(200);
    expect((await submit(token, job2.id, secondLease.jobs[0].leaseToken, { ok: true })).status).toBe(409);

    const job3 = await makeJob(new Date(Date.now() + 30_000));
    const third = await (await claim(token, { limit: 1, leaseSec: 5 })).json() as { jobs: { id: string; leaseToken: string }[] };
    expect(third.jobs[0].id).toBe(job3.id);
    await admin.query("update probe_job set expires_at = now() - interval '1 second' where id = $1", [job3.id]);
    const expired = await submit(token, job3.id, third.jobs[0].leaseToken, { ok: true });
    expect(expired.status).toBe(410);
    expect(await expired.json()).toMatchObject({ code: "job_expired" });
  });

  it("bounds concurrent jobs and rotates probe credentials", async () => {
    const { call, orgId, projectId } = await signUp();
    const suffix = Math.random().toString(36).slice(2, 8);
    const region = `limit-${suffix}`;
    const enrolled = await call("POST", "/probes", { name: "Limited", region });
    const oldToken = enrolled.body.token as string;
    const probeId = enrolled.body.probe.id as string;

    slowActive = 0;
    slowPeak = 0;
    await Promise.all(Array.from({ length: 4 }, () => admin.repo.createProbeJob({
      probeId, organizationId: orgId, projectId, monitorId: null, region, payload: payload({ target: `${httpBase}/slow` }),
      expiresAt: new Date(Date.now() + 30_000),
    })));
    const runner = new OutboundProbe({ apiUrl: origin, token: oldToken, concurrency: 2, pollMs: 10, log: silent });
    const started = runner.start();
    try {
      await waitFor(async () => {
        const rows = await admin.query<{ n: number }>("select count(*)::int as n from probe_job where probe_id = $1 and state = 'completed'", [probeId]);
        return rows[0]?.n === 4;
      });
    } finally {
      runner.stop();
      await started;
    }
    expect(slowPeak).toBe(2);
    const finished = await admin.query<{ result: { ok?: boolean } }>("select result from probe_job where probe_id = $1", [probeId]);
    expect(finished).toHaveLength(4);
    expect(finished.every((r) => r.result.ok === true)).toBe(true);

    const rotate = await call("POST", `/probes/${probeId}/rotate`);
    expect(rotate.status).toBe(200);
    const newToken = rotate.body.token as string;
    expect(newToken).not.toBe(oldToken);
    expect(rotate.body.probe.tokenHint).not.toBe(enrolled.body.probe.tokenHint);
    const jobAfter = await admin.repo.createProbeJob({ probeId, organizationId: orgId, projectId, monitorId: null, region, payload: payload(), expiresAt: new Date(Date.now() + 30_000) });
    expect((await claim(oldToken, { limit: 1 })).status).toBe(401);
    const claimed = await (await claim(newToken, { limit: 1 })).json() as { jobs: { id: string; leaseToken: string }[] };
    expect(claimed.jobs[0].id).toBe(jobAfter.id);
    expect((await submit(oldToken, jobAfter.id, claimed.jobs[0].leaseToken, { ok: true })).status).toBe(401);
    expect((await submit(newToken, jobAfter.id, claimed.jobs[0].leaseToken, { ok: true, statusCode: 200, latencyMs: 2 })).status).toBe(200);
  });

  it("accepts the same region name in another project and another workspace, but not twice in one project", async () => {
    const a = await signUp();
    const b = await signUp();
    const region = "shared-name";
    const first = await a.call("POST", "/probes", { name: "A", region });
    expect(first.status).toBe(201);
    expect((await a.call("POST", "/probes", { name: "Again", region })).body.code).toBe("region_in_use");
    expect((await b.call("POST", "/probes", { name: "B", region })).status).toBe(201);
    const other = (await a.call("POST", "/projects", { name: "Second" })).body.id as string;
    expect((await a.call("POST", "/probes", { name: "A2", region }, { "x-project-id": other })).status).toBe(201);
    // each project resolves the name to its own probe
    const mine = (await a.call("GET", "/probes")).body;
    expect(mine.enrolled.map((p: { id: string }) => p.id)).toEqual([first.body.probe.id]);
    expect(mine.canManage).toBe(true);
    const all = (await a.call("GET", "/probes", undefined, { "x-project-id": "all" })).body;
    expect(all.enrolled).toHaveLength(2);
    expect(all.canManage).toBe(false);
  });

  it("starts a check's own time when it is claimed, and never extends it on a later claim", async () => {
    const { call, orgId, projectId } = await signUp();
    const enrolled = await call("POST", "/probes", { name: "Clock", region: "clock" });
    const token = enrolled.body.token as string;
    const probeId = enrolled.body.probe.id as string;
    const job = await admin.repo.createProbeJob({ probeId, organizationId: orgId, projectId, monitorId: null, region: "clock", payload: payload({ timeoutMs: 20_000 }), expiresAt: new Date(Date.now() + 5000) });
    const before = Date.now();
    expect((await (await claim(token, { limit: 1, leaseSec: 1 })).json() as { jobs: unknown[] }).jobs).toHaveLength(1);
    const claimed = (await admin.repo.probeJob(job.id))!.expiresAt.getTime();
    expect(claimed).toBeGreaterThanOrEqual(before + 27_000);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await (await claim(token, { limit: 1, leaseSec: 1 })).json() as { jobs: unknown[] }).jobs).toHaveLength(1);
    expect((await admin.repo.probeJob(job.id))!.expiresAt.getTime()).toBe(claimed);
  });

  it("keeps a full probe connected through claims that take no work", async () => {
    const { call, orgId, projectId } = await signUp();
    const enrolled = await call("POST", "/probes", { name: "Full", region: "full" });
    const token = enrolled.body.token as string;
    const probeId = enrolled.body.probe.id as string;
    const job = await admin.repo.createProbeJob({ probeId, organizationId: orgId, projectId, monitorId: null, region: "full", payload: payload(), expiresAt: new Date(Date.now() + 30_000) });
    const beat = await claim(token, { limit: 0, capabilities: ["outbound-probe-v1"], version: "0.1.0" });
    expect(await beat.json()).toEqual({ jobs: [] });
    expect((await admin.repo.probeJob(job.id))?.state).toBe("pending");
    expect((await call("GET", "/probes")).body.enrolled[0]).toMatchObject({ connection: "connected", lastClaimAt: null, version: "0.1.0" });
  });

  it("does not queue a check the probe is too old to understand", async () => {
    const { call } = await signUp();
    const enrolled = await call("POST", "/probes", { name: "Old", region: "old" });
    const monitor = await call("POST", "/monitors", { name: "Pattern", type: "http", target: `${httpBase}/old`, keyword: "o+k", keywordMode: "matches", regions: ["old"] });
    expect(monitor.status).toBe(201);
    await park(monitor.body.id);
    await claim(enrolled.body.token, { limit: 0, capabilities: ["outbound-probe-v1"], version: "0.0.1" });
    const refused = await call("POST", `/monitors/${monitor.body.id}/check`);
    expect(refused.status).toBe(502);
    expect(refused.body.code).toBe("probe_unreachable");
    const queued = await admin.query("select id from probe_job where probe_id = $1", [enrolled.body.probe.id]);
    expect(queued).toHaveLength(0);
  });

  it("records every one of several checks that time out together on a probe with one slot", async () => {
    const { call, orgId } = await signUp();
    const enrolled = await call("POST", "/probes", { name: "Narrow", region: "narrow" });
    const runner = new OutboundProbe({ apiUrl: origin, token: enrolled.body.token, concurrency: 1, pollMs: 20, heartbeatMs: 100, log: silent });
    const started = runner.start();
    try {
      await waitFor(async () => (await call("GET", "/probes")).body.enrolled[0]?.connection === "connected");
      const made = await call("POST", "/monitors", { name: "Hang", type: "http", target: `${httpBase}/hang`, timeoutMs: 1000, regions: ["narrow"] });
      expect(made.status).toBe(201);
      await park(made.body.id);
      const stored = (await admin.repo.getMonitor(orgId, made.body.id, null))!;
      const runs = await Promise.all(Array.from({ length: 6 }, () => measure(stored, admin.repo)));
      for (const run of runs) {
        expect(run.out.inconclusive).toBeFalsy();
        expect(run.results).toEqual([expect.objectContaining({ region: "narrow", ok: false })]);
      }
    } finally {
      runner.stop();
      await started;
    }
  }, 60_000);

  it("does not let HTTP or TCP monitors reach private targets through a deployment's private region", async () => {
    const { call } = await signUp();
    const before = { ...env };
    Object.assign(env, { ALLOW_PRIVATE_TARGETS: "", PROBE_REGIONS: JSON.stringify({ "ops-net": { url: "http://127.0.0.1:9/", private: true } }), PROBE_SECRET: "fixture-only" });
    try {
      for (const v of [{ type: "http", target: `${httpBase}/ok` }, { type: "tcp", target: `127.0.0.1:${tcpPort}` }]) {
        const res = await call("POST", "/monitors", { name: "Reach in", regions: ["ops-net"], ...v });
        expect(res.status).toBe(400);
        expect(JSON.stringify(res.body)).toMatch(/private|allowed|internal/i);
      }
      // the project's own probe is the place for such a target
      expect((await call("POST", "/probes", { name: "Own", region: "own-net" })).status).toBe(201);
      const own = await call("POST", "/monitors", { name: "Own", type: "http", target: `${httpBase}/ok`, regions: ["own-net"] });
      expect(own.status).toBe(201);
      await park(own.body.id);
    } finally {
      for (const k of Object.keys(env)) if (!(k in before)) delete env[k];
      Object.assign(env, before);
      configureProbes({});
      configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });
    }
  });

  it("redacts credentials from results, incidents and finished jobs", async () => {
    const { call, orgId } = await signUp();
    const suffix = Math.random().toString(36).slice(2, 8);
    const region = `redact-${suffix}`;
    const enrolled = await call("POST", "/probes", { name: "Redaction", region });
    const token = enrolled.body.token as string;
    const probeId = enrolled.body.probe.id as string;
    const secret = "super-secret-probe-credential-12345";
    const monitor = await call("POST", "/monitors", {
      name: "Echo auth", type: "http", target: `${httpBase}/echo-auth`, regions: [region], failureThreshold: 1, headers: { authorization: `Bearer ${secret}` },
    });
    expect(monitor.status).toBe(201);
    await park(monitor.body.id);
    const runner = new OutboundProbe({ apiUrl: origin, token, concurrency: 1, pollMs: 20, log: silent });
    const started = runner.start();
    try {
      await waitFor(async () => (await call("GET", "/probes")).body.enrolled.find((p: { id: string }) => p.id === probeId)?.connection === "connected");
      expect((await call("POST", `/monitors/${monitor.body.id}/check`)).status).toBe(200);
    } finally {
      runner.stop();
      await started;
    }
    const detail = await call("GET", `/monitors/${monitor.body.id}`);
    expect(JSON.stringify(detail.body.results)).not.toContain(secret);
    const incidents = await call("GET", "/incidents");
    expect(JSON.stringify(incidents.body)).not.toContain(secret);
    const stored = await admin.query<{ payload: unknown; result: unknown }>("select payload, result from probe_job where probe_id = $1", [probeId]);
    expect(stored).toHaveLength(1);
    expect(stored[0].payload).toEqual({});
    expect(JSON.stringify(stored[0].result)).not.toContain(secret);
    expect(JSON.stringify((await call("GET", "/probes")).body)).not.toContain(secret);
    expect(orgId).toBeTruthy();
  });
});
