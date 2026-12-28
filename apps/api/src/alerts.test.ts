import { afterEach, describe, expect, it, vi } from "vitest";
import { sendPush } from "./apns";
import { sendWebPush } from "./webpush";
import { configureEmail, sendEmail } from "./email";
import { signWebhook } from "./webhook-signing";
import { clearProjectNames, deliver, dispatchAlert, previewChatMessages, retryDeliveries, sendEscalations, sendReminders, withProject } from "./alerts";
import { unmetered } from "./entitlements";

// these tests stub the global fetch and use made-up host names; the pinned connection would bypass the stub and go to the real network
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));
vi.mock("./email", async (orig) => ({ ...(await orig<typeof import("./email")>()), sendEmail: vi.fn(async () => {}) }));
vi.mock("./apns", () => ({ sendPush: vi.fn(async () => {}) }));
vi.mock("./webpush", async (orig) => ({ ...(await orig<typeof import("./webpush")>()), sendWebPush: vi.fn(async () => {}) }));
vi.mock("@openuptime/kit/pinnedfetch", () => ({ pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init), outboundProxy: () => null, useOutboundProxy: () => {} }));

const ev = { kind: "incident.opened" as const, incident: { id: "i1", title: "Down" }, monitor: { name: "API", target: "https://x" } };

afterEach(() => vi.unstubAllGlobals());

describe("incident link in chat alerts", () => {
  afterEach(() => configureEmail({ WEB_ORIGIN: "" } as never));

  it("ends a chat message with the incident's address, but not a test alert or a webhook", async () => {
    configureEmail({ WEB_ORIGIN: "https://app.example.test" } as never);
    const fetchMock = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const slack = { type: "slack", config: { url: "https://hooks.example.test/a" } };
    await deliver(slack, ev, "🔴 API is down");
    await deliver(slack, { ...ev, test: true }, "test");
    await deliver({ type: "webhook", config: { url: "https://hooks.example.test/b" } }, ev, "🔴 API is down");
    const bodies = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));
    expect(bodies[0].text).toBe("🔴 API is down\nhttps://app.example.test/app/incidents/i1");
    expect(bodies[1].text).toBe("test");
    expect(JSON.stringify(bodies[2])).not.toContain("/app/incidents/");
  });

  it("does not send what the failing check saw to a webhook", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const withDiag = { ...ev, incident: { ...ev.incident, evaluationNote: "3 consecutive failed checks", diagnostics: { checkedAt: "2026-11-16T00:00:00.000Z", regions: [{ region: "auto", ok: false, diagnosis: { kind: "http", body: "internal detail" } }] } } };
    await deliver({ type: "webhook", config: { url: "https://hooks.example.test/b" } }, withDiag as never, "🔴 API is down");
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.incident).toEqual({ id: "i1", title: "Down", evaluationNote: "3 consecutive failed checks" });
    expect(JSON.stringify(sent)).not.toContain("internal detail");
  });

  it("keeps the link whole when a long message is cut to fit the channel", async () => {
    configureEmail({ WEB_ORIGIN: "https://app.example.test/" } as never);
    const fetchMock = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const long = "🔴 API is down: " + "错".repeat(5000);
    const link = "https://app.example.test/app/incidents/i1";
    await deliver({ type: "discord", config: { url: "https://discord.example.test/api/webhooks/1/x" } }, ev, long);
    await deliver({ type: "telegram", config: { botToken: "t", chatId: "1" } }, ev, long);
    await deliver({ type: "ntfy", config: { url: "https://ntfy.example.test", topic: "t" } }, ev, long);
    await deliver({ type: "teams", config: { url: "https://teams.example.test/hook" } }, ev, long);
    const [discord, telegram, ntfy, teams] = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));
    const card = teams.attachments[0].content.body[0].text as string;
    for (const [text, limit] of [[discord.content, 2000], [telegram.text, 4096], [card, 4000]] as [string, number][]) {
      expect(text.length).toBeLessThanOrEqual(limit);
      expect(text).toMatch(/…\n/);
    }
    expect(discord.content.endsWith(`\n${link}`)).toBe(true);
    expect(telegram.text.endsWith(`\n${link}`)).toBe(true);
    expect(card.endsWith("/app/incidents/i1")).toBe(true);
    expect(new TextEncoder().encode(ntfy.message).length).toBeLessThanOrEqual(4096);
    expect(ntfy.message.endsWith(`…\n${link}`)).toBe(true);
  });
});

describe("webhook channel", () => {
  const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  it("signs the exact body it sends, and sends an id and timestamp without a secret too", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await deliver({ type: "webhook", config: { url: "https://hooks.example.test/w", secret } }, { ...ev, deliveryId: "d-42" }, "down");
    await deliver({ type: "webhook", config: { url: "https://hooks.example.test/w" } }, ev, "down");
    const [signed, plain] = fetchMock.mock.calls.map((c) => ({ body: c[1].body as string, h: new Headers(c[1].headers) }));
    expect(signed.h.get("webhook-id")).toBe("d-42");
    expect(signed.h.get("content-type")).toBe("application/json");
    const ts = Number(signed.h.get("webhook-timestamp"));
    expect(Math.abs(ts - Date.now() / 1000)).toBeLessThan(5);
    expect(signed.h.get("webhook-signature")).toBe(await signWebhook(secret, "d-42", ts, signed.body));
    expect(JSON.parse(signed.body)).toMatchObject({ kind: "incident.opened", incident: { id: "i1" } });
    expect(plain.h.get("webhook-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(plain.h.get("webhook-signature")).toBeNull();
  });

  it("does not replay the body when a webhook redirects to another site, but follows a redirect on the same site", async () => {
    const calls: { url: string; body: unknown }[] = [];
    let redirectTo = "https://8.8.8.8/next";
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body });
      return calls.length === 1
        ? new Response(null, { status: 307, headers: { location: redirectTo } })
        : new Response("", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(deliver({ type: "webhook", config: { url: "https://hooks.example.test/w" } }, ev, "down")).rejects.toThrow(/Cross-origin redirect refused/);
    expect(calls).toHaveLength(1); // the redirect target never received the body

    calls.length = 0;
    redirectTo = "https://hooks.example.test/next";
    await deliver({ type: "webhook", config: { url: "https://hooks.example.test/w" } }, ev, "down");
    expect(calls.map((c) => c.url)).toEqual(["https://hooks.example.test/w", "https://hooks.example.test/next"]);
    expect(calls[1].body).toBe(calls[0].body); // a redirect within the same site still carries the message
  });

  it("keeps the message id when a failed delivery is retried", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const due = [{
      delivery: { id: "row-7", kind: "incident.opened", attempts: 1, organizationId: "o" },
      incident: { id: "i1", title: "API is down", startedAt: new Date(), resolvedAt: null, acknowledgedAt: null, auto: true, severity: "major", reminderCount: 0, escalationLevel: 0 },
      monitor: { id: "m1", projectId: null, name: "API", target: "https://x" },
      channel: { id: "c1", organizationId: "o", type: "webhook", name: "hook", config: { url: "https://hooks.example.test/w", secret }, enabled: true },
    }];
    await retryDeliveries({ claimRetries: async () => due, finishDelivery: async () => {} } as never);
    await retryDeliveries({ claimRetries: async () => due, finishDelivery: async () => {} } as never);
    expect(fetchMock.mock.calls.map((c) => new Headers(c[1].headers).get("webhook-id"))).toEqual(["row-7", "row-7"]);
  });

  it("uses the channel's method, headers and template, and signs the rendered body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const config = { url: "https://hooks.example.test/w", secret, method: "PUT", headers: { Authorization: "Bearer k" }, template: "{{event}}: {{message}}", contentType: "text/plain" };
    await deliver({ type: "webhook", config }, { ...ev, deliveryId: "d-1" }, "API is down");
    const [, init] = fetchMock.mock.calls[0];
    const h = new Headers(init.headers);
    expect(init.method).toBe("PUT");
    expect(init.body).toBe("incident.opened: API is down");
    expect(h.get("authorization")).toBe("Bearer k");
    expect(h.get("content-type")).toBe("text/plain");
    expect(h.get("webhook-signature")).toBe(await signWebhook(secret, "d-1", Number(h.get("webhook-timestamp")), init.body));
  });

  it("skips alerts the channel did not choose, but still sends a test", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const config = { url: "https://hooks.example.test/w", events: ["incident.resolved"] };
    await expect(deliver({ type: "webhook", config }, ev, "down")).rejects.toThrow(/skipped: the channel does not take incident.opened alerts/);
    await deliver({ type: "webhook", config }, { ...ev, test: true }, "test");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("lark channel", () => {
  it("posts a text message, signed when a secret is set", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 0 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await deliver({ type: "lark", config: { url: "https://open.larksuite.com/open-apis/bot/v2/hook/abc", secret: "s3cret" } }, ev, "🔴 API is down");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.msg_type).toBe("text");
    expect(body.content.text).toBe("🔴 API is down");
    expect(typeof body.timestamp).toBe("string");
    expect(body.sign).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it("sends no signature without a secret", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ StatusCode: 0 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await deliver({ type: "lark", config: { url: "https://open.feishu.cn/open-apis/bot/v2/hook/abc" } }, ev, "hi");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.sign).toBeUndefined();
  });

  it("fails when the hook refuses the message with HTTP 200", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 19021, msg: "sign match fail" }), { status: 200 })));
    await expect(deliver({ type: "lark", config: { url: "https://open.larksuite.com/open-apis/bot/v2/hook/abc" } }, ev, "hi")).rejects.toThrow(/19021/);
  });
});

describe("retryDeliveries", () => {
  const item = (attempts: number, over: { kind?: string; incident?: Record<string, unknown>; enabled?: boolean } = {}) => ({
    delivery: { id: "d1", kind: over.kind ?? "incident.opened", attempts, organizationId: "o" },
    incident: { id: "i1", title: "API is down", startedAt: new Date(), resolvedAt: null, acknowledgedAt: null, auto: true, severity: "major", reminderCount: 2, escalationLevel: 1, ...over.incident },
    monitor: { id: "m1", projectId: null, name: "API", target: "https://x" },
    channel: { id: "c1", organizationId: "o", type: "webhook", name: "hook", config: { url: "https://hooks.example/x" }, enabled: true },
  });
  const run = async (attempts: number, status: number, over = {}) => {
    const done: Record<string, unknown>[] = [];
    const repo = { claimRetries: async () => [item(attempts, over)], finishDelivery: async (_id: string, r: Record<string, unknown>) => void done.push(r) };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status }));
    await retryDeliveries(repo as never);
    fetchSpy.mockRestore();
    return done[0];
  };
  it("marks a recovered delivery as sent", async () => expect(await run(1, 200)).toEqual({ status: "sent", error: null, message: null }));
  it("schedules another attempt, then gives up after the third", async () => {
    expect(await run(1, 500)).toMatchObject({ status: "failed", retryInSec: 300 });
    expect(await run(2, 500)).toMatchObject({ status: "failed", retryInSec: null });
  });
  it("explains a failure with the HTTP status", async () => {
    expect(await run(0, 500)).toMatchObject({ retryInSec: 60, message: expect.stringMatching(/^failed: .*HTTP 500.*trying again in 60 s/) });
    expect((await run(2, 503) as { message: string }).message).toMatch(/^failed: .*HTTP 503.*gave up after 3 attempts/);
  });
  it("does not send a retried down alert for an incident that has recovered, or a recovery for one that was reopened", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(await run(1, 200, { kind: "incident.opened", incident: { resolvedAt: new Date() } })).toMatchObject({ status: "skipped", message: expect.stringMatching(/^skipped: .*resolved/) });
    expect(await run(1, 200, { kind: "incident.resolved", incident: { resolvedAt: null } })).toMatchObject({ status: "skipped", message: expect.stringMatching(/^skipped: .*reopened/) });
    expect(fetchSpy).not.toHaveBeenCalled();
    // the matching states still go out
    expect(await run(1, 200, { kind: "incident.resolved", incident: { resolvedAt: new Date() } })).toMatchObject({ status: "sent" });
    fetchSpy.mockRestore();
  });
  it("does not repeat a reminder for an incident that was acknowledged meanwhile", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const r = await run(0, 200, { kind: "incident.reminder", incident: { acknowledgedAt: new Date() } });
    expect(r).toMatchObject({ status: "skipped", message: expect.stringMatching(/^skipped: .*acknowledged/) });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("retries an external incident delivery without a monitor", async () => {
    const done: Record<string, unknown>[] = [];
    const bodies: Record<string, unknown>[] = [];
    const repo = {
      claimRetries: async () => [{
        delivery: { id: "d-ext", kind: "incident.opened", attempts: 1, organizationId: "o" },
        incident: {
          id: "i-ext", organizationId: "o", projectId: "p", title: "High 5xx rate", startedAt: new Date(),
          resolvedAt: null, acknowledgedAt: null, auto: true, severity: "major", evaluationNote: "inbound:grafana",
          reminderCount: 0, escalationLevel: 0,
        },
        monitor: null,
        inbound: { integrationId: "integration", identity: "fp:abc", summary: "High 5xx rate", labels: { service: "payments" }, state: "firing" },
        channel: { id: "c1", organizationId: "o", type: "slack", name: "ops", config: { url: "https://hooks.example/ext" }, enabled: true },
      }],
      getInboundIntegration: vi.fn(async () => ({ enabled: true, revokedAt: null, channelIds: ["c1"] })),
      projectUnderMaintenance: vi.fn(async () => false),
      finishDelivery: async (_id: string, r: Record<string, unknown>) => void done.push(r),
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => (bodies.push(JSON.parse(String(init?.body))), new Response("", { status: 200 })));
    await retryDeliveries(repo as never);
    expect(done[0]).toEqual({ status: "sent", error: null, message: null });
    expect((bodies[0] as { text: string }).text).toContain("Grafana: High 5xx rate");

    repo.getInboundIntegration.mockResolvedValueOnce({ enabled: true, revokedAt: null, channelIds: ["c2"] });
    await retryDeliveries(repo as never);
    expect(done[1]).toMatchObject({ status: "skipped" });
    repo.projectUnderMaintenance.mockResolvedValueOnce(true);
    await retryDeliveries(repo as never);
    expect(done[2]).toMatchObject({ status: "skipped" });
    repo.getInboundIntegration.mockRejectedValueOnce(new Error("unavailable"));
    await retryDeliveries(repo as never);
    expect(done[3]).toMatchObject({ status: "failed", keepAttempts: true, retryInSec: expect.any(Number) });
    expect(bodies).toHaveLength(1);
    vi.restoreAllMocks();
  });
});

describe("retry of a reopened incident", () => {
  const base = new Date("2026-10-17T10:00:00Z");
  const at = (min: number) => new Date(base.getTime() + min * 60_000);
  const run = async (self: Date, others: { createdAt: Date; status?: string; channelId?: string }[]) => {
    const done: Record<string, unknown>[] = [];
    const bodies: unknown[] = [];
    const repo = {
      claimRetries: async () => [{
        delivery: { id: "d2", kind: "incident.opened", attempts: 1, organizationId: "o", channelId: "c1", createdAt: self },
        incident: { id: "i1", organizationId: "o", title: "API is down", startedAt: base, resolvedAt: null, acknowledgedAt: null, auto: true, severity: "major", evaluationNote: "reopened: failed again", reminderCount: 0, escalationLevel: 0 },
        monitor: { id: "m1", projectId: null, name: "API", target: "https://x" },
        channel: { id: "c1", organizationId: "o", type: "slack", name: "s", config: { url: "https://hooks.example/x" }, enabled: true },
      }],
      incidentDeliveries: async () => others.map((o, i) => ({ id: `d${i}`, kind: "incident.opened", channelId: "c1", status: "sent", ...o })),
      finishDelivery: async (_id: string, r: Record<string, unknown>) => void done.push(r),
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => (bodies.push(JSON.parse(String(init?.body))), new Response("", { status: 200 })));
    await retryDeliveries(repo as never);
    return { done: done[0], bodies };
  };
  afterEach(() => vi.restoreAllMocks());

  it("keeps saying \"again\" when the retried alert is the one sent for the reopen", async () => {
    const r = await run(at(20), [{ createdAt: at(0) }]);
    expect(r.done).toMatchObject({ status: "sent" });
    expect((r.bodies[0] as { text: string }).text).toContain("is down again");
  });

  it("drops a late retry of the original alert once a reopen alert has gone out", async () => {
    const r = await run(at(0), [{ createdAt: at(20) }]);
    expect(r.done).toMatchObject({ status: "skipped", message: expect.stringMatching(/reopened/) });
    expect(r.bodies).toEqual([]);
  });

  it("still sends the original when the later alert was skipped or failed, or went to another channel", async () => {
    for (const later of [{ status: "skipped" }, { status: "failed" }, { channelId: "c2" }]) {
      const r = await run(at(0), [{ createdAt: at(20), ...later }]);
      expect(r.done, JSON.stringify(later)).toMatchObject({ status: "sent" });
      vi.restoreAllMocks();
    }
  });
});

describe("push dedupe across channels", () => {
  const push = { type: "push", organizationId: "o", config: {} };
  const devices = [{ id: "dev1" }, { id: "dev2" }];
  const repo = { pushDevicesForOrganization: async () => devices } as never;

  it("lets a second push channel reach the phones when the first one failed", async () => {
    const mocked = vi.mocked(sendPush);
    mocked.mockReset();
    mocked.mockRejectedValueOnce(new Error("APNs down")).mockResolvedValue(undefined);
    const pushed = new Map<string, Promise<boolean>>();
    const a = deliver(push, ev, "t", "en", repo, pushed).catch((e) => e);
    const b = deliver(push, ev, "t", "en", repo, pushed);
    expect(await a).toBeInstanceOf(Error);
    await b;
    expect(mocked).toHaveBeenCalledTimes(2);
    expect(mocked.mock.calls[1][1]).toEqual(devices);
  });

  it("still pushes a phone once when the first channel succeeded", async () => {
    const mocked = vi.mocked(sendPush);
    mocked.mockReset();
    mocked.mockResolvedValue(undefined);
    const pushed = new Map<string, Promise<boolean>>();
    await deliver(push, ev, "t", "en", repo, pushed);
    await expect(deliver(push, ev, "t", "en", repo, pushed)).rejects.toThrow(/already notified/);
    expect(mocked).toHaveBeenCalledTimes(1);
  });
});

describe("phone and browser channels", () => {
  const phone = { id: "p1", platform: "ios" };
  const browser = { id: "b1", platform: "web" };
  const repo = { pushDevicesForOrganization: async () => [phone, browser] } as never;

  it("sends the phone channel to phones only and the browser channel to browsers only", async () => {
    const apns = vi.mocked(sendPush);
    const web = vi.mocked(sendWebPush);
    apns.mockReset().mockResolvedValue(undefined);
    web.mockReset().mockResolvedValue(undefined);
    await deliver({ type: "push", organizationId: "o", config: {} }, ev, "t", "en", repo);
    expect(apns.mock.calls[0][1]).toEqual([phone]);
    expect(web).not.toHaveBeenCalled();
    await deliver({ type: "browser", organizationId: "o", config: {} }, ev, "t", "en", repo);
    expect(web.mock.calls[0][1]).toEqual([browser]);
    expect(apns).toHaveBeenCalledTimes(1);
  });

  it("skips a channel whose kind of device has none registered", async () => {
    const onlyPhone = { pushDevicesForOrganization: async () => [phone] } as never;
    await expect(deliver({ type: "browser", organizationId: "o", config: {} }, ev, "t", "en", onlyPhone)).rejects.toThrow(/skipped: no browser/);
    const onlyBrowser = { pushDevicesForOrganization: async () => [browser] } as never;
    await expect(deliver({ type: "push", organizationId: "o", config: {} }, ev, "t", "en", onlyBrowser)).rejects.toThrow(/skipped: no phone/);
  });
});

describe("reminders and escalation", () => {
  const monitor = { id: "m1", organizationId: "o", projectId: "p", name: "API", target: "https://x", channelIds: [] as string[] };
  const incident = { id: "i1", organizationId: "o", title: "API is down", startedAt: new Date(), resolvedAt: null, acknowledgedAt: null, auto: true, severity: "major", reminderCount: 3, escalationLevel: 1 };
  const ch = (id: string, type: string, enabled = true) => ({ id, organizationId: "o", projectId: "p", type, name: id, enabled, config: type === "email" ? { to: "a@example.com" } : {} });

  function fake(over: Record<string, unknown>) {
    const finished: { id: string; status: string; message: string | null }[] = [];
    const logged: Record<string, unknown>[] = [];
    const queued: Record<string, unknown>[] = [];
    const repo = {
      underMaintenance: async () => false,
      queueDeliveries: async (rows: Record<string, unknown>[]) => rows.map((r) => { queued.push(r); return { ...r, id: `${r.channelId}`, attempts: 0 }; }),
      claimDelivery: async (id: string) => ({ id, attempts: 0, kind: "x" }),
      finishDelivery: async (id: string, r: { status: string; message: string | null }) => void finished.push({ id, ...r }),
      logDeliveries: async (rows: Record<string, unknown>[]) => void logged.push(...rows),
      pushDevicesForOrganization: async () => [],
      ownerLocale: async () => "en",
      localeByEmail: async () => null,
      ...over,
    };
    return { repo: repo as never, finished, logged, queued };
  }

  it("repeats on push only unless the project opted in to email, and says why a push had nobody to reach", async () => {
    const due = [{ incident, monitor, project: { reminderIntervalMin: 5, reminderEmail: false, escalation: [] }, number: 4 }];
    const f = fake({ claimReminders: async () => due, channelsToAlert: async () => [ch("push1", "push"), ch("mail1", "email"), ch("hook1", "slack")] });
    await sendReminders(f.repo);
    expect(f.queued.map((r) => [r.channelId, r.kind])).toEqual([["push1", "incident.reminder"]]);
    expect(f.finished).toEqual([expect.objectContaining({ id: "push1", status: "skipped", message: expect.stringMatching(/^skipped: no phone/) })]);
  });

  it("includes email channels when the project opted in", async () => {
    const due = [{ incident, monitor, project: { reminderIntervalMin: 5, reminderEmail: true, escalation: [] }, number: 1 }];
    const f = fake({ claimReminders: async () => due, channelsToAlert: async () => [ch("push1", "push"), ch("mail1", "email")] });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }));
    await sendReminders(f.repo).catch(() => {});
    expect(f.queued.map((r) => r.channelId)).toEqual(["push1", "mail1"]);
    vi.restoreAllMocks();
  });

  it("records a suppressed repeat during maintenance instead of sending it", async () => {
    const due = [{ incident, monitor, project: { reminderIntervalMin: 5, reminderEmail: false, escalation: [] }, number: 1 }];
    // the repo is asked about maintenance while claiming, so a suppressed repeat is never counted
    const asked: string[] = [];
    const f = fake({
      claimReminders: async (_limit: number, skip?: (m: typeof monitor) => Promise<boolean>) => ((await skip?.(monitor)) ? [] : due),
      underMaintenance: async (m: { id: string }) => (asked.push(m.id), true),
      channelsToAlert: async () => [ch("push1", "push")],
    });
    expect(await sendReminders(f.repo)).toBe(0);
    expect(asked).toEqual(["m1"]);
    expect(f.queued).toEqual([]);
  });

  it("pushes a phone once per event, however many push channels reach it", async () => {
    const due = [{ incident, monitor, step: { channelIds: ["p1", "p2"], escalateAfterMin: 15 }, level: 1 }];
    const f = fake({
      claimEscalations: async () => due,
      channelsByIds: async () => [ch("p1", "push"), ch("p2", "push")],
      pushDevicesForOrganization: async () => [{ id: "d1", token: "t1", userId: "u", platform: "ios", environment: "production", locale: null }, { id: "d2", token: "t2", userId: "u", platform: "ios", environment: "production", locale: null }],
    });
    vi.mocked(sendPush).mockClear();
    await sendEscalations(f.repo);
    expect(vi.mocked(sendPush).mock.calls.map((c) => c[1].map((d) => d.id))).toEqual([["d1", "d2"]]);
    expect(f.finished.map((x) => x.status).sort()).toEqual(["sent", "skipped"]);
    expect(f.finished.find((x) => x.status === "skipped")!.message).toMatch(/already notified/);
  });

  it("notifies the channels of the due escalation level and records a switched-off one as skipped", async () => {
    const due = [{ incident, monitor, step: { channelIds: ["c1", "c2"], escalateAfterMin: 15 }, level: 2 }];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }));
    const f = fake({ claimEscalations: async () => due, channelsByIds: async () => [{ ...ch("c1", "webhook"), config: { url: "https://hooks.example/x" } }, ch("c2", "webhook", false)] });
    await sendEscalations(f.repo);
    expect(f.queued.map((r) => [r.channelId, r.kind])).toEqual([["c1", "incident.escalated"]]);
    expect(f.finished).toEqual([expect.objectContaining({ id: "c1", status: "sent" })]);
    expect(JSON.parse(fetchSpy.mock.calls[0][1]!.body as string)).toMatchObject({ kind: "incident.escalated", count: 2 });
    expect(f.logged[0]).toMatchObject({ channelId: "c2", status: "skipped", statusMessage: "skipped: channel disabled" });
    fetchSpy.mockRestore();
  });
});

describe("project name in alerts", () => {
  const projects = (list: { id: string; name: string }[]) => ({ listProjects: vi.fn(async () => list) });
  const two = [{ id: "p1", name: "favicon.im" }, { id: "p2", name: "other" }];
  const mon = { id: "m1", projectId: "p1", name: "WWW homepage", target: "https://x" };
  const opened = { kind: "incident.opened" as const, incident: { id: "i1", title: "WWW homepage is down" }, monitor: mon };
  afterEach(() => { clearProjectNames(); vi.restoreAllMocks(); });

  /** Send `event` through dispatchAlert to one channel of `type` and return what the channel got. */
  async function sent(event: typeof opened & Record<string, unknown>, list: { id: string; name: string }[], type = "slack", extra: Record<string, unknown> = {}) {
    const cfg: Record<string, unknown> = { slack: { url: "https://hooks.example/s" }, lark: { url: "https://open.larksuite.com/h" }, telegram: { botToken: "t", chatId: "1" }, pagerduty: { routingKey: "k" }, webhook: { url: "https://hooks.example/w" } };
    const bodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => (bodies.push(JSON.parse(String(init?.body))), new Response(JSON.stringify({ code: 0 }), { status: 200 })));
    const channel = { id: "c1", organizationId: "o", projectId: null, type, name: "c", enabled: true, config: cfg[type] };
    const repo = {
      ...projects(list),
      channelsToAlert: async () => [channel],
      logDeliveries: async () => {},
      queueDeliveries: async (rows: Record<string, unknown>[]) => rows.map((r) => ({ ...r, id: "d1", attempts: 0 })),
      claimDelivery: async (id: string) => ({ id, attempts: 0, kind: event.kind }),
      finishDelivery: async () => {},
      subscribersFor: async () => [],
      ...extra,
    };
    await dispatchAlert(repo as never, "o", event as never);
    return { bodies, repo };
  }

  it("uses the workspace language for chat placeholders on first delivery and retry without an email channel", async () => {
    const channel = {
      id: "c1", organizationId: "o", type: "slack", name: "ops", enabled: true,
      config: { url: "https://hooks.example/s", templates: { opened: "{{state}}" } },
    };
    const { bodies, repo } = await sent(opened, two, "slack", {
      ownerLocale: async () => "zh-CN",
      channelsToAlert: async () => [channel],
      claimRetries: async () => [{
        delivery: { id: "d1", kind: "incident.opened", attempts: 1, organizationId: "o" },
        incident: { ...opened.incident, organizationId: "o", startedAt: new Date(), resolvedAt: null, auto: true, severity: "major" },
        monitor: mon, channel,
      }],
    });
    await retryDeliveries(repo as never);
    expect(bodies.map((b) => String(b.text).split("\n")[0])).toEqual(["宕机", "宕机"]);
  });

  it("names the project after the status emoji when the workspace has several projects", async () => {
    expect((await sent(opened, two)).bodies[0]).toEqual({ text: "🔴 [favicon.im] WWW homepage is down — WWW homepage is down" });
    expect((await sent({ ...opened, slow: true } as never, two)).bodies[0]).toEqual({ text: "🟡 [favicon.im] WWW homepage is responding slowly — WWW homepage is down" });
    expect((await sent({ ...opened, reopened: true } as never, two)).bodies[0]).toEqual({ text: "🔴 [favicon.im] WWW homepage is down again — WWW homepage is down" });
  });

  it("keeps today's text in a workspace with a single project", async () => {
    expect((await sent(opened, [two[0]])).bodies[0]).toEqual({ text: "🔴 WWW homepage is down — WWW homepage is down" });
  });

  it("covers reminder, escalation and recovery", async () => {
    expect((await sent({ ...opened, kind: "incident.reminder", count: 2 } as never, two)).bodies[0]).toEqual({ text: "⏰ [favicon.im] WWW homepage is still down and nobody has acknowledged it — reminder 2" });
    expect((await sent({ ...opened, kind: "incident.escalated" } as never, two)).bodies[0]).toEqual({ text: "🚨 [favicon.im] WWW homepage is still down and nobody has acknowledged it — escalated to you" });
    expect((await sent({ ...opened, kind: "incident.resolved" } as never, two)).bodies[0]).toEqual({ text: "🟢 [favicon.im] WWW homepage has recovered" });
  });

  it("says how long the outage lasted in the recovery message of every chat channel", async () => {
    const incident = { ...opened.incident, startedAt: new Date("2026-01-01T10:00:00Z"), resolvedAt: new Date("2026-01-01T11:15:00Z") };
    const resolved = { ...opened, kind: "incident.resolved", incident } as never;
    const text = "🟢 [favicon.im] WWW homepage has recovered — down for 1 h 15 min";
    expect((await sent(resolved, two)).bodies[0]).toEqual({ text });
    expect((await sent(resolved, two, "lark")).bodies[0]).toMatchObject({ content: { text } });
    expect((await sent(resolved, two, "telegram")).bodies[0]).toMatchObject({ text });
    // a slow response was never an outage
    expect((await sent({ ...(resolved as object), slow: true } as never, two)).bodies[0]).toEqual({ text: "🟢 [favicon.im] WWW homepage has recovered — slow for 1 h 15 min" });
  });

  it("uses the same text on lark, telegram and the pagerduty summary", async () => {
    expect((await sent(opened, two, "lark")).bodies[0]).toMatchObject({ msg_type: "text", content: { text: "🔴 [favicon.im] WWW homepage is down — WWW homepage is down" } });
    expect((await sent(opened, two, "telegram")).bodies[0]).toEqual({ chat_id: "1", text: "🔴 [favicon.im] WWW homepage is down — WWW homepage is down" });
    expect((await sent(opened, two, "pagerduty")).bodies[0]).toMatchObject({ payload: { summary: "🔴 [favicon.im] WWW homepage is down — WWW homepage is down" } });
  });

  it("always puts the project in the webhook payload, whatever the project count", async () => {
    expect((await sent(opened, two, "webhook")).bodies[0]).toMatchObject({ project: { id: "p1", name: "favicon.im" } });
    expect((await sent(opened, [two[0]], "webhook")).bodies[0]).toMatchObject({ project: { id: "p1", name: "favicon.im" } });
  });

  it("sends the alert without a project when the lookup fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { bodies } = await sent(opened, [], "slack", { listProjects: async () => { throw new Error("db down"); } });
    expect(bodies[0]).toEqual({ text: "🔴 WWW homepage is down — WWW homepage is down" });
    const w = await sent(opened, [], "webhook", { listProjects: async () => { throw new Error("db down"); } });
    expect(w.bodies[0]).not.toHaveProperty("project");
    expect(err).toHaveBeenCalled();
  });

  it("keeps sending when the delivery row cannot be written", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = async () => { throw new Error("db down"); };
    const text = expect.stringContaining("WWW homepage is down");
    expect((await sent(opened, two, "slack", { queueDeliveries: down })).bodies[0]).toMatchObject({ text });
    expect((await sent(opened, two, "slack", { logDeliveries: down })).bodies[0]).toMatchObject({ text });
    await expect(sent(opened, two, "slack", { channelsToAlert: down })).resolves.toBeTruthy();
    expect(err).toHaveBeenCalled();
  });

  it("leaves a queued delivery for the sweep when the claim fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { bodies } = await sent(opened, two, "slack", { claimDelivery: async () => { throw new Error("db down"); } });
    expect(bodies).toEqual([]);
    expect(err).toHaveBeenCalled();
  });

  it("applies routing policy and email allowance when no row can be queued", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const bodies: unknown[] = [];
    const logged: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => (bodies.push(JSON.parse(String(init?.body))), new Response("", { status: 200 })));
    const repoFor = (type: string) => ({
      listProjects: async () => two,
      channelsToAlert: async () => [{ id: "c1", organizationId: "o", projectId: null, type, name: "c", enabled: true, config: type === "email" ? { to: "a@example.com" } : { url: "https://hooks.example/s" } }],
      logDeliveries: async (rows: Record<string, unknown>[]) => { logged.push(...rows); },
      queueDeliveries: async () => [],
      claimDelivery: async () => null,
      finishDelivery: async () => {},
      subscribersFor: async () => [],
    });
    await dispatchAlert(repoFor("slack") as never, "o", opened as never, [], { ...unmetered, allowAlertChannel: async () => false });
    expect(bodies).toEqual([]);
    expect(logged).toEqual([expect.objectContaining({ status: "skipped", error: "skipped: not selected by alert routing policy" })]);
    await dispatchAlert(repoFor("email") as never, "o", opened as never, [], { ...unmetered, spendEmails: async () => 0 });
    expect(bodies).toEqual([]);
    expect(logged.at(-1)).toMatchObject({ status: "skipped" });
    expect(err).toHaveBeenCalled();
  });

  it("reads the workspace's projects once for a burst of alerts", async () => {
    const repo = projects(two);
    await withProject(repo as never, "o", opened);
    await withProject(repo as never, "o", opened);
    expect(repo.listProjects).toHaveBeenCalledTimes(1);
  });

  it("does not look anything up for a monitor without a project", async () => {
    const repo = projects(two);
    const e = { ...opened, monitor: { ...mon, projectId: null } };
    expect(await withProject(repo as never, "o", e)).toEqual(e);
  });

  it("names the workspace, and still sends the alert when that lookup fails", async () => {
    const withOrg = (organization: () => Promise<{ name: string } | null>) => ({ ...projects(two), organization: vi.fn(organization) });
    const repo = withOrg(async () => ({ name: "Acme" }));
    expect(await withProject(repo as never, "o", opened)).toMatchObject({ workspace: { name: "Acme" }, project: { name: "favicon.im" }, multiProject: true });
    await withProject(repo as never, "o", opened);
    expect(repo.organization).toHaveBeenCalledTimes(1);
    clearProjectNames();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = await withProject(withOrg(async () => { throw new Error("db"); }) as never, "o", opened);
    expect(failing).toMatchObject({ project: { name: "favicon.im" } });
    expect(failing).not.toHaveProperty("workspace");
    clearProjectNames();
    const noProjects = await withProject({ listProjects: async () => { throw new Error("db"); }, organization: async () => ({ name: "Acme" }) } as never, "o", opened);
    expect(noProjects).toMatchObject({ workspace: { name: "Acme" } });
    expect(noProjects).not.toHaveProperty("project");
  });

  it("names the project in a retried alert", async () => {
    const bodies: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => (bodies.push(JSON.parse(String(init?.body))), new Response("", { status: 200 })));
    const repo = {
      ...projects(two),
      claimRetries: async () => [{
        delivery: { id: "d1", kind: "incident.opened", attempts: 1, organizationId: "o", channelId: "c1", createdAt: new Date() },
        incident: { id: "i1", organizationId: "o", title: "WWW homepage is down", startedAt: new Date(), resolvedAt: null, acknowledgedAt: null, auto: true, severity: "major", reminderCount: 0, escalationLevel: 0 },
        monitor: mon,
        channel: { id: "c1", organizationId: "o", type: "slack", name: "s", config: { url: "https://hooks.example/x" }, enabled: true },
      }],
      finishDelivery: async () => {},
    };
    await retryDeliveries(repo as never);
    expect(bodies[0]).toEqual({ text: "🔴 [favicon.im] WWW homepage is down — WWW homepage is down" });
  });

  it("names the project in a reminder and an escalation", async () => {
    const bodies: { text?: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => (bodies.push(JSON.parse(String(init?.body))), new Response("", { status: 200 })));
    const incident = { id: "i1", organizationId: "o", title: "WWW homepage is down", startedAt: new Date(), resolvedAt: null, acknowledgedAt: null, auto: true, severity: "major", reminderCount: 1, escalationLevel: 1 };
    const hook = { id: "c1", organizationId: "o", type: "slack", name: "s", enabled: true, config: { url: "https://hooks.example/x" } };
    const repo = {
      ...projects(two),
      underMaintenance: async () => false,
      claimReminders: async () => [{ incident, monitor: { ...mon, organizationId: "o", channelIds: [] }, project: { reminderEmail: false }, number: 1 }],
      claimEscalations: async () => [{ incident, monitor: { ...mon, organizationId: "o", channelIds: [] }, step: { channelIds: ["c1"] }, level: 1 }],
      channelsToAlert: async () => [{ ...hook, type: "push" }],
      channelsByIds: async () => [hook],
      queueDeliveries: async (rows: Record<string, unknown>[]) => rows.map((r) => ({ ...r, id: "d1", attempts: 0 })),
      claimDelivery: async (id: string) => ({ id, attempts: 0, kind: "x" }),
      finishDelivery: async () => {},
      logDeliveries: async () => {},
      pushDevicesForOrganization: async () => [{ id: "dev" }],
    };
    vi.mocked(sendPush).mockClear();
    await sendReminders(repo as never);
    expect(vi.mocked(sendPush).mock.calls[0][2]).toMatchObject({ kind: "incident.reminder", project: { id: "p1", name: "favicon.im" }, multiProject: true });
    await sendEscalations(repo as never);
    expect(bodies[0].text).toBe("🚨 [favicon.im] WWW homepage is still down and nobody has acknowledged it — escalated to you");
  });

  it("prefixes the email subject and lists the project, in the reader's language", async () => {
    const mail = vi.mocked(sendEmail);
    const send = async (event: Record<string, unknown>, lang: "en" | "zh-CN") => {
      mail.mockClear();
      await deliver({ type: "email", name: "mail", config: { to: "a@example.com" } }, { ...opened, incident: { id: "i1", title: "x", startedAt: new Date() }, ...event } as never, "t", lang);
      return mail.mock.calls[0][0] as unknown as { subject: string; html?: string; text?: string };
    };
    const multi = { project: { id: "p1", name: "favicon.im" }, multiProject: true };
    expect((await send(multi, "en")).subject).toBe("[favicon.im] 🔴 WWW homepage is down · OpenUptime");
    expect((await send({ ...multi, kind: "incident.resolved" }, "en")).subject).toBe("[favicon.im] 🟢 WWW homepage has recovered · OpenUptime");
    const zh = await send(multi, "zh-CN");
    expect(zh.subject).toMatch(/^\[favicon\.im\] 🔴 /);
    expect(JSON.stringify(zh)).toContain("项目");
    expect(JSON.stringify(await send(multi, "en"))).toContain("favicon.im");
    // one project: unchanged
    const single = await send({ project: multi.project }, "en");
    expect(single.subject).toBe("🔴 WWW homepage is down · OpenUptime");
    expect(JSON.stringify(single)).not.toContain("favicon.im");
  });

  it("lists the workspace in the email, in the reader's language", async () => {
    const mail = vi.mocked(sendEmail);
    const send = async (lang: "en" | "zh-CN") => {
      mail.mockClear();
      await deliver({ type: "email", name: "mail", config: { to: "a@example.com" } }, { ...opened, incident: { id: "i1", title: "x", startedAt: new Date() }, workspace: { name: "Acme" } } as never, "t", lang);
      return mail.mock.calls[0][0] as unknown as { subject: string; text: string; html: string };
    };
    const en = await send("en");
    expect(en.text).toContain("Workspace: Acme");
    expect(en.html).toContain("Acme");
    expect(en.subject).not.toContain("Acme");
    expect((await send("zh-CN")).text).toContain("工作区: Acme");
  });
});

it("domain retry alerts retain unknown-versus-expired semantics", async () => {
  for (const state of ["unknown", "expired", "expiring"]) {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u, init) => { bodies.push(JSON.parse(String(init.body))); return new Response("", { status: 200 }); }));
    const repo = {
      claimRetries: async () => [{ delivery: { id: "domain-retry", kind: "incident.opened", attempts: 1 }, incident: { id: "i", title: "Registration", startedAt: new Date(), resolvedAt: null }, monitor: { id: "m", name: "Domain", target: "example.com", type: "domain", domainExpiry: { state, error: "Registry detail" } }, channel: { id: "c", type: "slack", enabled: true, config: { url: "https://hooks.example/domain" } } }],
      finishDelivery: async () => {},
    };
    await retryDeliveries(repo as never);
    expect(JSON.stringify(bodies)).toContain(state === "unknown" ? "expiry unknown" : state === "expired" ? "registration date passed" : "renewal needed");
    expect(JSON.stringify(bodies)).not.toContain("is down");
  }
});

describe("custom Slack and Lark messages", () => {
  afterEach(() => { configureEmail({ WEB_ORIGIN: "" } as never); vi.unstubAllGlobals(); });

  it("delivers custom opening and recovery wording through the shared renderer", async () => {
    configureEmail({ WEB_ORIGIN: "https://app.example.test" } as never);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const startedAt = new Date("2026-01-01T10:00:00.000Z");
    const resolvedAt = new Date("2026-01-01T10:15:00.000Z");
    const base = { incident: { id: "i1", title: "Down", startedAt }, monitor: { name: "API <@U123>", target: "https://x" }, project: { id: "p1", name: "Acme" } };
    const templates = { opened: "{{project}} {{monitor}} is {{state}} at {{time}} {{duration}}", resolved: "{{project}} {{monitor}} back in {{duration}} {{incident.url}}" };
    const slack = { type: "slack", config: { url: "https://hooks.example/s", templates } };
    const lark = { type: "lark", config: { url: "https://open.larksuite.com/h", templates } };
    await deliver(slack, { ...base, kind: "incident.opened" } as never, "ignored");
    await deliver(lark, { ...base, kind: "incident.opened" } as never, "ignored");
    await deliver(slack, { ...base, kind: "incident.resolved", incident: { ...base.incident, resolvedAt } } as never, "ignored");
    await deliver(lark, { ...base, kind: "incident.resolved", incident: { ...base.incident, resolvedAt } } as never, "ignored");
    const sent = fetchMock.mock.calls.map((c) => JSON.parse(String(((c as unknown[])[1] as RequestInit).body)));
    const link = "https://app.example.test/app/incidents/i1";
    expect(sent[0].text).toContain("Acme API &lt;@U123&gt; is Down at 2026-01-01 10:00 UTC");
    expect(sent[0].text).not.toContain("<@U123>");
    expect(sent[0].text.endsWith(`\n${link}`)).toBe(true);
    expect(sent[1].content.text).toContain("Acme API \u2039@U123\u203A is Down at 2026-01-01 10:00 UTC");
    expect(sent[1].content.text).not.toContain("<@U123>");
    expect(sent[1].content.text.endsWith(`\n${link}`)).toBe(true);
    expect(sent[2].text).toContain("Acme API &lt;@U123&gt; back in 15 min");
    expect(sent[2].text.split(link)).toHaveLength(2);
    expect(sent[3].content.text).toContain("Acme API \u2039@U123\u203A back in 15 min");
    expect(sent[3].content.text.split(link)).toHaveLength(2);
  });

  it("uses the built-in renderer for reminders, escalations, tests and other events", async () => {
    configureEmail({ WEB_ORIGIN: "https://app.example.test" } as never);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const templates = { opened: "CUSTOM {{monitor}}", resolved: "CUSTOM {{monitor}}" };
    const channel = { type: "slack", config: { url: "https://hooks.example/s", templates } };
    const base = { incident: { id: "i1", title: "Down", startedAt: new Date() }, monitor: { name: "API", target: "https://x" } };
    await deliver(channel, { ...base, kind: "incident.reminder", count: 1 } as never, "reminder builtin");
    await deliver(channel, { ...base, kind: "incident.escalated" } as never, "escalation builtin");
    await deliver(channel, { ...base, kind: "incident.resolved", test: true } as never, "test built-in");
    const texts = fetchMock.mock.calls.map((c) => JSON.parse(String(((c as unknown[])[1] as RequestInit).body)).text);
    expect(texts[0]).toBe("reminder builtin\nhttps://app.example.test/app/incidents/i1");
    expect(texts[1]).toBe("escalation builtin\nhttps://app.example.test/app/incidents/i1");
    expect(texts[2]).toBe("test built-in");
  });

  it("previews the exact messages delivery would send without sending", async () => {
    configureEmail({ WEB_ORIGIN: "https://app.example.test" } as never);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const templates = { opened: "{{project}} {{monitor}} {{state}} {{time}} {{duration}}", resolved: "{{project}} {{monitor}} {{state}} {{duration}} {{incident.url}}" };
    const preview = previewChatMessages("lark", templates, "en", "https://app.example.test");
    expect(fetchMock).not.toHaveBeenCalled();
    const id = "00000000-0000-0000-0000-000000000000";
    const startedAt = new Date("2026-01-01T10:00:00.000Z");
    const resolvedAt = new Date("2026-01-01T10:15:00.000Z");
    const base = { incident: { id, title: "API is down", startedAt }, monitor: { id: "monitor-1", projectId: "project-1", name: "API", target: "https://api.example.com" }, project: { id: "project-1", name: "Acme" }, workspace: { name: "Acme" }, multiProject: true };
    const channel = { type: "lark", config: { url: "https://open.larksuite.com/h", templates } };
    await deliver(channel, { ...base, kind: "incident.opened" } as never, "ignored");
    await deliver(channel, { ...base, kind: "incident.resolved", incident: { ...base.incident, resolvedAt } } as never, "ignored");
    const sent = fetchMock.mock.calls.map((c) => JSON.parse(String(((c as unknown[])[1] as RequestInit).body)).content.text);
    expect(sent).toEqual([preview.opened, preview.resolved]);
    const defaultPreview = previewChatMessages("slack", {}, "en", "https://app.example.test");
    await deliver({ type: "slack", config: { url: "https://hooks.example/s" } }, { ...base, kind: "incident.opened" } as never, "🔴 [Acme] API is down — API is down");
    const defaultSent = JSON.parse(String(((fetchMock.mock.calls[2] as unknown[])[1] as RequestInit).body)).text;
    expect(defaultSent).toBe(defaultPreview.opened);
  });

  it("keeps the link whole when long names are cut on Slack and Lark", async () => {
    configureEmail({ WEB_ORIGIN: "https://app.example.test" } as never);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const link = "https://app.example.test/app/incidents/i1";
    const templates = { opened: "{{monitor}}", resolved: "{{monitor}}" };
    const base = { kind: "incident.opened", incident: { id: "i1", title: "Down", startedAt: new Date() }, monitor: { name: "错".repeat(4000), target: "https://x" } };
    await deliver({ type: "slack", config: { url: "https://hooks.example/s", templates } }, base as never, "ignored");
    await deliver({ type: "lark", config: { url: "https://open.larksuite.com/h", templates } }, base as never, "ignored");
    const slackText = JSON.parse(String(((fetchMock.mock.calls[0] as unknown[])[1] as RequestInit).body)).text as string;
    const larkText = JSON.parse(String(((fetchMock.mock.calls[1] as unknown[])[1] as RequestInit).body)).content.text as string;
    expect(slackText.length).toBeLessThanOrEqual(4000);
    expect(new TextEncoder().encode(larkText).length).toBeLessThanOrEqual(8000);
    expect(slackText.endsWith(`\n${link}`)).toBe(true);
    expect(larkText.endsWith(`\n${link}`)).toBe(true);
  });
});
