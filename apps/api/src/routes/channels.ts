import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { deliver, previewChatMessages } from "../alerts";
import { chatTemplatesSchema, readChatTemplates } from "../chat-messages";
import { orgLang } from "../mail-i18n";
import { apnsConfigured } from "../apns";
import { webPushConfigured } from "../webpush";
import type { AppEnv } from "../env";
import { isManager, listedProjects, requireManager, uuidParams } from "../middleware";
import { urlProblem } from "../netguard";
import { maskConfig, restoreConfig, sameJson } from "../secrets";
import { webhookConfig } from "../webhook-config";
import { newWebhookSecret } from "../webhook-signing";

const TYPES = ["email", "slack", "telegram", "webhook", "pagerduty", "lark", "push", "discord", "teams", "ntfy", "bark", "apprise", "browser"] as const;
type ChannelType = (typeof TYPES)[number];

const url = z.string().trim().max(2000).url().refine((u) => /^https?:\/\//i.test(u), "Must be an http(s) URL");
/** What each channel type needs; anything else in `config` is dropped. */
const CONFIG: Record<ChannelType, z.ZodType<Record<string, unknown>>> = {
  email: z.object({ to: z.string().trim().max(254).email() }),
  slack: z.object({ url, templates: chatTemplatesSchema.optional() }),
  discord: z.object({ url }),
  teams: z.object({ url }),
  ntfy: z.object({
    url: url.refine((v) => { const u = new URL(v); return u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password; }, "Use the server origin without a topic, query or credentials"),
    topic: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Use 1–64 letters, digits, underscores or hyphens"),
    // printable ASCII only: anything else cannot be sent in a header and would surface as "Could not reach host"; empty clears it
    token: z.string().trim().max(500).regex(/^[\x20-\x7E]*$/, "Use printable ASCII characters only").transform((v) => v || undefined).optional(),
    priority: z.enum(["1", "2", "3", "4", "5"]).default("3"),
  }).refine((v) => !v.token || v.url.toLowerCase().startsWith("https://"), { path: ["token"], message: "An access token is only sent to an https:// server" }),
  bark: z.object({
    // empty means the public Bark server; a self-hosted server is given as an origin
    url: url.refine((v) => { const u = new URL(v); return u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password; }, "Use the server origin without a path, query or credentials").optional().or(z.literal("").transform(() => undefined)),
    deviceKey: z.string().trim().regex(/^[A-Za-z0-9_-]{6,64}$/, "Use the 6–64 letters, digits, underscores or hyphens shown in the Bark app"),
  }).refine((v) => !v.url || v.url.toLowerCase().startsWith("https://"), { path: ["url"], message: "The device key is only sent to an https:// server" }),
  apprise: z.object({
    // the stateless /notify endpoint would take arbitrary target URLs from us, so only a saved configuration key is accepted
    url: url.refine((v) => { const u = new URL(v); return /^\/notify\/[A-Za-z0-9_-]{1,64}\/?$/.test(u.pathname) && !u.search && !u.hash && !u.username && !u.password; }, "Use the Apprise API URL of a saved configuration, such as https://apprise.example.com/notify/ops"),
    tag: z.string().trim().max(100).regex(/^[A-Za-z0-9_, -]*$/, "Use letters, digits, spaces, commas, underscores or hyphens").transform((v) => v || undefined).optional(),
    token: z.string().trim().max(500).regex(/^[\x20-\x7E]*$/, "Use printable ASCII characters only").transform((v) => v || undefined).optional(),
  }).refine((v) => !v.token || v.url.toLowerCase().startsWith("https://"), { path: ["token"], message: "An access token is only sent to an https:// server" }),
  // requests are signed with this secret; one is generated when a channel is created without it
  webhook: webhookConfig(url),
  lark: z.object({ url, secret: z.string().max(200).optional(), templates: chatTemplatesSchema.optional() }),
  telegram: z.object({ botToken: z.string().trim().min(1).max(200), chatId: z.string().trim().min(1).max(100) }),
  pagerduty: z.object({ routingKey: z.string().trim().min(1).max(200) }),
  /** every member's registered phones; nothing to configure */
  push: z.object({}),
  browser: z.object({}),
};
const parseConfig = (type: ChannelType, config: unknown) => CONFIG[type].safeParse(config);
const configError = (e: z.ZodError) => `Invalid channel settings: ${e.issues.map((i) => `${i.path.join(".") || "config"} ${i.message}`).join("; ")}`;

/** A webhook-style URL must point at a public address (see netguard.ts). */
async function configProblem(config: Record<string, unknown>): Promise<string | null> {
  return typeof config.url === "string" ? urlProblem(config.url) : null;
}

const previewTemplates = z.object({ templates: z.unknown().optional() });
/** Parses draft or stored custom messages and returns a readable validation error instead of a bare schema failure. */
function parsePreviewTemplates(raw: unknown): { templates: ReturnType<typeof readChatTemplates> } | { error: string } {
  const parsed = chatTemplatesSchema.safeParse(raw ?? {});
  if (!parsed.success) return { error: `Invalid channel settings: ${parsed.error.issues.map((i) => `${i.path.join(".") || "templates"} ${i.message}`).join("; ")}` };
  return { templates: parsed.data ?? {} };
}

const body = z.object({
  type: z.enum(TYPES),
  name: z.string().min(1).max(80),
  config: z.record(z.string(), z.unknown()).default({}),
  enabled: z.boolean().default(true),
  /** New monitors of this project start out alerting this channel. */
  autoEnable: z.boolean().default(false),
  /** "workspace" (default): shared by every project. "project": only the active project. */
  scope: z.enum(["workspace", "project"]).default("workspace"),
});

/** Credentials in the settings are shown to owners and admins only. */
const shown = async <T extends { config: unknown }>(c: Parameters<typeof isManager>[0], rows: T[]) =>
  (await isManager(c)) ? rows : rows.map((r) => ({ ...r, config: maskConfig(r.config as Record<string, unknown>) }));

export const channels = new Hono<AppEnv>()
  .get("/", async (c) => c.json(await shown(c, await c.get("repo").listChannels(c.get("orgId"), await listedProjects(c)))))
  // render sample opening and recovery messages without sending or changing anything
  .post("/preview", requireManager, zValidator("json", previewTemplates.extend({ type: z.enum(["slack", "lark"]) })), async (c) => {
    const v = c.req.valid("json");
    const parsed = parsePreviewTemplates(v.templates);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    return c.json(previewChatMessages(v.type, parsed.templates, await orgLang(c.get("repo"), c.get("orgId"))));
  })
  .post("/:id/preview", uuidParams, requireManager, zValidator("json", previewTemplates), async (c) => {
    const repo = c.get("repo");
    const ch = await repo.getChannel(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!ch) return c.json({ error: "Not found" }, 404);
    if (ch.type !== "slack" && ch.type !== "lark") return c.json({ error: "Custom messages are only available for Slack and Lark / Feishu channels" }, 400);
    const v = c.req.valid("json");
    const parsed = parsePreviewTemplates(v.templates !== undefined ? v.templates : readChatTemplates(ch.config));
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    return c.json(previewChatMessages(ch.type, parsed.templates, await orgLang(repo, c.get("orgId"))));
  })
  .post("/", requireManager, zValidator("json", body), async (c) => {
    const v = c.req.valid("json");
    if (v.type === "push" && !apnsConfigured()) return c.json({ error: "Push notifications are not set up on this server. Configure APNs first (see the self-hosting docs).", code: "push_not_configured" }, 400);
    if (v.type === "browser" && !webPushConfigured()) return c.json({ error: "Browser notifications are not set up on this server. Configure the browser push keys first (see the self-hosting docs).", code: "browser_push_not_configured" }, 400);
    const cfg = parseConfig(v.type, v.config);
    if (!cfg.success) return c.json({ error: configError(cfg.error) }, 400);
    const refused = await configProblem(cfg.data);
    if (refused) return c.json({ error: refused, code: "target_not_allowed" }, 400);
    if (v.type === "webhook" && !cfg.data.secret) cfg.data.secret = newWebhookSecret();
    // a key limited to some projects cannot create what other projects would share
    // a workspace-wide channel needs no project, so it can be added in the "All projects" view; a project's own needs one
    const own = v.scope === "project" || !!c.get("projectScope");
    if (own && c.get("allProjects")) return c.json({ error: "Choose a project" }, 400);
    const projectId = own ? c.get("projectId") : null;
    const { scope: _scope, ...channel } = v;
    return c.json((await shown(c, [await c.get("repo").createChannel(c.get("orgId"), projectId, { ...channel, config: cfg.data })]))[0], 201);
  })
  .patch("/:id", uuidParams, zValidator("json", z.object({ name: z.string().min(1).max(80).optional(), enabled: z.boolean().optional(), autoEnable: z.boolean().optional(), config: z.record(z.string(), z.unknown()).optional() })), async (c) => {
    const repo = c.get("repo");
    const patch = c.req.valid("json");
    if (patch.config) {
      // the settings are checked against the channel's own type
      const current = await repo.getChannel(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
      if (!current) return c.json({ error: "Not found" }, 404);
      // placeholders stand for the stored credential; settings that end up identical are not a change
      const next = restoreConfig(patch.config, current.config as Record<string, unknown>);
      // leaving the secret out keeps it: signing stops only through rotation, never because a client forgot the field
      const stored = current.config as Record<string, unknown>;
      if (current.type === "webhook" && next.secret === undefined && stored.secret) next.secret = stored.secret;
      if (sameJson(next, current.config)) delete patch.config;
      else {
        // where alerts go (and the credentials used) is a manager's call; a member may still rename or toggle
        if (!(await isManager(c))) return c.json({ error: "Only workspace owners and admins can change a channel's destination" }, 403);
        const cfg = parseConfig(current.type as ChannelType, next);
        if (!cfg.success) return c.json({ error: configError(cfg.error) }, 400);
        const refused = await configProblem(cfg.data);
        if (refused) return c.json({ error: refused, code: "target_not_allowed" }, 400);
        patch.config = cfg.data;
      }
    }
    const row = await repo.updateChannel(c.get("orgId"), c.req.param("id"), c.get("projectScope"), patch);
    return row ? c.json((await shown(c, [row]))[0]) : c.json({ error: "Not found" }, 404);
  })
  // replaces a webhook's signing secret (or gives an older webhook its first one); the old secret stops working at once
  .post("/:id/rotate-secret", uuidParams, requireManager, async (c) => {
    const repo = c.get("repo");
    const current = await repo.getChannel(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!current) return c.json({ error: "Not found" }, 404);
    if (current.type !== "webhook") return c.json({ error: "Only webhook channels have a signing secret" }, 400);
    const row = await repo.updateChannel(c.get("orgId"), current.id, c.get("projectScope"), { config: { ...(current.config as Record<string, unknown>), secret: newWebhookSecret() } });
    return row ? c.json(row) : c.json({ error: "Not found" }, 404);
  })
  // sends a harmless test message so people can verify the destination before an outage
  .post("/:id/test", uuidParams, requireManager, async (c) => {
    const repo = c.get("repo");
    // manager-only too: even this fixed message is an outbound delivery to the channel's destination
    if (!(await repo.withinLimit(`chtest:${c.get("userId")}`, 20, 600))) return c.json({ error: "Too many test messages, try again in a few minutes" }, 429);
    const ch = await repo.getChannel(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!ch) return c.json({ error: "Not found" }, 404);
    const log = (error: string | null) =>
      repo.logDeliveries([{ organizationId: ch.organizationId, projectId: ch.projectId, channelId: ch.id, channelName: ch.name, channelType: ch.type, kind: "test", ok: !error, error, statusMessage: error && (error.startsWith("skipped:") ? error : `failed: ${error}`), status: !error ? "sent" : error.startsWith("skipped:") ? "skipped" : "failed" }]);
    try {
      await deliver(ch, { kind: "incident.resolved", incident: { id: crypto.randomUUID(), title: "Test alert" }, monitor: { name: "OpenUptime test", target: "" }, test: true }, "🔔 Test alert from OpenUptime — this channel is connected.", "en", repo);
      await log(null);
      return c.json({ ok: true });
    } catch (e) {
      await log((e as Error).message.slice(0, 500));
      return c.json({ error: (e as Error).message }, 502);
    }
  })
  .delete("/:id", uuidParams, requireManager, async (c) => {
    const repo = c.get("repo");
    const id = c.req.param("id");
    if (!(await repo.getChannel(c.get("orgId"), id, c.get("projectScope")))) return c.json({ error: "Not found" }, 404);
    // a channel something still alerts through is only removed once it has let go of it
    const [using, servers, inbound] = await Promise.all([
      repo.monitorsUsingChannel(c.get("orgId"), id, c.get("projectScope")),
      repo.serversUsingChannel(c.get("orgId"), id, c.get("projectScope")),
      repo.inboundUsingChannel(c.get("orgId"), id, c.get("projectScope")),
    ]);
    const all = [...using, ...servers, ...inbound];
    if (all.length) {
      const names = all.slice(0, 5).map((x) => x.name).join(", ") + (all.length > 5 ? ", …" : "");
      const uses = [{ n: using.length, what: "monitor" }, { n: servers.length, what: "server" }, { n: inbound.length, what: "inbound alert source" }].filter((u) => u.n);
      const list = (items: string[]) => (items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
      const parts = list(uses.map((u) => `${u.n} ${u.what}${u.n === 1 ? "" : "s"}`));
      const them = list(uses.map((u) => (u.n === 1 ? `that ${u.what}` : `those ${u.what}s`)));
      return c.json({ error: `This channel is used by ${parts} (${names}). Turn it off on ${them} before removing it.`, code: "channel_in_use", monitors: using, servers, inbound }, 409);
    }
    if (!(await repo.deleteChannel(c.get("orgId"), id, c.get("projectScope")))) return c.json({ error: "Not found" }, 404);
    return c.body(null, 204);
  });
