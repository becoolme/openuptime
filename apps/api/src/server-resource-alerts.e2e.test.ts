import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "@openuptime/db-pg";
import type { ServerAlertRule, ServerAlertTransition } from "@openuptime/repo";
import { deliverNotice } from "./alerts";
import { createApp } from "./app";
import type { Edition } from "./edition";
import { sendEmail } from "./email";
import { unmetered, type Entitlements } from "./entitlements";
import { serverResourceNotice } from "./server-resource-alerts";
import { newWebhookSecret } from "./webhook-signing";
import agent019 from "./server-fixtures/agent-0.1.9.json";
import agent015 from "./server-fixtures/agent-0.1.5.json";

vi.mock("./email", async (original) => ({ ...await original<typeof import("./email")>(), sendEmail: vi.fn(async () => {}) }));

const email = vi.mocked(sendEmail);
afterEach(() => { vi.useRealTimers(); email.mockClear(); });

const transition = (o: Partial<ServerAlertRule> = {}, kind: ServerAlertTransition["kind"] = "triggered", value = 95): ServerAlertTransition => {
  const rule: ServerAlertRule = {
    id: "rule-1", serverId: "server-1", metric: "disk", mount: "/data", threshold: 90, consecutiveReports: 2, recoveryReports: 2,
    channelIds: [], aboveStreak: 0, belowStreak: 0, active: kind === "triggered", activeSince: null, lastReportId: null, createdAt: new Date(),
    ...o,
  };
  return { rule, kind, value, at: new Date("2026-12-27T12:00:00Z") };
};

describe("server usage notices", () => {
  it("names the disk mount, its usage and the threshold", () => {
    const notice = serverResourceNotice({ id: "s1", projectId: "p1", monitorId: "m1", name: "web-01", hostname: "web-01.example" }, transition());
    expect(notice.kind).toBe("server.resource");
    expect(notice.vars).toMatchObject({ name: "web-01", mount: "/data", value: "95.0%", threshold: "90%" });
    expect(notice.url).toMatch(/\/app\/servers\/s1$/);
    expect(notice.dedup).toBe("server-resource:s1:rule-1");
    expect(notice.resolves).toBe(false);
    expect(serverResourceNotice({ id: "s1", projectId: "p1", monitorId: "m1", name: "web-01", hostname: "" }, transition({}, "recovered", 40))).toMatchObject({
      kind: "server.resource.recovered", resolves: true, emoji: "🟢",
    });
  });
});

describe("server usage notice delivery", () => {
  afterEach(() => vi.unstubAllGlobals());
  const server = { id: "s1", projectId: "p1", monitorId: "m1", name: "web-01", hostname: "web-01.example" };
  const cases = (["cpu", "memory", "disk"] as const).flatMap((metric) => (["triggered", "recovered"] as const).map((kind) => ({ metric, kind })));

  it.each(cases)("writes one percent sign in the $metric $kind text, in both languages", async ({ metric, kind }) => {
    const notice = serverResourceNotice(server, transition({ metric, mount: metric === "disk" ? "/data" : "" }, kind, 95));
    for (const lang of ["en", "zh-CN"] as const) {
      await deliverNotice({ type: "email", name: "Ops", config: { to: "ops@example.com" } }, notice, lang);
      const mail = email.mock.calls.at(-1)![0];
      expect(mail.text).toContain("95.0%");
      expect(mail.text).toContain("90%");
      expect(`${mail.subject} ${mail.text} ${mail.html}`).not.toMatch(/%\s*%/);
      if (lang === "zh-CN") expect(mail.text).toContain("阈值");
    }
  });

  it("uses a webhook's own method, headers, template and signature", async () => {
    const fetched = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response("ok"));
    vi.stubGlobal("fetch", fetched);
    const config = {
      url: "https://1.1.1.1/hook", method: "PUT", headers: { "X-Team": "ops" }, secret: newWebhookSecret(),
      template: '{"text":"{{message}}","event":"{{event}}","status":"{{status}}","raw":{{payload}}}',
    };
    await deliverNotice({ type: "webhook", config }, serverResourceNotice(server, transition()));
    const init = fetched.mock.calls[0]![1]!;
    const headers = new Headers(init.headers);
    expect(init.method).toBe("PUT");
    expect(headers.get("x-team")).toBe("ops");
    expect(headers.get("webhook-signature")).toMatch(/^v1,/);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ event: "server.resource", status: "degraded", raw: { kind: "server.resource", monitor: { name: "web-01" }, server: { id: "s1" }, resource: { metric: "disk", value: 95 }, active: true } });
    expect(body.raw.id).toBe(headers.get("webhook-id"));
    await deliverNotice({ type: "webhook", config }, serverResourceNotice(server, transition({}, "recovered", 40)));
    expect(JSON.parse(String(fetched.mock.calls[1]![1]!.body))).toMatchObject({ event: "server.resource.recovered", status: "up" });
  });

  it("sends a webhook limited to some events only the ones it lists", async () => {
    const fetched = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetched);
    const to = (events: string[]) => deliverNotice({ type: "webhook", config: { url: "https://1.1.1.1/hook", events } }, serverResourceNotice(server, transition()));
    await expect(to(["incident.opened"])).rejects.toThrow("does not take server.resource alerts");
    expect(fetched).not.toHaveBeenCalled();
    await to(["server.resource"]);
    expect(fetched).toHaveBeenCalledTimes(1);
  });
});

const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123", BETTER_AUTH_URL: ORIGIN, WEB_ORIGIN: ORIGIN, CRON_SECRET: "cron" };

function harness(edition?: Edition) {
  const app = createApp(openDatabase, edition ? { edition } : undefined);
  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ORIGIN}${path}`, init), env as never);
  const signUp = async () => {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
    const su = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `sra-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`, password: "correct horse battery", name: "Ada" }),
    });
    expect(su.status).toBe(200);
    const cookie = su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    return async (method: string, path: string, body?: unknown) => {
      const r = await raw(`/api${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
  };
  const report = (key: string, body: unknown) =>
    raw("/api/agent/report", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { signUp, report };
}

const randomId = () => crypto.randomUUID().replace(/-/g, "");
const disk = (mount: string, pct: number, total = 1000) => ({ device: `/dev/${mount.replace(/\W/g, "") || "root"}`, mount, fs: "ext4", total, used: Math.round((total * pct) / 100) });

type Fixture = Record<string, any>;
function variant(base: Fixture, o: { cpu?: number; memUsed?: number; memTotal?: number; memPct?: number; disks?: ReturnType<typeof disk>[]; reportId?: string | null; machineId?: string } = {}) {
  const b: Fixture = structuredClone(base);
  if (o.machineId) b.machineId = o.machineId;
  if ("reportId" in base && o.reportId !== null) b.reportId = o.reportId ?? randomId();
  if (o.reportId === null) delete b.reportId;
  if (o.cpu !== undefined) b.metrics.cpu = o.cpu;
  if (o.memTotal !== undefined) b.host.memTotal = o.memTotal;
  if (o.memUsed !== undefined) b.metrics.memUsed = o.memUsed;
  if (o.memPct !== undefined) b.metrics.memUsed = Math.round((b.host.memTotal * o.memPct) / 100);
  if (o.disks !== undefined) b.disks = o.disks;
  return b;
}

describe.skipIf(!url)("Server usage alerts", () => {
  it("warns once on a sustained CPU rule, ignores a spike, recovers once, and does not advance on replayed report ids or gaps", async () => {
    const { signUp, report } = harness();
    const call = await signUp();
    const { key } = (await call("GET", "/servers/agent-key")).body;
    const channel = (await call("POST", "/channels", { type: "email", name: "Ops", config: { to: "ops@example.com" }, autoEnable: false })).body;
    expect(channel.id).toBeTruthy();
    email.mockClear();

    let clock = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    const tick = (sec = 61) => { clock += sec * 1000; vi.setSystemTime(clock); };
    const send = async (body: Fixture, advance = true) => { if (advance) tick(); return report(key, body); };
    const machineId = randomId().slice(0, 24);
    const base = variant(agent019, { machineId });
    expect((await send(base, false)).status).toBe(200);
    const s = (await call("GET", "/servers")).body.servers[0];

    const saved = await call("PUT", `/servers/${s.id}/alert-rules`, { rules: [
      { metric: "cpu", threshold: 90, consecutiveReports: 3, recoveryReports: 2, channelIds: [channel.id] },
    ] });
    expect(saved.status).toBe(200);
    expect(saved.body.rules[0]).toMatchObject({ metric: "cpu", threshold: 90, consecutiveReports: 3, recoveryReports: 2, channelIds: [channel.id], active: false });

    // one-report spike is ignored
    await send(variant(base, { cpu: 95 }));
    await send(variant(base, { cpu: 20 }));
    expect(email).not.toHaveBeenCalled();
    // three high reports in a row warn once
    await send(variant(base, { cpu: 95 }));
    await send(variant(base, { cpu: 96 }));
    expect(email).not.toHaveBeenCalled();
    await send(variant(base, { cpu: 97 }));
    expect(email).toHaveBeenCalledTimes(1);
    expect(email.mock.calls[0][0]).toMatchObject({ to: "ops@example.com" });
    expect(email.mock.calls[0][0].subject).toContain("CPU usage is high");
    expect(email.mock.calls[0][0].text).toContain("97.0%");
    expect(email.mock.calls[0][0].text).toContain("90%");
    let detail = (await call("GET", `/servers/${s.id}`)).body;
    expect(detail.resourceRules[0]).toMatchObject({ active: true, current: 97 });
    // a further high report does not warn again
    await send(variant(base, { cpu: 98 }));
    expect(email).toHaveBeenCalledTimes(1);
    // recovery needs two low reports in a row
    await send(variant(base, { cpu: 10 }));
    expect(email).toHaveBeenCalledTimes(1);
    await send(variant(base, { cpu: 11 }));
    expect(email).toHaveBeenCalledTimes(2);
    expect(email.mock.calls[1][0].subject).toContain("CPU usage recovered");
    expect(email.mock.calls[1][0].text).toContain("11.0%");
    await send(variant(base, { cpu: 12 }));
    expect(email).toHaveBeenCalledTimes(2);
    detail = (await call("GET", `/servers/${s.id}`)).body;
    expect(detail.resourceRules[0]).toMatchObject({ active: false });

    // replaying an accepted report id cannot advance a streak
    email.mockClear();
    const id = randomId();
    await send(variant(base, { cpu: 95, reportId: id }));
    expect((await send(variant(base, { cpu: 95, reportId: id }), false)).status).toBe(200);
    await send(variant(base, { cpu: 96 })); // second distinct high report
    // An older retry can arrive after a newer report. It must not replace that reading or count as the third.
    expect((await send(variant(base, { cpu: 95, reportId: id }))).status).toBe(200);
    expect((await call("GET", `/servers/${s.id}`)).body.resourceRules[0].current).toBe(96);
    expect(email).not.toHaveBeenCalled();
    await send(variant(base, { cpu: 95 })); // third distinct high report
    expect(email).toHaveBeenCalledTimes(1);

    // a gap in reporting resets the recovery streak
    await send(variant(base, { cpu: 10 }));
    tick(600);
    await send(variant(base, { cpu: 10 }), false);
    expect(email).toHaveBeenCalledTimes(1);
    await send(variant(base, { cpu: 10 }));
    expect(email).toHaveBeenCalledTimes(2);
    expect(email.mock.calls[1][0].subject).toContain("CPU usage recovered");
  });

  it("keeps disk rules per mount, reports the full mount, and never clears an active rule on missing data", async () => {
    const { signUp, report } = harness();
    const call = await signUp();
    const { key } = (await call("GET", "/servers/agent-key")).body;
    const channel = (await call("POST", "/channels", { type: "email", name: "Ops", config: { to: "ops@example.com" }, autoEnable: false })).body;
    email.mockClear();
    let clock = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    const tick = (sec = 61) => { clock += sec * 1000; vi.setSystemTime(clock); };
    const send = async (body: Fixture, advance = true) => { if (advance) tick(); return report(key, body); };
    const machineId = randomId().slice(0, 24);
    const base = variant(agent019, { machineId });
    expect((await send(base, false)).status).toBe(200);
    const s = (await call("GET", "/servers")).body.servers[0];
    expect((await call("PUT", `/servers/${s.id}/alert-rules`, { rules: [
      { metric: "disk", mount: "/data", threshold: 90, consecutiveReports: 2, recoveryReports: 2, channelIds: [channel.id] },
      { metric: "disk", mount: "/logs", threshold: 80, consecutiveReports: 2, recoveryReports: 2, channelIds: [channel.id] },
    ] })).status).toBe(200);

    const both = (data: number, logs: number) => variant(base, { disks: [disk("/", 10, 10000), disk("/data", data), disk("/logs", logs)] });
    // /data fills while the total disk utilization stays low (about 8%)
    await send(both(95, 10));
    expect(email).not.toHaveBeenCalled();
    await send(both(95, 10));
    expect(email).toHaveBeenCalledTimes(1);
    expect(email.mock.calls[0][0].subject).toContain("disk usage is high on /data");
    expect(email.mock.calls[0][0].text).toContain("/data");
    expect(email.mock.calls[0][0].text).toContain("95.0%");
    expect(email.mock.calls[0][0].text).toContain("90%");
    let rules = (await call("GET", `/servers/${s.id}`)).body.resourceRules;
    expect(rules.find((r: any) => r.mount === "/data")).toMatchObject({ active: true, current: 95 });
    expect(rules.find((r: any) => r.mount === "/logs")).toMatchObject({ active: false, current: 10 });

    // a missing mount or an unknown total cannot clear an active warning
    await send(variant(base, { disks: [disk("/", 10, 10000), disk("/logs", 10)] }));
    await send(variant(base, { disks: [disk("/", 10, 10000), { ...disk("/data", 0), total: 0 }] }));
    expect(email).toHaveBeenCalledTimes(1);
    rules = (await call("GET", `/servers/${s.id}`)).body.resourceRules;
    expect(rules.find((r: any) => r.mount === "/data")).toMatchObject({ active: true, current: null });

    // other mounts keep their own state
    await send(both(95, 85));
    await send(both(95, 85));
    expect(email).toHaveBeenCalledTimes(2);
    expect(email.mock.calls[1][0].subject).toContain("disk usage is high on /logs");
    rules = (await call("GET", `/servers/${s.id}`)).body.resourceRules;
    expect(rules.find((r: any) => r.mount === "/data")).toMatchObject({ active: true });
    expect(rules.find((r: any) => r.mount === "/logs")).toMatchObject({ active: true });
    await send(both(95, 10));
    await send(both(95, 10));
    expect(email).toHaveBeenCalledTimes(3);
    expect(email.mock.calls[2][0].subject).toContain("disk usage recovered on /logs");
    rules = (await call("GET", `/servers/${s.id}`)).body.resourceRules;
    expect(rules.find((r: any) => r.mount === "/data")).toMatchObject({ active: true });
    expect(rules.find((r: any) => r.mount === "/logs")).toMatchObject({ active: false });
  });

  it("keeps an active warning when its rule is saved again with different channels", async () => {
    const { signUp, report } = harness();
    const call = await signUp();
    const { key } = (await call("GET", "/servers/agent-key")).body;
    const first = (await call("POST", "/channels", { type: "email", name: "First", config: { to: "first@example.com" }, autoEnable: false })).body;
    const second = (await call("POST", "/channels", { type: "email", name: "Second", config: { to: "second@example.com" }, autoEnable: false })).body;
    email.mockClear();
    let clock = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    const tick = (sec = 61) => { clock += sec * 1000; vi.setSystemTime(clock); };
    const send = async (body: Fixture, advance = true) => { if (advance) tick(); return report(key, body); };
    const base = variant(agent019, { machineId: randomId().slice(0, 24) });
    expect((await send(base, false)).status).toBe(200);
    const s = (await call("GET", "/servers")).body.servers[0];
    const rule = { metric: "cpu", threshold: 90, consecutiveReports: 1, recoveryReports: 2, channelIds: [first.id] };
    await call("PUT", `/servers/${s.id}/alert-rules`, { rules: [rule] });
    await send(variant(base, { cpu: 95 }));
    expect(email).toHaveBeenCalledTimes(1);
    expect(email.mock.calls[0][0]).toMatchObject({ to: "first@example.com" });
    // saving the same rule for another channel keeps its active warning and sends no second warning
    const saved = await call("PUT", `/servers/${s.id}/alert-rules`, { rules: [{ ...rule, channelIds: [second.id] }] });
    expect(saved.status).toBe(200);
    expect(saved.body.rules[0]).toMatchObject({ active: true, channelIds: [second.id] });
    await send(variant(base, { cpu: 95 }));
    expect(email).toHaveBeenCalledTimes(1);
    await send(variant(base, { cpu: 10 }));
    await send(variant(base, { cpu: 10 }));
    expect(email).toHaveBeenCalledTimes(2);
    expect(email.mock.calls[1][0]).toMatchObject({ to: "second@example.com" });
    expect(email.mock.calls[1][0].subject).toContain("CPU usage recovered");
  });

  it("does not treat an unknown memory total as recovery", async () => {
    const { signUp, report } = harness();
    const call = await signUp();
    const { key } = (await call("GET", "/servers/agent-key")).body;
    const channel = (await call("POST", "/channels", { type: "email", name: "Ops", config: { to: "ops@example.com" }, autoEnable: false })).body;
    email.mockClear();
    let clock = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    const tick = (sec = 61) => { clock += sec * 1000; vi.setSystemTime(clock); };
    const send = async (body: Fixture, advance = true) => { if (advance) tick(); return report(key, body); };
    const base = variant(agent019, { machineId: randomId().slice(0, 24), memTotal: 1000, memUsed: 100 });
    expect((await send(base, false)).status).toBe(200);
    const s = (await call("GET", "/servers")).body.servers[0];
    await call("PUT", `/servers/${s.id}/alert-rules`, { rules: [
      { metric: "memory", threshold: 80, consecutiveReports: 1, recoveryReports: 2, channelIds: [channel.id] },
    ] });
    await send(variant(base, { memPct: 90 }));
    expect(email).toHaveBeenCalledTimes(1);
    expect(email.mock.calls[0][0].subject).toContain("memory usage is high");
    // total unknown: neither high nor low, so the warning stays active
    await send(variant(base, { memTotal: 0, memUsed: 0 }));
    await send(variant(base, { memTotal: 0, memUsed: 0 }));
    expect(email).toHaveBeenCalledTimes(1);
    expect((await call("GET", `/servers/${s.id}`)).body.resourceRules[0]).toMatchObject({ active: true, current: null });
    // two real low reports recover once
    await send(variant(base, { memPct: 10 }));
    await send(variant(base, { memPct: 10 }));
    expect(email).toHaveBeenCalledTimes(2);
    expect(email.mock.calls[1][0].subject).toContain("memory usage recovered");
  });

  it("works with a recorded older agent report without report ids", async () => {
    const { signUp, report } = harness();
    const call = await signUp();
    const { key } = (await call("GET", "/servers/agent-key")).body;
    const channel = (await call("POST", "/channels", { type: "email", name: "Ops", config: { to: "ops@example.com" }, autoEnable: false })).body;
    email.mockClear();
    let clock = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    const tick = (sec = 61) => { clock += sec * 1000; vi.setSystemTime(clock); };
    const send = async (body: Fixture, advance = true) => { if (advance) tick(); return report(key, body); };
    const base = variant(agent015, { machineId: randomId().slice(0, 24) });
    expect((await send(base, false)).status).toBe(200);
    const s = (await call("GET", "/servers")).body.servers[0];
    expect(s).toMatchObject({ name: "db-01", agentVersion: "0.1.5", tags: [] });
    expect(s.snapshot).not.toHaveProperty("reportId");
    await call("PUT", `/servers/${s.id}/alert-rules`, { rules: [
      { metric: "disk", mount: "/var/lib/data", threshold: 90, consecutiveReports: 2, recoveryReports: 1, channelIds: [channel.id] },
    ] });
    await send(variant(base, { disks: [disk("/", 10), disk("/var/lib/data", 95)] }));
    await send(variant(base, { disks: [disk("/", 10), disk("/var/lib/data", 95)] }));
    expect(email).toHaveBeenCalledTimes(1);
    expect(email.mock.calls[0][0].text).toContain("/var/lib/data");
    await send(variant(base, { disks: [disk("/", 10), disk("/var/lib/data", 10)] }));
    expect(email).toHaveBeenCalledTimes(2);
    expect(email.mock.calls[1][0].subject).toContain("disk usage recovered on /var/lib/data");
  });

  it("honors server mutes and maintenance windows for warnings and recoveries", async () => {
    const { signUp, report } = harness();
    const call = await signUp();
    const { key } = (await call("GET", "/servers/agent-key")).body;
    const channel = (await call("POST", "/channels", { type: "email", name: "Ops", config: { to: "ops@example.com" }, autoEnable: false })).body;
    email.mockClear();
    const realNow = Date.now();
    let clock = realNow - 61_000;
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    const tick = (sec = 61) => { clock += sec * 1000; vi.setSystemTime(clock); };
    const send = async (body: Fixture, advance = true) => { if (advance) tick(); return report(key, body); };
    const base = variant(agent019, { machineId: randomId().slice(0, 24) });
    expect((await send(base, false)).status).toBe(200);
    const s = (await call("GET", "/servers")).body.servers[0];
    await call("PUT", `/servers/${s.id}/alert-rules`, { rules: [
      { metric: "cpu", threshold: 90, consecutiveReports: 2, recoveryReports: 1, channelIds: [channel.id] },
    ] });

    // A partial streak before the mute must not join a fresh streak after the mute.
    await send(variant(base, { cpu: 95 }));
    expect(email).not.toHaveBeenCalled();
    // the server's own mute holds high readings still, so no warning is consumed by the mute
    expect((await call("POST", `/servers/${s.id}/mute`, { minutes: 60 })).status).toBe(200);
    await send(variant(base, { cpu: 95 }));
    await send(variant(base, { cpu: 95 }));
    expect(email).not.toHaveBeenCalled();
    expect((await call("GET", `/servers/${s.id}`)).body.resourceRules[0]).toMatchObject({ active: false });
    expect((await call("DELETE", `/servers/${s.id}/mute`)).status).toBe(200);
    // the ended window uses the database clock, not the test's moved clock
    await new Promise((resolve) => setTimeout(resolve, 10));
    await send(variant(base, { cpu: 95 }));
    expect(email).not.toHaveBeenCalled();
    await send(variant(base, { cpu: 95 }));
    expect(email).toHaveBeenCalledTimes(1);

    // a project-wide maintenance window holds back the recovery until it ends
    const wall = realNow;
    const window = await call("POST", "/maintenance", { name: "Upgrade", startsAt: new Date(wall - 3600_000).toISOString(), endsAt: new Date(wall + 3600_000).toISOString() });
    expect(window.status).toBe(201);
    await send(variant(base, { cpu: 10 }));
    expect(email).toHaveBeenCalledTimes(1);
    expect((await call("DELETE", `/maintenance/${window.body.id}`)).status).toBe(204);
    await send(variant(base, { cpu: 10 }));
    expect(email).toHaveBeenCalledTimes(2);
    expect(email.mock.calls[1][0].subject).toContain("CPU usage recovered");
  });

  it("routes to allowed channels only and lets an action recover when the server stops reporting", async () => {
    let denied = "";
    const policy = vi.fn(async (_org: string, input: { channelId: string; kind: string }) => input.channelId !== denied);
    const edition: Edition = { entitlements: () => ({ ...unmetered, allowAlertChannel: policy } as Entitlements) };
    const { signUp, report } = harness(edition);
    const call = await signUp();
    const { key } = (await call("GET", "/servers/agent-key")).body;
    const first = (await call("POST", "/channels", { type: "email", name: "Allowed", config: { to: "allowed@example.com" }, autoEnable: false })).body;
    const second = (await call("POST", "/channels", { type: "email", name: "Denied", config: { to: "denied@example.com" }, autoEnable: false })).body;
    denied = second.id;
    email.mockClear();
    let clock = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    const tick = (sec = 61) => { clock += sec * 1000; vi.setSystemTime(clock); };
    const send = async (body: Fixture, advance = true) => { if (advance) tick(); return report(key, body); };
    const base = variant(agent019, { machineId: randomId().slice(0, 24) });
    expect((await send(base, false)).status).toBe(200);
    const s = (await call("GET", "/servers")).body.servers[0];
    await call("PUT", `/servers/${s.id}/alert-rules`, { rules: [
      { metric: "cpu", threshold: 90, consecutiveReports: 2, recoveryReports: 1, channelIds: [first.id, second.id] },
    ] });
    await send(variant(base, { cpu: 95 }));
    await send(variant(base, { cpu: 95 }));
    expect(email).toHaveBeenCalledTimes(1);
    expect(email.mock.calls[0][0]).toMatchObject({ to: "allowed@example.com" });
    expect(policy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ kind: "server.resource", channelId: first.id, incidentId: null, monitorId: s.monitorId }));
    expect(policy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ kind: "server.resource", channelId: second.id }));
    const log = (await call("GET", "/alert-log")).body;
    expect(log.find((row: any) => row.channelName === "Allowed" && row.kind === "server.resource")).toMatchObject({ status: "sent", ok: true });
    expect(log.find((row: any) => row.channelName === "Denied" && row.kind === "server.resource")).toMatchObject({ status: "skipped", error: "skipped: not selected by alert routing policy" });

    // stopping reports keeps the last warning active and sends no resource recovery; the offline monitor is untouched
    email.mockClear();
    tick(3600);
    expect(email).not.toHaveBeenCalled();
    expect((await call("GET", `/servers/${s.id}`)).body.resourceRules[0]).toMatchObject({ active: true });
    expect((await call("GET", `/monitors/${s.monitorId}`)).body.type).toBe("heartbeat");
  });

  it("records the heartbeat before notices go out, and sends them together", async () => {
    const { signUp, report } = harness();
    const call = await signUp();
    const { key } = (await call("GET", "/servers/agent-key")).body;
    const channel = (await call("POST", "/channels", { type: "email", name: "Ops", config: { to: "ops@example.com" }, autoEnable: false })).body;
    email.mockClear();
    let clock = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    const base = variant(agent019, { machineId: randomId().slice(0, 24) });
    expect((await report(key, base)).status).toBe(200);
    const s = (await call("GET", "/servers")).body.servers[0];
    const rule = { threshold: 80, consecutiveReports: 1, recoveryReports: 1, channelIds: [channel.id] };
    await call("PUT", `/servers/${s.id}/alert-rules`, { rules: [{ metric: "cpu", ...rule }, { metric: "memory", ...rule }] });
    const before = (await call("GET", `/monitors/${s.monitorId}`)).body.lastCheckedAt;
    // both sends hang until released: a channel that never answers must not hold back the heartbeat or the other notice
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    email.mockImplementation(async () => { await held; });
    clock += 61_000; vi.setSystemTime(clock);
    const pending = report(key, variant(base, { cpu: 95, memTotal: 1000, memUsed: 950 }));
    try {
      await vi.waitFor(() => expect(email).toHaveBeenCalledTimes(2), { timeout: 10_000 });
      const after = (await call("GET", `/monitors/${s.monitorId}`)).body.lastCheckedAt;
      expect(after).toBeTruthy();
      expect(after).not.toBe(before);
    } finally {
      release();
      email.mockImplementation(async () => {});
    }
    expect((await pending).status).toBe(200);
  });

  it("validates rule definitions and channel ownership", async () => {
    const { signUp, report } = harness();
    const call = await signUp();
    const { key } = (await call("GET", "/servers/agent-key")).body;
    const channel = (await call("POST", "/channels", { type: "email", name: "Ops", config: { to: "ops@example.com" }, autoEnable: false })).body;
    let clock = Date.now() - 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    const base = variant(agent019, { machineId: randomId().slice(0, 24) });
    clock += 61_000; vi.setSystemTime(clock);
    expect((await report(key, base)).status).toBe(200);
    const s = (await call("GET", "/servers")).body.servers[0];
    const put = (rules: unknown[]) => call("PUT", `/servers/${s.id}/alert-rules`, { rules });
    expect((await put([{ metric: "disk", mount: "", threshold: 90, consecutiveReports: 2 }])).status).toBe(400);
    expect((await put([{ metric: "cpu", mount: "/", threshold: 90, consecutiveReports: 2 }])).status).toBe(400);
    expect((await put([{ metric: "cpu", threshold: 0, consecutiveReports: 2 }])).status).toBe(400);
    expect((await put([{ metric: "cpu", threshold: 90, consecutiveReports: 0 }])).status).toBe(400);
    expect((await put([{ metric: "cpu", threshold: 90, consecutiveReports: 2 }, { metric: "cpu", threshold: 80, consecutiveReports: 2 }])).status).toBe(400);
    expect((await put([{ metric: "cpu", threshold: 90, consecutiveReports: 2, channelIds: ["00000000-0000-4000-8000-000000000000"] }])).body.code).toBe("unknown_channel");
    expect((await put([{ metric: "disk", mount: "/data", threshold: 90, consecutiveReports: 2, channelIds: [channel.id] }])).status).toBe(200);
    // a channel still used by a server rule cannot be removed
    const blocked = await call("DELETE", `/channels/${channel.id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ code: "channel_in_use", servers: [{ id: s.id }] });
    expect((await put([{ metric: "disk", mount: "/data", threshold: 90, consecutiveReports: 2, channelIds: [] }])).status).toBe(200);
    expect((await call("DELETE", `/channels/${channel.id}`)).status).toBe(204);
  });
});
