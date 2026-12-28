import { openDatabase } from "@openuptime/db-pg";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));
import { createApp } from "./app";

// Runs only when TEST_DATABASE_URL points at a database (shared with the other end-to-end tests).
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123", BETTER_AUTH_URL: ORIGIN, WEB_ORIGIN: ORIGIN, CRON_SECRET: "cron" };

describe.skipIf(!url)("alert channels: auto-enable and in-use deletion", () => {
  const app = createApp(openDatabase);
  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ORIGIN}${path}`, init), env as never);

  it("adds auto-enable channels to new monitors and keeps used channels from being deleted", async () => {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
    const su = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `chan-${Date.now()}@example.com`, password: "correct horse battery", name: "Ada" }),
    });
    expect(su.status).toBe(200);
    const cookie = su.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const call = async (method: string, path: string, body?: unknown, project?: string) => {
      const r = await raw(`/api${path}`, { method, headers: { cookie, "content-type": "application/json", ...(project ? { "x-project-id": project } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    const discord = await call("POST", "/channels", { type: "discord", name: "Discord", config: { url: "https://discord.com/api/webhooks/123/test-token", ignored: "drop" } });
    expect(discord.status).toBe(201);
    expect(discord.body.config).toEqual({ url: "https://discord.com/api/webhooks/123/test-token" });
    expect((await call("GET", "/channels")).body).toContainEqual(expect.objectContaining({ id: discord.body.id, type: "discord" }));
    expect((await call("PATCH", `/channels/${discord.body.id}`, { config: { url: "https://discord.com/api/webhooks/123/replacement" } })).status).toBe(200);
    expect((await call("POST", "/channels", { type: "discord", name: "Missing", config: {} })).status).toBe(400);
    expect((await call("POST", "/channels", { type: "discord", name: "Private", config: { url: "http://127.0.0.1/hook" } })).status).toBe(400);
    expect((await call("DELETE", `/channels/${discord.body.id}`)).status).toBe(204);
    const teams = await call("POST", "/channels", { type: "teams", name: "Teams", config: { url: "https://example.com/api/webhooks/123/test-token", ignored: "drop" } });
    expect(teams.status).toBe(201);
    expect(teams.body.config).toEqual({ url: "https://example.com/api/webhooks/123/test-token" });
    expect((await call("GET", "/channels")).body).toContainEqual(expect.objectContaining({ id: teams.body.id, type: "teams" }));
    expect((await call("PATCH", `/channels/${teams.body.id}`, { config: { url: "https://example.com/api/webhooks/123/replacement" } })).status).toBe(200);
    expect((await call("POST", "/channels", { type: "teams", name: "Missing", config: {} })).status).toBe(400);
    expect((await call("POST", "/channels", { type: "teams", name: "Private", config: { url: "http://127.0.0.1/hook" } })).status).toBe(400);
    expect((await call("DELETE", `/channels/${teams.body.id}`)).status).toBe(204);
    // a webhook gets a signing secret on creation; leaving it out of an edit keeps it, rotation replaces it
    const hook = await call("POST", "/channels", { type: "webhook", name: "Hook", config: { url: "https://example.com/hook" } });
    expect(hook.status).toBe(201);
    expect(hook.body.config.secret).toMatch(/^whsec_/);
    const moved = await call("PATCH", `/channels/${hook.body.id}`, { config: { url: "https://example.com/hook2" } });
    expect(moved.body.config).toEqual({ url: "https://example.com/hook2", secret: hook.body.config.secret });
    const rotated = await call("POST", `/channels/${hook.body.id}/rotate-secret`);
    expect(rotated.status).toBe(200);
    expect(rotated.body.config.secret).toMatch(/^whsec_/);
    expect(rotated.body.config.secret).not.toBe(hook.body.config.secret);
    expect((await call("POST", "/channels", { type: "webhook", name: "Bad secret", config: { url: "https://example.com/hook", secret: "hunter2" } })).status).toBe(400);
    const ownSecret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    expect((await call("POST", "/channels", { type: "webhook", name: "Own secret", config: { url: "https://example.com/hook", secret: ownSecret } })).body.config.secret).toBe(ownSecret);
    const custom = await call("POST", "/channels", { type: "webhook", name: "Custom", config: { url: "https://example.com/hook", method: "PUT", headers: { Authorization: "Bearer k" }, events: ["incident.opened"], template: '{"text":"{{message}}"}' } });
    expect(custom.status).toBe(201);
    expect(custom.body.config).toMatchObject({ method: "PUT", headers: { Authorization: "Bearer k" }, events: ["incident.opened"], template: '{"text":"{{message}}"}' });
    // a placeholder sent back for a header keeps its value
    const kept = await call("PATCH", `/channels/${custom.body.id}`, { config: { ...custom.body.config, headers: { Authorization: "••••••••", "X-Env": "prod" } } });
    expect(kept.body.config.headers).toEqual({ Authorization: "Bearer k", "X-Env": "prod" });
    for (const config of [{ headers: { "Content-Type": "text/plain" } }, { template: '{"text":{{message}}}' }, { template: "{{secret}}", contentType: "text/plain" }, { events: [] }, { method: "DELETE" }])
      expect((await call("POST", "/channels", { type: "webhook", name: "Invalid", config: { url: "https://example.com/hook", ...config } })).status).toBe(400);
    expect((await call("DELETE", `/channels/${custom.body.id}`)).status).toBe(204);
    const slack = await call("POST", "/channels", { type: "slack", name: "Slack", config: { url: "https://hooks.slack.com/services/x" } });
    expect((await call("POST", `/channels/${slack.body.id}/rotate-secret`)).status).toBe(400);
    expect((await call("DELETE", `/channels/${slack.body.id}`)).status).toBe(204);
    // Slack and Lark / Feishu accept custom opening and recovery messages, validated on save and previewed without sending
    const customSlack = await call("POST", "/channels", { type: "slack", name: "Custom Slack", config: { url: "https://hooks.slack.com/services/x", templates: { opened: "{{project}} {{monitor}} is {{state}}", resolved: "{{monitor}} back in {{duration}}" } } });
    expect(customSlack.status).toBe(201);
    expect(customSlack.body.config.templates).toEqual({ opened: "{{project}} {{monitor}} is {{state}}", resolved: "{{monitor}} back in {{duration}}" });
    const customLark = await call("POST", "/channels", { type: "lark", name: "Custom Lark", config: { url: "https://open.larksuite.com/open-apis/bot/v2/hook/x", templates: { opened: "{{incident.url}} {{monitor}}" } } });
    expect(customLark.status).toBe(201);
    expect((await call("POST", "/channels", { type: "slack", name: "Bad template", config: { url: "https://hooks.slack.com/services/x", templates: { opened: "{{secret}}" } } })).status).toBe(400);
    expect((await call("PATCH", `/channels/${customSlack.body.id}`, { config: { ...customSlack.body.config, templates: { resolved: "{{nope}}" } } })).status).toBe(400);
    const previewDraft = await call("POST", "/channels/preview", { type: "slack", templates: { opened: "{{project}}: {{monitor}} {{state}}", resolved: "{{monitor}} {{state}} {{duration}} {{incident.url}}" } });
    expect(previewDraft.status).toBe(200);
    expect(previewDraft.body.opened).toContain("Acme: API Down");
    expect(previewDraft.body.resolved).toContain("API Recovered 15 min http");
    expect(previewDraft.body.resolved).toContain("/app/incidents/00000000-0000-0000-0000-000000000000");
    expect((await call("POST", "/channels/preview", { type: "lark", templates: { opened: "{{unknown}}" } })).status).toBe(400);
    // previewing a saved channel uses its stored templates and changes nothing
    const beforePreview = (await call("GET", "/channels")).body;
    const previewSaved = await call("POST", `/channels/${customSlack.body.id}/preview`, {});
    expect(previewSaved.status).toBe(200);
    expect(previewSaved.body.opened).toContain("Acme API is Down");
    expect(previewSaved.body.resolved).toContain("API back in 15 min");
    expect((await call("GET", "/channels")).body).toEqual(beforePreview);
    expect((await call("POST", `/channels/${customLark.body.id}/preview`, { templates: { opened: "{{nope}}" } })).status).toBe(400);
    expect((await call("PATCH", "/me/locale", { locale: "zh-CN" })).status).toBe(200);
    const localized = await call("POST", "/channels/preview", { type: "lark", templates: { resolved: "{{state}} {{duration}}" } });
    expect(localized.body.resolved).toContain("已恢复 15分钟");
    expect((await call("POST", `/channels/${customSlack.body.id}/preview`, {})).body.opened).toContain("Acme API is 宕机");
    expect((await call("PATCH", "/me/locale", { locale: "en" })).status).toBe(200);
    // clearing the templates restores the built-in default
    const reset = await call("PATCH", `/channels/${customSlack.body.id}`, { config: { url: "https://hooks.slack.com/services/x", templates: {} } });
    expect(reset.status).toBe(200);
    expect(reset.body.config).toEqual({ url: "https://hooks.slack.com/services/x" });
    expect((await call("DELETE", `/channels/${customSlack.body.id}`)).status).toBe(204);
    expect((await call("DELETE", `/channels/${customLark.body.id}`)).status).toBe(204);
    expect((await call("DELETE", `/channels/${hook.body.id}`)).status).toBe(204);
    const ntfy = await call("POST", "/channels", { type: "ntfy", name: "ntfy", config: { url: "https://ntfy.sh", topic: "ops", token: "test-token" } });
    expect(ntfy.status).toBe(201);
    expect((await call("POST", `/channels/${ntfy.body.id}/preview`, {})).status).toBe(400);
    expect(ntfy.body.config).toEqual({ url: "https://ntfy.sh", topic: "ops", token: "test-token", priority: "3" });
    expect((await call("GET", "/channels")).body).toContainEqual(expect.objectContaining({ id: ntfy.body.id, type: "ntfy" }));
    expect((await call("PATCH", `/channels/${ntfy.body.id}`, { config: { url: "https://ntfy.sh", topic: "ops", priority: "5" } })).status).toBe(200);
    for (const config of [{ url: "https://ntfy.sh", topic: "bad/topic" }, { url: "https://ntfy.sh", topic: "ops", priority: "6" }, { url: "http://127.0.0.1", topic: "ops" }, { url: "https://ntfy.sh/topic", topic: "ops" }]) {
      expect((await call("POST", "/channels", { type: "ntfy", name: "Invalid", config })).status).toBe(400);
    }
    // a token needs https and printable ASCII; an emptied token field removes it
    expect((await call("POST", "/channels", { type: "ntfy", name: "Plain", config: { url: "http://ntfy.example.com", topic: "ops", token: "t" } })).status).toBe(400);
    expect((await call("POST", "/channels", { type: "ntfy", name: "Accent", config: { url: "https://ntfy.sh", topic: "ops", token: "tökén" } })).status).toBe(400);
    const tokened = await call("POST", "/channels", { type: "ntfy", name: "Tokened", config: { url: "https://ntfy.sh", topic: "ops", token: "  secret  " } });
    expect(tokened.body.config.token).toBe("secret");
    const cleared = await call("PATCH", `/channels/${tokened.body.id}`, { config: { url: "https://ntfy.sh", topic: "ops", priority: "3", token: "" } });
    expect(cleared.status).toBe(200);
    expect(cleared.body.config).toEqual({ url: "https://ntfy.sh", topic: "ops", priority: "3" });
    expect((await call("DELETE", `/channels/${tokened.body.id}`)).status).toBe(204);
    expect((await call("DELETE", `/channels/${ntfy.body.id}`)).status).toBe(204);
    const bark = await call("POST", "/channels", { type: "bark", name: "Bark", config: { deviceKey: "abcDEF123456" } });
    expect(bark.status).toBe(201);
    expect(bark.body.config).toEqual({ deviceKey: "abcDEF123456" });
    for (const config of [{}, { deviceKey: "short" }, { deviceKey: "abcDEF123456", url: "https://bark.example.com/push" }, { deviceKey: "abcDEF123456", url: "http://127.0.0.1" }, { deviceKey: "abcDEF123456", url: "http://bark.example.com" }]) {
      expect((await call("POST", "/channels", { type: "bark", name: "Invalid", config })).status).toBe(400);
    }
    expect((await call("DELETE", `/channels/${bark.body.id}`)).status).toBe(204);
    const apprise = await call("POST", "/channels", { type: "apprise", name: "Apprise", config: { url: "https://apprise.example.com/notify/ops", tag: "oncall", token: "  t  " } });
    expect(apprise.status).toBe(201);
    expect(apprise.body.config).toEqual({ url: "https://apprise.example.com/notify/ops", tag: "oncall", token: "t" });
    // only a saved configuration key is accepted: the stateless endpoint would let the channel name arbitrary targets
    for (const config of [{ url: "https://apprise.example.com/notify" }, { url: "https://apprise.example.com/notify/ops?urls=mailto://x" }, { url: "http://apprise.example.com/notify/ops", token: "t" }, { url: "http://127.0.0.1/notify/ops" }]) {
      expect((await call("POST", "/channels", { type: "apprise", name: "Invalid", config })).status).toBe(400);
    }
    expect((await call("DELETE", `/channels/${apprise.body.id}`)).status).toBe(204);
    const monitor = { name: "Site", type: "http", target: "https://example.com" };

    const plain = (await call("POST", "/channels", { type: "email", name: "Plain", config: { to: "a@example.com" } })).body;
    const auto = (await call("POST", "/channels", { type: "email", name: "Auto", config: { to: "b@example.com" }, autoEnable: true })).body;
    expect(plain.autoEnable).toBe(false);
    expect(auto.autoEnable).toBe(true);

    // a new monitor starts out with the auto channel, also next to channels it was given explicitly
    const m1 = (await call("POST", "/monitors", monitor)).body;
    expect(m1.channelIds).toEqual([auto.id]);
    const m2 = (await call("POST", "/monitors", { ...monitor, name: "Two", channelIds: [plain.id] })).body;
    expect(new Set(m2.channelIds)).toEqual(new Set([plain.id, auto.id]));

    // channels are workspace-wide: another project sees the channel and its monitors start out with it as well
    const other = (await call("POST", "/projects", { name: "Second" })).body;
    expect(other.id).toBeTruthy();
    expect(((await call("GET", "/channels", undefined, other.id)).body as { id: string }[]).map((c) => c.id)).toContain(auto.id);
    const elsewhere = (await call("POST", "/monitors", { ...monitor, name: "Elsewhere" }, other.id)).body;
    expect(elsewhere.channelIds).toEqual([auto.id]);
    // a project-only channel stays in its project
    const own = (await call("POST", "/channels", { type: "email", name: "Own", config: { to: "c@example.com" }, scope: "project" })).body;
    expect(own.projectId).toBeTruthy();
    expect(((await call("GET", "/channels", undefined, other.id)).body as { id: string }[]).map((c) => c.id)).not.toContain(own.id);
    await call("DELETE", `/channels/${own.id}`);

    // imported monitors get it too
    const imp = await call("POST", "/monitors/import", [{ name: "Imported", type: "http", target: "https://example.org" }]);
    expect(imp.status).toBe(201);
    const listed = (await call("GET", "/monitors")).body as { name: string; channelIds: string[] }[];
    expect(listed.find((m) => m.name === "Imported")?.channelIds).toEqual([auto.id]);

    // a disabled auto channel is not added; turning auto-enable off stops it
    await call("PATCH", `/channels/${auto.id}`, { enabled: false });
    expect((await call("POST", "/monitors", { ...monitor, name: "Three" })).body.channelIds).toEqual([]);
    await call("PATCH", `/channels/${auto.id}`, { enabled: true, autoEnable: false });
    expect((await call("POST", "/monitors", { ...monitor, name: "Four" })).body.channelIds).toEqual([]);

    // used channels cannot be removed
    const blocked = await call("DELETE", `/channels/${auto.id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("channel_in_use");
    // it counts the monitors of every project, including the other one
    expect(blocked.body.monitors.length).toBe(listed.filter((m) => m.channelIds.includes(auto.id)).length + 1);

    // once every monitor lets go of it, it goes
    for (const m of listed.filter((x) => x.channelIds.includes(auto.id))) {
      const id = ((await call("GET", "/monitors")).body as { id: string; name: string }[]).find((x) => x.name === m.name)!.id;
      await call("PATCH", `/monitors/${id}`, { channelIds: [] });
    }
    expect((await call("DELETE", `/channels/${auto.id}`)).status).toBe(409);
    await call("PATCH", `/monitors/${elsewhere.id}`, { channelIds: [] }, other.id);
    expect((await call("DELETE", `/channels/${auto.id}`)).status).toBe(204);
  });

  it("keeps channel creation and test sends behind the manager role", async () => {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
    const db = openDatabase(url!, { max: 1 });
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const signup = async (label: string) => {
        const email = `${label}-${crypto.randomUUID()}@example.com`;
        const r = await raw("/api/auth/sign-up/email", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password: "correct horse battery", name: label }),
        });
        expect(r.status).toBe(200);
        const body = (await r.json()) as { user: { id: string } };
        return { id: body.user.id, email, cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
      };
      const call = async (cookie: string, method: string, path: string, body?: unknown) => {
        const r = await raw(`/api${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: r.status, body: (await r.json().catch(() => null)) as any, cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
      };
      const owner = await signup("channel-owner");
      const member = await signup("channel-member");
      const me = (await call(owner.cookie, "GET", "/me")).body;
      const orgId = me.organization.id;
      await db.query("insert into member (id, organization_id, user_id, role, created_at) values ($1, $2, $3, 'member', now())", [crypto.randomUUID(), orgId, member.id]);
      const active = await call(member.cookie, "POST", "/auth/organization/set-active", { organizationId: orgId });
      const memberCookie = active.cookie || member.cookie;

      const channel = { type: "email", name: "Members cannot add this", config: { to: "ops@example.com" } };
      expect((await call(memberCookie, "POST", "/channels", channel)).status).toBe(403);
      const created = await call(owner.cookie, "POST", "/channels", channel);
      expect(created.status).toBe(201);
      expect((await call(memberCookie, "POST", `/channels/${created.body.id}/test`)).status).toBe(403);
      expect((await call(owner.cookie, "POST", `/channels/${created.body.id}/test`)).status).toBe(200);
      // a member cannot preview or customize chat messages either
      expect((await call(memberCookie, "POST", "/channels/preview", { type: "slack", templates: { opened: "{{monitor}}" } })).status).toBe(403);
      const chat = await call(owner.cookie, "POST", "/channels", { type: "slack", name: "Chat", config: { url: "https://hooks.slack.com/services/x" } });
      expect(chat.status).toBe(201);
      expect((await call(memberCookie, "POST", `/channels/${chat.body.id}/preview`, {})).status).toBe(403);
      expect((await call(memberCookie, "PATCH", `/channels/${chat.body.id}`, { name: "Renamed by member" })).status).toBe(200);
      expect((await call(memberCookie, "PATCH", `/channels/${chat.body.id}`, { config: { url: "https://hooks.slack.com/services/x", templates: { opened: "{{monitor}}" } } })).status).toBe(403);
      const ownerPreview = await call(owner.cookie, "POST", `/channels/${chat.body.id}/preview`, { templates: { opened: "{{monitor}} {{state}}" } });
      expect(ownerPreview.status).toBe(200);
      expect(ownerPreview.body.opened).toContain("API Down");
      await call(owner.cookie, "DELETE", `/channels/${chat.body.id}`);

      // a project-limited key does not widen a member's role either
      const key = await call(memberCookie, "POST", "/auth/api-key/create", { name: "member project key", metadata: { organizationId: orgId, projectIds: [me.projectId] } });
      expect(key.status).toBe(200);
      const keyCall = async (method: string, path: string, body?: unknown) => {
        const r = await raw(`/api${path}`, { method, headers: { "x-api-key": key.body.key, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: r.status, body: (await r.json().catch(() => null)) as any };
      };
      expect((await keyCall("POST", "/channels", channel)).status).toBe(403);
      expect((await keyCall("POST", `/channels/${created.body.id}/test`)).status).toBe(403);
    } finally {
      quiet.mockRestore();
      await db.close(1);
    }
  });
});
