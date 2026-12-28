import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openDatabase } from "@openuptime/db-pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { hashInboundToken } from "./inbound";

vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));
vi.mock("@openuptime/kit/pinnedfetch", () => ({ pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init), outboundProxy: () => null, useOutboundProxy: () => {} }));

const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "inbound-test-secret-not-for-production", BETTER_AUTH_URL: ORIGIN, WEB_ORIGIN: ORIGIN, CRON_SECRET: "cron" };

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`../../../examples/inbound-alerts/${name}.json`, import.meta.url)), "utf8");

describe.skipIf(!url)("inbound alert integrations", () => {
  const app = createApp(openDatabase);
  const db = openDatabase(url!, { max: 1 });
  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ORIGIN}${path}`, init), env as never);
  const realFetch = globalThis.fetch;
  let sent: { url: string; body: any; headers: Headers }[] = [];
  let web: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
  });
  afterEach(() => {
    web?.mockClear();
    sent = [];
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await db.close(1);
  });

  function stubWebhook(handler?: (url: string, init: RequestInit) => Promise<Response> | Response) {
    sent = [];
    web = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (handler && target.startsWith("https://self.example.test/")) return handler(target, init ?? {});
      if (!target.startsWith("https://hooks.example.com/")) return realFetch(input, init);
      sent.push({
        url: target,
        body: JSON.parse(String(init?.body ?? "null")),
        headers: new Headers(init?.headers),
      });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", web);
  }

  async function signedIn() {
    const email = `inbound-${crypto.randomUUID()}@example.com`;
    const su = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "correct horse battery", name: "Ada" }),
    });
    expect(su.status).toBe(200);
    const signupBody = await su.json() as { user: { id: string } };
    const cookie = su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await raw(`/api${path}`, {
        method, headers: { cookie, "content-type": "application/json", origin: ORIGIN, ...headers },
        body: body === undefined ? (method === "POST" ? undefined : undefined) : JSON.stringify(body),
      });
      const parsed = await r.json().catch(() => null) as any;
      return { status: r.status, body: parsed, headers: r.headers };
    };
    const me = (await call("GET", "/me")).body;
    return { email, userId: signupBody.user.id, cookie, orgId: me.organization.id as string, projectId: me.projectId as string, call };
  }

  const postWebhook = (source: string, token: string, body: string | object) =>
    raw(`/api/inbound/webhook/${source}/${token}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("normalizes generic firing and recovery, deduplicates replays, ignores older events, reopens on a new occurrence, and keeps them internal", async () => {
    stubWebhook();
    const owner = await signedIn();
    const enabled = (await owner.call("POST", "/channels", { type: "webhook", name: "Enabled hook", config: { url: "https://hooks.example.com/enabled" } })).body;
    const disabled = (await owner.call("POST", "/channels", { type: "webhook", name: "Paused hook", config: { url: "https://hooks.example.com/disabled" }, enabled: false })).body;
    const created = await owner.call("POST", "/inbound", { source: "generic", name: "Payments alerts", channelIds: [enabled.id, disabled.id] });
    expect(created.status).toBe(201);
    expect(created.body.token).toMatch(/^oui_/);
    expect(created.body.tokenHint).toBe(created.body.token.slice(0, 8));
    expect(created.body).not.toHaveProperty("tokenHash");
    const { id, token } = created.body as { id: string; token: string };

    // A payload cannot choose channels or destinations: extra fields are ignored and only selected channels are used.
    const firingWithExtras = { ...JSON.parse(fixture("generic-firing")), channelIds: [crypto.randomUUID()], channels: ["https://evil.example.com/hook"] };
    const opened = await postWebhook("generic", token, firingWithExtras);
    expect(opened.status).toBe(200);
    const openedBody = await opened.json() as any;
    expect(openedBody.accepted).toBe(1);
    expect(openedBody.results[0]).toMatchObject({ identity: "payments-api-high-errors", state: "firing", action: "opened", notify: "opened" });
    const firstIncident = openedBody.results[0].incidentId as string;
    expect(firstIncident).toBeTruthy();
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://hooks.example.com/enabled");
    expect(sent[0].body).toMatchObject({
      kind: "incident.opened",
      incident: { id: firstIncident, title: "High 5xx rate on payments-api" },
      external: { source: "generic", identity: "payments-api-high-errors", state: "firing", summary: "High 5xx rate on payments-api" },
    });
    expect(sent[0].body.external.labels).toMatchObject({ alertname: "PaymentsApiHighErrors", environment: "production" });
    expect(sent[0].headers.get("webhook-id")).toMatch(/[0-9a-f-]{36}/);

    const detail = await owner.call("GET", `/inbound/${id}`);
    expect(JSON.stringify(detail.body)).not.toContain(token);
    expect(JSON.stringify(detail.body)).not.toContain("tokenHash");
    expect(detail.body.integration).toMatchObject({ id, source: "generic", enabled: true, channelIds: [enabled.id, disabled.id] });
    expect(detail.body.alerts).toEqual([expect.objectContaining({
      identity: "payments-api-high-errors", state: "firing", incidentId: firstIncident,
      summary: "High 5xx rate on payments-api", labels: expect.objectContaining({ service: "payments-api" }),
    })]);
    const firedDeliveries = detail.body.deliveries as any[];
    expect(firedDeliveries.find((d) => d.channelId === enabled.id)).toMatchObject({ status: "sent", ok: true, kind: "incident.opened" });
    expect(firedDeliveries.find((d) => d.channelId === disabled.id)).toMatchObject({ status: "skipped", error: "skipped: channel disabled" });

    // External alerts are internal automatic incidents: no monitor, no uptime change and nothing on a status page.
    const page = await owner.call("POST", "/status-pages", { slug: `inbound-${crypto.randomUUID().slice(0, 8)}`, title: "Public status" });
    expect(page.status).toBe(201);
    const publicIncidents = await raw(`/api/public/status/${page.body.slug}/incidents`);
    expect(publicIncidents.status).toBe(200);
    expect(await publicIncidents.json()).toEqual({ items: [], next: null });
    const incidents = (await owner.call("GET", "/incidents")).body as any[];
    expect(incidents.find((i) => i.id === firstIncident)).toMatchObject({ auto: true, monitorId: null, status: "investigating" });
    expect((await owner.call("GET", "/monitors")).body).toEqual([]);

    // Replaying the same firing event creates no second page or delivery.
    const replay = await postWebhook("generic", token, firingWithExtras);
    expect(replay.status).toBe(200);
    expect((await replay.json() as any).results[0]).toMatchObject({ action: "duplicate", identity: "payments-api-high-errors" });
    expect(sent).toHaveLength(1);
    expect((await owner.call("GET", "/incidents")).body).toHaveLength(1);
    const annotated = JSON.parse(fixture("generic-firing"));
    annotated.alerts[0].summary = "High 5xx rate on payments-api (updated)";
    const annotatedRes = await postWebhook("generic", token, annotated);
    expect((await annotatedRes.json() as any).results[0]).toMatchObject({ action: "duplicate" });
    expect(sent).toHaveLength(1);
    expect((await owner.call("GET", `/inbound/${id}`)).body.alerts[0]).toMatchObject({ summary: "High 5xx rate on payments-api (updated)", state: "firing" });

    // Recovery resolves the internal incident and sends the recovery transition.
    const resolved = await postWebhook("generic", token, fixture("generic-recovery"));
    expect(resolved.status).toBe(200);
    expect((await resolved.json() as any).results[0]).toMatchObject({ action: "resolved", notify: "resolved", state: "resolved", incidentId: firstIncident });
    expect(sent).toHaveLength(2);
    expect(sent[1].url).toBe("https://hooks.example.com/enabled");
    expect(sent[1].body).toMatchObject({ kind: "incident.resolved", incident: { id: firstIncident }, external: { state: "resolved" } });
    const afterResolve = await owner.call("GET", `/inbound/${id}`);
    expect(afterResolve.body.alerts[0]).toMatchObject({ state: "resolved", incidentId: firstIncident });
    expect(afterResolve.body.alerts[0].endsAt).toBe("2026-12-01T10:15:00.000Z");
    expect(afterResolve.body.deliveries.find((d: any) => d.channelId === enabled.id && d.kind === "incident.resolved")).toMatchObject({ status: "sent" });
    const incidentAfterResolve = (await owner.call("GET", `/incidents/${firstIncident}`)).body;
    expect(incidentAfterResolve.resolvedAt).toBeTruthy();

    // Replaying recovery is harmless, and an older firing cannot reopen the resolved alert.
    expect((await (await postWebhook("generic", token, fixture("generic-recovery"))).json() as any).results[0].action).toBe("duplicate");
    const stale = await postWebhook("generic", token, fixture("generic-firing"));
    expect(stale.status).toBe(200);
    expect((await stale.json() as any).results[0]).toMatchObject({ action: "ignored", reason: expect.stringMatching(/older event cannot reopen/) });
    expect(sent).toHaveLength(2);
    expect((await owner.call("GET", "/incidents")).body).toHaveLength(1);

    // A second recovery can arrive before its matching firing. It must advance the replay cutoff.
    const late = { ...firingWithExtras.alerts[0], startsAt: "2026-12-01T10:30:00Z" };
    const recoveryFirst = await postWebhook("generic", token, { ...late, state: "resolved", endsAt: "2026-12-01T10:40:00Z" });
    expect(recoveryFirst.status).toBe(200);
    const replayed = await postWebhook("generic", token, late);
    expect((await replayed.json() as any).results[0]).toMatchObject({ action: "ignored" });
    const latest = (await owner.call("GET", `/inbound/${id}`)).body.alerts[0];
    expect(latest).toMatchObject({ state: "resolved", endsAt: "2026-12-01T10:40:00.000Z" });
    expect(sent).toHaveLength(2);
    expect((await owner.call("GET", "/incidents")).body).toHaveLength(1);

    // A later occurrence with a newer startsAt can fire again as a new incident.
    const next = JSON.parse(fixture("generic-firing"));
    next.alerts[0].startsAt = "2026-12-01T11:00:00Z";
    next.alerts[0].summary = "High 5xx rate on payments-api (second occurrence)";
    const reopened = await postWebhook("generic", token, next);
    expect(reopened.status).toBe(200);
    const reopenedBody = await reopened.json() as any;
    expect(reopenedBody.results[0]).toMatchObject({ action: "opened", notify: "opened", state: "firing" });
    expect(reopenedBody.results[0].incidentId).not.toBe(firstIncident);
    expect(sent).toHaveLength(3);
    expect((await owner.call("GET", "/incidents")).body).toHaveLength(2);
  });

  it("binds each credential to its source and project, and supports rotation, revocation, validation, size and traffic limits", async () => {
    stubWebhook();
    const owner = await signedIn();
    const channel = (await owner.call("POST", "/channels", { type: "webhook", name: "Ops hook", config: { url: "https://hooks.example.com/ops" } })).body;

    const am = await owner.call("POST", "/inbound", { source: "alertmanager", name: "Alertmanager", channelIds: [channel.id] });
    const grafana = await owner.call("POST", "/inbound", { source: "grafana", name: "Grafana", channelIds: [channel.id] });
    const generic = await owner.call("POST", "/inbound", { source: "generic", name: "Generic", channelIds: [channel.id] });
    expect([am.status, grafana.status, generic.status]).toEqual([201, 201, 201]);
    const amToken = am.body.token as string;
    const grafanaToken = grafana.body.token as string;
    const genericToken = generic.body.token as string;

    // A token works only at its configured source path and only with its own format.
    expect((await postWebhook("grafana", amToken, fixture("alertmanager-firing"))).status).toBe(401);
    expect((await postWebhook("alertmanager", grafanaToken, fixture("grafana-firing"))).status).toBe(401);
    expect((await postWebhook("alertmanager", "oui_" + "x".repeat(43), fixture("alertmanager-firing"))).status).toBe(401);
    expect((await postWebhook("alertmanager", amToken, fixture("alertmanager-firing"))).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect((await owner.call("GET", `/inbound/${am.body.id}`)).body.alerts[0]).toMatchObject({
      source: "alertmanager", identity: "fp:a1b2c3d4e5f60718", state: "firing",
      summary: "Instance api-1.example.com is down", labels: expect.objectContaining({ instance: "api-1.example.com:9100" }),
    });

    // Rotation replaces the credential at once; state is kept and the old token is refused.
    const rotated = await owner.call("POST", `/inbound/${am.body.id}/rotate-token`);
    expect(rotated.status).toBe(200);
    const rotatedToken = rotated.body.token as string;
    expect(rotatedToken).not.toBe(amToken);
    expect((await postWebhook("alertmanager", amToken, fixture("alertmanager-firing"))).status).toBe(401);
    expect((await postWebhook("alertmanager", rotatedToken, fixture("alertmanager-firing"))).status).toBe(200);
    expect((await (await postWebhook("alertmanager", rotatedToken, fixture("alertmanager-recovery"))).json() as any).results[0])
      .toMatchObject({ action: "resolved", notify: "resolved" });
    expect((await postWebhook("alertmanager", rotatedToken, fixture("alertmanager-recovery"))).status).toBe(200);

    // Grafana accepts its own payload shape and source.
    expect((await postWebhook("grafana", grafanaToken, fixture("grafana-firing"))).status).toBe(200);
    expect((await owner.call("GET", `/inbound/${grafana.body.id}`)).body.alerts[0]).toMatchObject({
      source: "grafana", identity: "fp:f0e1d2c3b4a59687", state: "firing",
      summary: "Checkout p95 latency is above 800 ms",
    });

    // Revocation is permanent for that credential and cannot be rotated back.
    const revoked = await owner.call("POST", `/inbound/${am.body.id}/revoke`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.revokedAt).toBeTruthy();
    expect((await postWebhook("alertmanager", rotatedToken, fixture("alertmanager-firing"))).status).toBe(401);
    expect((await owner.call("POST", `/inbound/${am.body.id}/rotate-token`)).status).toBe(409);

    // A paused integration refuses its token until it is turned back on.
    expect((await owner.call("PATCH", `/inbound/${generic.body.id}`, { enabled: false })).status).toBe(200);
    expect((await postWebhook("generic", genericToken, fixture("generic-firing"))).status).toBe(401);
    expect((await owner.call("PATCH", `/inbound/${generic.body.id}`, { enabled: true })).status).toBe(200);

    // Malformed JSON and payloads are refused without touching state.
    expect((await raw(`/api/inbound/webhook/generic/${genericToken}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" })).status).toBe(400);
    const missing = await postWebhook("generic", genericToken, { alerts: [{ id: "x", state: "firing" }] });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).error).toMatch(/startsAt/);

    // Oversized payloads are refused with 413.
    const huge = JSON.stringify({ alerts: [{ id: "big", state: "firing", startsAt: "2026-12-01T10:00:00Z", summary: "x".repeat(70 * 1024) }] });
    expect((await postWebhook("generic", genericToken, huge)).status).toBe(413);

    // Excessive traffic for a credential is refused with 429 before parsing or writing.
    const digest = await hashInboundToken(grafanaToken);
    await db.query("insert into rate_limit (key, window_start, count) values ($1, now(), 60) on conflict (key) do update set window_start = now(), count = 60", [`inbound:token:${digest}`]);
    expect((await postWebhook("grafana", grafanaToken, fixture("grafana-recovery"))).status).toBe(429);

    // Mutations are manager-only and a credential from another workspace never works.
    const other = await signedIn();
    expect((await other.call("GET", `/inbound/${generic.body.id}`)).status).toBe(404);
    expect((await other.call("POST", "/inbound", { source: "generic", name: "Other", channelIds: [channel.id] })).status).toBe(400);
  });

  const firing = (id: string, startsAt = "2026-12-01T10:00:00Z", summary = `${id} is failing`) => ({ id, state: "firing", startsAt, summary });
  const recovery = (id: string, startsAt = "2026-12-01T10:00:00Z") => ({ id, state: "resolved", startsAt, endsAt: "2026-12-01T12:00:00Z", summary: `${id} is failing` });
  const result = async (r: Response) => { expect(r.status).toBe(200); return (await r.json() as any).results[0]; };

  it("sends an alert held back by maintenance on its first repeat after the window, once", async () => {
    stubWebhook();
    const owner = await signedIn();
    const channel = (await owner.call("POST", "/channels", { type: "webhook", name: "Hook", config: { url: "https://hooks.example.com/late" } })).body;
    const { id, token } = (await owner.call("POST", "/inbound", { source: "generic", name: "Late", channelIds: [channel.id] })).body;
    const window = await owner.call("POST", "/maintenance", { name: "Deploy", startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(window.status).toBe(201);
    const post = async (body: object) => result(await postWebhook("generic", token, body));

    const opened = await post(firing("same"));
    for (const name of ["newer", "gone"]) expect(await post(firing(name))).toMatchObject({ action: "opened", suppressed: true });
    // a repeat inside the window is still held back
    const inside = await post(firing("same"));
    expect(inside).toMatchObject({ action: "duplicate" });
    expect(inside).not.toHaveProperty("notify");
    expect(sent).toHaveLength(0);
    const states = async () => Object.fromEntries((await owner.call("GET", `/inbound/${id}`)).body.alerts.map((a: any) => [a.identity, a.openingSuppressed]));
    expect(await states()).toEqual({ same: true, newer: true, gone: true });

    await db.query("update maintenance_window set ends_at = now() - interval '1 second' where organization_id = $1", [owner.orgId]);
    expect(await post(firing("same"))).toMatchObject({ action: "duplicate", notify: "opened", incidentId: opened.incidentId, reason: "first notification after maintenance" });
    expect(sent.map((s) => [s.body.kind, s.body.incident.id])).toEqual([["incident.opened", opened.incidentId]]);
    expect(await post(firing("same"))).not.toHaveProperty("notify");
    expect(sent).toHaveLength(1);

    // the sender may have restarted the alert meanwhile: same incident, newer start
    expect(await post(firing("newer", "2026-12-01T10:30:00Z"))).toMatchObject({ action: "duplicate", notify: "opened" });
    expect(await post(firing("newer", "2026-12-01T10:30:00Z"))).not.toHaveProperty("notify");
    expect(sent).toHaveLength(2);

    // nobody heard of this one, so its recovery is not announced either
    const silent = await post(recovery("gone"));
    expect(silent).toMatchObject({ action: "resolved" });
    expect(silent).not.toHaveProperty("notify");
    expect(sent).toHaveLength(2);
    expect((await owner.call("GET", `/incidents/${silent.incidentId}`)).body.resolvedAt).toBeTruthy();
    // the one that was sent late recovers as usual
    expect(await post(recovery("same"))).toMatchObject({ action: "resolved", notify: "resolved" });
    expect(sent.at(-1)!.body).toMatchObject({ kind: "incident.resolved", incident: { id: opened.incidentId } });
    expect(await states()).toEqual({ same: false, newer: false, gone: false });
  });

  it.each(["revoke", "delete"])("closes the open incidents of a source without alerting when it is %sd", async (how) => {
    stubWebhook();
    const owner = await signedIn();
    const channel = (await owner.call("POST", "/channels", { type: "webhook", name: "Hook", config: { url: "https://hooks.example.com/end" } })).body;
    const make = async (name: string) => (await owner.call("POST", "/inbound", { source: "generic", name, channelIds: [channel.id] })).body as { id: string; token: string };
    const source = await make("Going");
    const other = await make("Staying");
    const mine = await result(await postWebhook("generic", source.token, firing("a")));
    const theirs = await result(await postWebhook("generic", other.token, firing("a")));
    expect(sent).toHaveLength(2);

    // another workspace cannot end it
    const stranger = await signedIn();
    const end = (who: typeof owner) => (how === "revoke" ? who.call("POST", `/inbound/${source.id}/revoke`) : who.call("DELETE", `/inbound/${source.id}`));
    expect((await end(stranger)).status).toBe(404);
    expect((await owner.call("GET", `/incidents/${mine.incidentId}`)).body.resolvedAt).toBeNull();

    expect((await end(owner)).status).toBe(how === "revoke" ? 200 : 204);
    expect((await owner.call("GET", `/incidents/${mine.incidentId}`)).body).toMatchObject({ status: "resolved", resolvedAt: expect.any(String) });
    expect((await owner.call("GET", `/incidents/${theirs.incidentId}`)).body.resolvedAt).toBeNull();
    expect(sent).toHaveLength(2);
    if (how === "revoke") expect((await owner.call("GET", `/inbound/${source.id}`)).body.alerts[0]).toMatchObject({ state: "resolved", endsAt: expect.any(String) });
    expect((await postWebhook("generic", source.token, firing("b"))).status).toBe(401);
  });

  it("keeps a channel that an inbound source still alerts through", async () => {
    stubWebhook();
    const owner = await signedIn();
    const channel = (await owner.call("POST", "/channels", { type: "webhook", name: "Hook", config: { url: "https://hooks.example.com/kept" } })).body;
    const source = (await owner.call("POST", "/inbound", { source: "generic", name: "Grafana prod", channelIds: [channel.id] })).body;
    const refused = await owner.call("DELETE", `/channels/${channel.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({
      error: "This channel is used by 1 inbound alert source (Grafana prod). Turn it off on that inbound alert source before removing it.",
      code: "channel_in_use", monitors: [], servers: [], inbound: [{ id: source.id, name: "Grafana prod" }],
    });
    const monitor = await owner.call("POST", "/monitors", { name: "Site", type: "http", target: "https://example.com", channelIds: [channel.id] });
    expect(monitor.status).toBe(201);
    expect((await owner.call("DELETE", `/channels/${channel.id}`)).body.error)
      .toBe("This channel is used by 1 monitor and 1 inbound alert source (Site, Grafana prod). Turn it off on that monitor and that inbound alert source before removing it.");
    // a server usage rule, a monitor and a source are named together, and each has to let go
    const { server } = await db.repo.createServer(owner.orgId, owner.projectId, { machineId: crypto.randomUUID(), name: "db-1", intervalSec: 60, monitorId: null, host: { hostname: "db-1", os: "linux", platform: "", kernel: "", arch: "", cpuModel: "", cores: 1, memTotal: 0, swapTotal: 0, bootTime: null, agentVersion: "" } });
    const rules = (channelIds: string[]) => owner.call("PUT", `/servers/${server.id}/alert-rules`, { rules: [{ metric: "cpu", threshold: 90, consecutiveReports: 2, channelIds }] });
    expect((await rules([channel.id])).status).toBe(200);
    expect((await owner.call("DELETE", `/channels/${channel.id}`)).body).toEqual({
      error: "This channel is used by 1 monitor, 1 server and 1 inbound alert source (Site, db-1, Grafana prod). Turn it off on that monitor, that server and that inbound alert source before removing it.",
      code: "channel_in_use", monitors: [{ id: monitor.body.id, name: "Site" }], servers: [{ id: server.id, name: "db-1" }], inbound: [{ id: source.id, name: "Grafana prod" }],
    });
    expect((await rules([])).status).toBe(200);
    expect((await owner.call("DELETE", `/monitors/${monitor.body.id}`)).status).toBeLessThan(300);
    // a revoked source can never send again
    expect((await owner.call("POST", `/inbound/${source.id}/revoke`)).status).toBe(200);
    expect((await owner.call("DELETE", `/channels/${channel.id}`)).status).toBe(204);
  });

  it("respects project-scoped channels and maintenance windows, and lets operators inspect state without credentials", async () => {
    stubWebhook();
    const owner = await signedIn();
    const projectB = (await owner.call("POST", "/projects", { name: "Project B" })).body;
    const channelA = (await owner.call("POST", "/channels", { type: "webhook", name: "A hook", config: { url: "https://hooks.example.com/a" } })).body;
    const channelB = (await owner.call("POST", "/channels", { type: "webhook", name: "B hook", config: { url: "https://hooks.example.com/b" }, scope: "project" }, { "x-project-id": projectB.id })).body;
    expect(channelB.projectId).toBe(projectB.id);

    // A project integration can only select that project's channels or workspace-wide channels.
    const wrongChannel = await owner.call("POST", "/inbound", { source: "generic", name: "Wrong", channelIds: [channelB.id] });
    expect(wrongChannel.status).toBe(400);
    expect((await owner.call("POST", "/inbound", { source: "generic", name: "Missing", channelIds: [crypto.randomUUID()] })).status).toBe(400);
    expect((await owner.call("POST", "/inbound", { source: "generic", name: "None", channelIds: [] })).status).toBe(400);

    const created = await owner.call("POST", "/inbound", { source: "generic", name: "A generic", channelIds: [channelA.id] });
    expect(created.status).toBe(201);
    const { id, token } = created.body as { id: string; token: string };

    // Project listing is scoped.
    expect((await owner.call("GET", "/inbound", undefined, { "x-project-id": projectB.id })).body).toEqual([]);
    expect((await owner.call("GET", "/inbound")).body).toEqual([expect.objectContaining({ id, projectId: owner.projectId })]);

    // A project-wide maintenance window suppresses notifications while still recording current state and delivery result.
    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 3600_000).toISOString();
    const window = await owner.call("POST", "/maintenance", { name: "Deploy window", startsAt, endsAt });
    expect(window.status).toBe(201);
    const idle = JSON.parse(fixture("generic-firing"));
    idle.alerts[0].id = "maintenance-alert";
    const suppressed = await postWebhook("generic", token, idle);
    expect(suppressed.status).toBe(200);
    const suppressedBody = await suppressed.json() as any;
    expect(suppressedBody.results[0]).toMatchObject({ action: "opened", notify: "opened", suppressed: true });
    expect(sent).toHaveLength(0);
    const detail = await owner.call("GET", `/inbound/${id}`);
    expect(JSON.stringify(detail.body)).not.toContain(token);
    expect(detail.body.alerts).toEqual([expect.objectContaining({ identity: "maintenance-alert", state: "firing" })]);
    expect(detail.body.deliveries).toEqual([expect.objectContaining({ status: "skipped", statusMessage: "suppressed: maintenance", kind: "incident.opened" })]);

    // Recovery during the same window closes the internal incident without notifying either.
    const recovery = JSON.parse(fixture("generic-recovery"));
    recovery.alerts[0].id = "maintenance-alert";
    recovery.alerts[0].startsAt = "2026-12-01T10:00:00Z";
    recovery.alerts[0].endsAt = "2026-12-01T10:20:00Z";
    const suppressedRecovery = await postWebhook("generic", token, recovery);
    expect(suppressedRecovery.status).toBe(200);
    expect((await suppressedRecovery.json() as any).results[0]).toMatchObject({ action: "resolved", notify: "resolved", suppressed: true });
    expect(sent).toHaveLength(0);
    const afterMaintenance = await owner.call("GET", `/inbound/${id}`);
    expect(afterMaintenance.body.alerts[0]).toMatchObject({ identity: "maintenance-alert", state: "resolved" });
    expect(afterMaintenance.body.deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "skipped", statusMessage: "suppressed: maintenance", kind: "incident.resolved" }),
    ]));

    // A member may inspect sources and state but cannot create, change or revoke them.
    const memberEmail = `inbound-member-${crypto.randomUUID()}@example.com`;
    const memberSignup = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: memberEmail, password: "correct horse battery", name: "Member" }),
    });
    expect(memberSignup.status).toBe(200);
    const memberId = ((await memberSignup.json()) as { user: { id: string } }).user.id;
    await db.query("insert into member (id, organization_id, user_id, role, created_at) values ($1, $2, $3, 'member', now())", [crypto.randomUUID(), owner.orgId, memberId]);
    const memberLogin = await raw("/api/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: memberEmail, password: "correct horse battery" }) });
    const loginCookie = memberLogin.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const active = await raw("/api/auth/organization/set-active", { method: "POST", headers: { cookie: loginCookie, "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ organizationId: owner.orgId }) });
    expect(active.status).toBe(200);
    const jar = new Map(loginCookie.split("; ").map((part) => [part.split("=")[0], part] as const));
    for (const c of active.headers.getSetCookie()) jar.set(c.split("=")[0], c.split(";")[0]);
    const memberCookie = [...jar.values()].join("; ");
    const member = async (method: string, path: string, body?: unknown) => {
      const r = await raw(`/api${path}`, { method, headers: { cookie: memberCookie, "content-type": "application/json", origin: ORIGIN }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    const memberDetail = await member("GET", `/inbound/${id}`);
    expect(memberDetail.status).toBe(200);
    expect(memberDetail.body.alerts[0]).toMatchObject({ identity: "maintenance-alert", state: "resolved" });
    expect((await member("POST", "/inbound", { source: "generic", name: "No", channelIds: [channelA.id] })).status).toBe(403);
    expect((await member("POST", `/inbound/${id}/revoke`)).status).toBe(403);
  });

  it("applies one batch containing both a firing and a recovery member", async () => {
    stubWebhook();
    const owner = await signedIn();
    const channel = (await owner.call("POST", "/channels", { type: "webhook", name: "Batch hook", config: { url: "https://hooks.example.com/batch" } })).body;
    const created = await owner.call("POST", "/inbound", { source: "generic", name: "Batch source", channelIds: [channel.id] });
    const { id, token } = created.body as { id: string; token: string };
    const first = await postWebhook("generic", token, {
      alerts: [{ id: "batch-a", state: "firing", startsAt: "2026-12-01T10:00:00Z", summary: "Batch A firing", labels: { alertname: "BatchA" } }],
    });
    expect((await first.json() as any).results[0]).toMatchObject({ action: "opened", notify: "opened" });
    const batch = await postWebhook("generic", token, {
      alerts: [
        { id: "batch-a", state: "resolved", startsAt: "2026-12-01T10:00:00Z", endsAt: "2026-12-01T10:15:00Z", summary: "Batch A recovered", labels: { alertname: "BatchA" } },
        { id: "batch-b", state: "firing", startsAt: "2026-12-01T10:05:00Z", summary: "Batch B firing", labels: { alertname: "BatchB" } },
      ],
    });
    expect(batch.status).toBe(200);
    const body = await batch.json() as any;
    expect(body.accepted).toBe(2);
    expect(body.results.map((r: any) => [r.identity, r.action, r.notify])).toEqual([
      ["batch-a", "resolved", "resolved"],
      ["batch-b", "opened", "opened"],
    ]);
    expect(sent.map((s) => s.body.kind)).toEqual(["incident.opened", "incident.resolved", "incident.opened"]);
    const detail = await owner.call("GET", `/inbound/${id}`);
    expect(detail.body.alerts.map((a: any) => [a.identity, a.state]).sort()).toEqual([["batch-a", "resolved"], ["batch-b", "firing"]]);
  });

  it("does not start a webhook loop when a selected channel points back at an inbound endpoint", async () => {
    const owner = await signedIn();
    const channel = (await owner.call("POST", "/channels", { type: "webhook", name: "Loop hook", config: { url: "https://hooks.example.com/temp" } })).body;
    const created = await owner.call("POST", "/inbound", { source: "generic", name: "Loop check", channelIds: [channel.id] });
    const { id, token } = created.body as { id: string; token: string };
    // Point the selected channel at this deployment's own inbound endpoint, authenticated with the same token.
    const pointed = await owner.call("PATCH", `/channels/${channel.id}`, { config: { url: `https://self.example.test/api/inbound/webhook/generic/${token}`, secret: channel.config.secret } });
    expect(pointed.status).toBe(200);
    stubWebhook(async (target, init) => {
      const path = new URL(target).pathname;
      return app.fetch(new Request(`${ORIGIN}${path}`, { method: init.method as string, headers: init.headers as HeadersInit, body: init.body as BodyInit }), env as never);
    });
    const firing = JSON.parse(fixture("generic-firing"));
    firing.alerts[0].id = "loop-test";
    const res = await postWebhook("generic", token, firing);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.results[0]).toMatchObject({ action: "opened", notify: "opened" });
    // The outbound payload is not accepted as an inbound generic event, so the echoed request stops with 400.
    expect(web).toHaveBeenCalledTimes(1);
    expect((await owner.call("GET", "/incidents")).body).toHaveLength(1);
    const detail = await owner.call("GET", `/inbound/${id}`);
    expect(detail.body.alerts).toHaveLength(1);
    expect(detail.body.alerts[0]).toMatchObject({ identity: "loop-test", state: "firing" });
    // Leave no due retry behind in the shared test database for another test's global retry sweep.
    await db.query("update alert_delivery set status = 'failed', next_attempt_at = null where incident_id = $1", [body.results[0].incidentId]);
  });
});
