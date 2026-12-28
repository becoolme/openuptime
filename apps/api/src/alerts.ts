import { log } from "@openuptime/kit/logger";
import { inc } from "./metrics";
import { INBOUND_SOURCES, type InboundAlertState, type InboundSource, MAX_REMINDERS, type AlertChannel, type AlertDelivery, type AlertGroupClaim, type AlertGroupFlushPlan, type GroupedIncident, type ProjectAlerting, type DeliveryRetry, type NewDelivery, type PushDevice, type Repo, type SubscriberTarget, type DurableAlertTask, type McpAlertEvent } from "@openuptime/repo";
import { sendNoticePush, sendPush } from "./apns";
import { isWebDevice, sendWebNotice, sendWebPush } from "./webpush";
import { actionEmail, appUrl, sendEmail } from "./email";
import { unmetered, type Entitlements } from "./entitlements";
import { isLang, orgLang, tr, userLang, type Lang } from "./mail-i18n";
import { guardedFetch, readCapped } from "./netguard";
import { webhookExtraHeaders, webhookRequest, webhookWants, type WebhookAlert } from "./webhook-config";
import { webhookHeaders } from "./webhook-signing";
import { ttlCache } from "@openuptime/kit/ttlcache";
import { duration, readChatTemplates, renderChatAlert, utc, type ChatChannelType, type ChatTemplates } from "./chat-messages";

export type Event = {
  /** a reminder or escalation repeats the down alert for an incident nobody has acknowledged */
  kind: "incident.opened" | "incident.resolved" | "incident.reminder" | "incident.escalated";
  /** which repeat (reminder) or level (escalation) this is */
  count?: number;
  incident: { id: string; title: string; startedAt?: Date; resolvedAt?: Date | null };
  /** Why the check failed, shown in the down email. */
  reason?: string;
  /** Channel test: rendered as a "connected" message instead of an incident. */
  test?: true;
  /** latency incident rather than an outage */
  slow?: true;
  schemaDrift?: true;
  /** the monitor failed again soon after recovering, so an earlier incident was reopened */
  reopened?: true;
  monitor: { id?: string; projectId?: string | null; name: string; target: string; type?: string; tags?: string[]; domainExpiry?: { state: string; error: string | null } | null };
  /** The monitor's project; filled in when the alert goes out. */
  project?: { id: string; name: string };
  /** The workspace has more than one project, so the project's name is shown in the alert. */
  multiProject?: true;
  /** The workspace the monitor belongs to; filled in when the alert goes out, and shown in the email. */
  workspace?: { name: string };
  /** The delivery row (or durable task) being sent: a webhook's message id, kept the same on every retry of it. */
  deliveryId?: string;
  /** A normalized external alert received through an inbound integration; it has no monitor. */
  external?: { source: InboundSource; identity: string; state: InboundAlertState; summary: string; labels: Record<string, string> };
  /** A preformatted grouped chat summary: links are already in the text, so no single incident link is appended. */
  grouped?: true;
};

const PROJECT_TTL_MS = 30_000;
const projectCache = ttlCache<{ names: Map<string, string>; workspace?: string }>(PROJECT_TTL_MS);
/** For tests: forget the cached project names. */
export const clearProjectNames = () => projectCache.clear();

/**
 * Names the monitor's project on the event. The workspace's projects are read once and kept for a short while, so a burst of
 * alerts costs one query. A lookup that fails leaves the event as it is: an alert never waits on, or fails because of, a name.
 */
export async function withProject<E extends Event>(repo: Repo, orgId: string, ev: E): Promise<E> {
  try {
    let hit = projectCache.get(orgId);
    if (!hit) {
      // The workspace name is a convenience too: if either lookup fails, the alert goes out with what was found.
      const [projects, org] = await Promise.allSettled([repo.listProjects(orgId, null), Promise.resolve(repo.organization?.(orgId))]);
      const workspace = org.status === "fulfilled" ? org.value?.name : undefined;
      if (projects.status === "rejected") {
        log.error("project name lookup failed", projects.reason);
        return workspace ? { ...ev, workspace: { name: workspace } } : ev;
      }
      hit = { names: new Map(projects.value.map((p) => [p.id, p.name])), workspace };
      projectCache.set(orgId, hit);
    }
    const out: E = hit.workspace ? { ...ev, workspace: { name: hit.workspace } } : ev;
    const id = ev.monitor.projectId;
    const name = id ? hit.names.get(id) : undefined;
    if (!id || !name) return out;
    return { ...out, project: { id, name }, ...(hit.names.size > 1 ? { multiProject: true as const } : {}) };
  } catch (e) {
    log.error("project name lookup failed", { err: e });
    return ev;
  }
}

/** `[name] ` when the alert should say which project it is from, else nothing. */
const tag = (ev: Pick<Event, "project" | "multiProject">) => (ev.project && ev.multiProject ? `[${ev.project.name}] ` : "");

const reason = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 500);

/** A slow or hung provider must not hold the check run (or the whole queue message) hostage. */
const SEND_TIMEOUT_MS = 10_000;

const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });

/** The destination's host only: webhook paths and bot tokens are credentials and must not end up in logs or delivery rows. */
const hostOf = (url: string) => {
  try { return new URL(url).host; } catch { return "the destination"; }
};

/** Sends through the SSRF guard; errors name the host, never the full URL. */
async function send(url: string, body: unknown, init: RequestInit = json(body)) {
  try {
    return (await guardedFetch(url, init, { protectBody: true })).res;
  } catch (e) {
    const name = (e as Error).name;
    const message = (e as Error).message ?? "";
    // refusals (a private target, a cross-origin redirect) keep their message: it says what to fix
    throw new Error(name === "BlockedTarget" || message.startsWith("Cross-origin redirect refused") ? message : name === "TimeoutError" ? `${hostOf(url)} timed out` : `Could not reach ${hostOf(url)}`);
  }
}

async function post(url: string, body: unknown, init?: RequestInit) {
  const res = await send(url, body, init);
  await res.body?.cancel().catch(() => {}); // only the status matters; do not hold the connection open for a body
  if (!res.ok) throw new Error(`${hostOf(url)} responded HTTP ${res.status}`);
}

/**
 * The generic webhook: the standard JSON payload, or the channel's own template, with its method and headers. Standard
 * Webhooks headers come last so a channel cannot replace them, and the body is signed when the channel has a secret.
 */
async function postWebhook(config: Record<string, unknown>, alert: WebhookAlert, id: string) {
  const { method, contentType, body } = webhookRequest(config, alert, id);
  const secret = typeof config.secret === "string" && config.secret ? config.secret : undefined;
  const headers = { ...webhookExtraHeaders(config), "content-type": contentType, ...(await webhookHeaders(id, body, secret)) };
  await post(config.url as string, body, { method, headers, body, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
}

/**
 * The text cut to `max` UTF-16 code units (what Discord and Telegram count, and what slice() cuts at) with an ellipsis;
 * dropping a trailing lone high surrogate keeps the cut from splitting an emoji into invalid text.
 */
export const cutText = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`);

/** Teams rejects a message body over 4000 characters. */
const TEAMS_LIMIT = 4000;
/**
 * Backslash-escape the Markdown control characters Adaptive Card TextBlocks interpret, then cap the length (escapes included).
 * Both JS and the limit count UTF-16 code units; iterating by code point keeps a surrogate pair (emoji) from being cut in half.
 */
export function teamsText(text: string, limit = TEAMS_LIMIT): string {
  // each piece is one whole code point with its escape, so a cut can neither split a surrogate pair nor leave a lone backslash
  const pieces = Array.from(text, (ch) => (/[\\*_\[\]()`]/.test(ch) ? `\\${ch}` : ch));
  if (pieces.reduce((n, piece) => n + piece.length, 0) <= limit) return pieces.join("");
  let out = "";
  for (const piece of pieces) {
    if (out.length + piece.length > limit - 1) break;
    out += piece;
  }
  return `${out}…`;
}

/**
 * Lark / Feishu custom bot. The hook answers 200 even when it refuses a message, so the body's `code` decides; an optional
 * signing secret is sent as `sign = base64(HMAC-SHA256(key = "<timestamp>\n<secret>", message = ""))`.
 */
async function postLark(url: string, text: string, secret?: string) {
  const body: Record<string, unknown> = { msg_type: "text", content: { text } };
  if (secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`${timestamp}\n${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array()));
    body.timestamp = timestamp;
    body.sign = btoa(String.fromCharCode(...mac));
  }
  const res = await send(url, body);
  const data = (await readCapped(res, 64 * 1024).then((t) => JSON.parse(t)).catch(() => null)) as { code?: number; StatusCode?: number; msg?: string; StatusMessage?: string } | null;
  const code = data?.code ?? data?.StatusCode ?? 0;
  if (!res.ok || code !== 0) throw new Error(`Lark responded HTTP ${res.status}${code ? ` (${code}: ${data?.msg ?? data?.StatusMessage ?? "rejected"})` : ""}`);
}

const domainHeading = (ev: Event, opened = ev.kind !== "incident.resolved") => !opened ? "{name}: domain expiry verified" : (!ev.monitor.domainExpiry || ev.monitor.domainExpiry.state === "unknown") ? "{name}: domain expiry unknown" : ev.monitor.domainExpiry?.state === "expired" ? "{name}: registration date passed" : "{name}: domain renewal needed";
const schemaHeading = (opened: boolean) => opened ? "{name}: tool schema changed" : "{name}: tool schema alert cleared";
const sourceLabel = (source: InboundSource) => source === "alertmanager" ? "Alertmanager" : source === "grafana" ? "Grafana" : "Inbound";
/** How long the incident lasted, for the recovery line; empty when either end is unknown. */
const outageSuffix = ({ incident: { startedAt, resolvedAt }, slow }: Event) =>
  startedAt && resolvedAt ? ` — ${slow ? "slow" : "down"} for ${duration(resolvedAt.getTime() - startedAt.getTime())}` : "";
const alertText = (ev: Event) => ev.external
  ? `${ev.kind === "incident.resolved" ? "🟢" : "🔴"} ${tag(ev)}${sourceLabel(ev.external.source)}: ${ev.external.summary}`
  : ev.schemaDrift
  ? `${ev.kind === "incident.resolved" ? "🟢" : "🟡"} ${tag(ev)}${schemaHeading(ev.kind !== "incident.resolved").replace("{name}", ev.monitor.name)} — ${ev.reason ?? ev.incident.title}`
  : ev.monitor.type === "domain"
  ? `${tag(ev)}${domainHeading(ev).replace("{name}", ev.monitor.name)} — ${ev.kind === "incident.resolved" ? ev.monitor.target : ev.reason ?? ev.monitor.domainExpiry?.error ?? ev.incident.title}`
  :
  ev.kind === "incident.opened"
    ? `${ev.slow ? "🟡" : "🔴"} ${tag(ev)}${ev.monitor.name} ${ev.slow ? "is responding slowly" : "is down"}${ev.reopened ? " again" : ""} — ${ev.incident.title}`
    : ev.kind === "incident.reminder"
      ? `⏰ ${tag(ev)}${ev.monitor.name} ${ev.slow ? "is still responding slowly" : "is still down"} and nobody has acknowledged it — reminder ${ev.count ?? 1}`
      : ev.kind === "incident.escalated"
        ? `🚨 ${tag(ev)}${ev.monitor.name} ${ev.slow ? "is still responding slowly" : "is still down"} and nobody has acknowledged it — escalated to you`
        : `🟢 ${tag(ev)}${ev.monitor.name} has recovered${outageSuffix(ev)}`;

/**
 * Renders the sample opening and recovery messages for a Slack or Lark channel. Uses the same renderer as delivery and
 * never sends or changes anything. An empty template previews the built-in default.
 */
export function previewChatMessages(type: ChatChannelType, templates: ChatTemplates, lang: Lang = "en", origin: string | undefined = appUrl()) {
  const id = "00000000-0000-0000-0000-000000000000";
  const startedAt = new Date("2026-01-01T10:00:00.000Z");
  const resolvedAt = new Date("2026-01-01T10:15:00.000Z");
  const link = origin ? `${origin.replace(/\/+$/, "")}/app/incidents/${id}` : "";
  const base = {
    incident: { id, title: "API is down", startedAt },
    monitor: { id: "monitor-1", projectId: "project-1", name: "API", target: "https://api.example.com" },
    project: { id: "project-1", name: "Acme" },
    workspace: { name: "Acme" },
    multiProject: true as const,
  };
  const opened: Event = { kind: "incident.opened", ...base };
  const resolved: Event = { kind: "incident.resolved", incident: { ...base.incident, resolvedAt }, monitor: base.monitor, project: base.project, workspace: base.workspace, multiProject: true };
  return {
    opened: renderChatAlert({ type, template: templates.opened, builtin: alertText(opened), ev: opened, lang, link }),
    resolved: renderChatAlert({ type, template: templates.resolved, builtin: alertText(resolved), ev: resolved, lang, link }),
  };
}

/** The alert is not sent, on purpose, and that is final (an allowance used up, a channel switched off); never retried. The message is the reason shown to people. */
export class Skipped extends Error {}
const SKIPPED = "skipped: email allowance used up for this period";
const RETRIED_KINDS = new Set(["incident.opened", "incident.resolved", "incident.reminder", "incident.escalated", "incident.group", "incident.group.recovered"]);
/** Human-facing chat channels get grouped updates; webhook, PagerDuty, email and push contracts stay unchanged. */
export const GROUPED_CHANNEL_TYPES = new Set(["slack", "discord", "telegram", "lark", "teams"]);
export const GROUP_UPDATE_KIND = "incident.group";
export const GROUP_RECOVERY_KIND = "incident.group.recovered";
export const isGroupKind = (kind: string) => kind === GROUP_UPDATE_KIND || kind === GROUP_RECOVERY_KIND;

/** Devices an event is being pushed to, with whether that push worked: a phone is pushed once per event, unless the first push failed. */
export type PushedDevices = Map<string, Promise<boolean>>;

/** Take emails for `subs` from the allowance: who may be mailed and how many were left out. A failing ledger lets them all through. */
async function withinEmails<T>(entitlements: Entitlements, orgId: string, subs: T[]) {
  if (!subs.length) return { send: subs, skipped: 0 };
  const granted = await entitlements.spendEmails(orgId, subs.length).catch((e) => (log.error("email allowance unavailable", e), subs.length));
  const skipped = subs.length - granted;
  if (skipped > 0) inc("openuptime_email_denials_total", skipped, { reason: "quota" });
  return { send: subs.slice(0, granted), skipped };
}

/** Authorization is separate from quota: policy failure must never fall back to sending. */
async function subscriberAllowance(entitlements: Entitlements, orgId: string, subs: SubscriberTarget[]) {
  const allowed: SubscriberTarget[] = [];
  for (let offset = 0; offset < subs.length; offset += 8) {
    const batch = subs.slice(offset, offset + 8);
    const decisions = await Promise.all(batch.map(async (sub) => !entitlements.canNotifySubscriber || await entitlements.canNotifySubscriber(orgId, sub) === true));
    allowed.push(...batch.filter((_sub, index) => decisions[index]));
  }
  const quota = await withinEmails(entitlements, orgId, allowed);
  const denied = subs.length - allowed.length;
  if (denied > 0) inc("openuptime_email_denials_total", denied, { reason: "policy" });
  return { ...quota, denied, skipped: quota.skipped + denied };
}

/** Attempts per alert, the first one included. The first retry is queued a minute after the failure, the next five minutes later. */
export const MAX_ATTEMPTS = 3;
const RETRY_DELAY_SEC = 300;
const FIRST_RETRY_DELAY_SEC = 60;
/** A row that stays in `sending` this long belongs to a worker that died. */
export const STUCK_SEC = 300;

/** The incident as a webhook sends it: what a failing check saw stays in the app, it is not sent out. */
const withoutDiagnostics = <T extends object>(incident: T): Omit<T, "diagnostics"> => {
  const { diagnostics: _, ...rest } = incident as T & { diagnostics?: unknown };
  return rest;
};

const eventOf = (kind: string, incident: NonNullable<DeliveryRetry["incident"]>, monitor: NonNullable<DeliveryRetry["monitor"]>, count?: number, reopened = false): Event => ({
  kind: kind === "incident.resolved" || kind === "incident.reminder" || kind === "incident.escalated" ? kind : "incident.opened",
  count,
  incident: { id: incident.id, title: incident.title, startedAt: incident.startedAt, resolvedAt: incident.resolvedAt },
  monitor: { id: monitor.id, projectId: monitor.projectId, name: monitor.name, target: monitor.target, type: monitor.type, tags: monitor.tags, domainExpiry: monitor.domainExpiry },
  ...(incident.evaluationNote === "mcp-schema-drift" ? { schemaDrift: true as const } : incident.auto && incident.severity === "minor" ? { slow: true as const } : {}),
  ...(reopened ? { reopened: true as const } : {}),
});

const hasChatTemplate = (channel: AlertChannel) => {
  if (channel.type !== "slack" && channel.type !== "lark") return false;
  const templates = readChatTemplates(channel.config);
  return !!(templates.opened || templates.resolved);
};

const languageFor = async (repo: Repo, channel: AlertChannel, fallback?: Lang) => {
  if (hasChatTemplate(channel)) return fallback ?? orgLang(repo, channel.organizationId);
  const to = (channel.config as { to?: string }).to;
  return channel.type === "email" && to ? userLang(repo, to, fallback ?? (await orgLang(repo, channel.organizationId))) : (fallback ?? "en");
};

/**
 * Marker for "the routing policy could not decide yet". It is both the error shown in the delivery row and the control
 * flag: a pending or retried row whose `error` equals this still needs a routing decision before anything is sent, so
 * retries and worker recovery re-ask the policy at the original time. A provider attempt replaces the marker, which
 * is how a row that is already authorized is told apart. The coupling is deliberate: a separate flag column would have
 * to be kept in step by every writer of `error` (queueing, finishing, the stuck-row sweep) for no gain.
 */
const ROUTING_UNAVAILABLE = "alert routing policy unavailable";
/**
 * A policy outage does not use up the normal attempt budget (MAX_ATTEMPTS, about six minutes): the alert keeps waiting for
 * a decision, every ROUTING_RETRY_SEC, and is only given up once it is older than ROUTING_WINDOW_SEC.
 */
const ROUTING_RETRY_SEC = 120;
const ROUTING_WINDOW_SEC = 6 * 3600;
class RoutingUnavailable extends Error { constructor() { super(ROUTING_UNAVAILABLE); } }
async function authorizeChannel(channel: AlertChannel, ev: Event, entitlements: Entitlements, at: Date) {
  let allowed: boolean;
  try {
    if (!entitlements.allowAlertChannel) throw new RoutingUnavailable();
    allowed = await entitlements.allowAlertChannel(channel.organizationId, {
      projectId: ev.monitor.projectId ?? null, monitorId: ev.monitor.id ?? null,
      incidentId: ev.incident.id, kind: ev.kind, at, channelId: channel.id,
    });
  } catch (cause) {
    // the generic marker is all that reaches the delivery row; the cause (which may carry provider detail) stays in the server log
    if (!(cause instanceof RoutingUnavailable)) log.error("alert routing policy failed", { err: cause, channelId: channel.id });
    throw new RoutingUnavailable();
  }
  if (allowed !== true) throw new Skipped("skipped: not selected by alert routing policy");
}

/**
 * Send one delivery that this worker has already claimed (status `sending`) and record the outcome. Never throws.
 * `meter` charges an email against the workspace allowance; retries are not charged again.
 */
async function execute(repo: Repo, d: Pick<AlertDelivery, "id" | "kind" | "attempts" | "emailQuotaAttempted"> & Partial<Pick<AlertDelivery, "createdAt">>, channel: AlertChannel, ev: Event, lang: Lang, meter?: Entitlements, pushed?: PushedDevices, routingAt?: Date) {
  const attempts = d.attempts + 1;
  try {
    if (routingAt) await authorizeChannel(channel, ev, meter ?? unmetered, routingAt);
    if (meter && channel.type === "email" && !d.emailQuotaAttempted) {
      if (routingAt) {
        // Persist before spending: a worker can disappear after charging but before calling the provider.
        // Recovery still reauthorizes routing, but must not charge the same delivery again.
        // A crash immediately after this checkpoint may leave one email uncharged (quota is fail-open).
        let owned: boolean;
        try { owned = await repo.markDeliveryEmailQuotaAttempt(d.id, d.attempts); }
        catch (cause) { log.error("alert quota checkpoint failed", { err: cause, deliveryId: d.id }); throw new RoutingUnavailable(); }
        if (!owned) return false;
      }
      if ((await withinEmails(meter, channel.organizationId, [channel])).skipped) throw new Skipped(SKIPPED);
    }
    await deliver(channel, { ...ev, deliveryId: d.id }, alertText(ev), lang, repo, pushed);
    await repo.finishDelivery(d.id, { status: "sent", error: null, message: null });
    return true;
  } catch (e) {
    if (e instanceof Skipped) {
      inc("openuptime_delivery_skipped_total", 1, { kind: d.kind });
      await repo.finishDelivery(d.id, { status: "skipped", error: e.message, message: e.message }).catch((x) => log.error("could not record a skipped alert", x));
      return false;
    }
    log.error("alert delivery failed", { err: e, channelId: channel.id, channelName: channel.name, kind: d.kind });
    const why = reason(e);
    if (e instanceof RoutingUnavailable && RETRIED_KINDS.has(d.kind)) {
      const ageSec = d.createdAt ? (Date.now() - new Date(d.createdAt).getTime()) / 1000 : 0;
      const waiting = ageSec < ROUTING_WINDOW_SEC;
      if (!waiting) inc("openuptime_delivery_exhausted_total", 1, { kind: d.kind });
      const message = waiting ? `failed: ${why} (not counted as an attempt, trying again in ${ROUTING_RETRY_SEC / 60} min)` : `failed: ${why} (gave up after ${ROUTING_WINDOW_SEC / 3600} hours)`;
      await repo.finishDelivery(d.id, { status: "failed", error: why, message, retryInSec: waiting ? ROUTING_RETRY_SEC : null, keepAttempts: waiting }).catch((x) => log.error("could not record a failed alert", x));
      return false;
    }
    const retryInSec = !RETRIED_KINDS.has(d.kind) || attempts >= MAX_ATTEMPTS ? null : attempts === 1 ? FIRST_RETRY_DELAY_SEC : RETRY_DELAY_SEC;
    if (retryInSec === null && RETRIED_KINDS.has(d.kind)) inc("openuptime_delivery_exhausted_total", 1, { kind: d.kind });
    const message = retryInSec == null ? `failed: ${why}${RETRIED_KINDS.has(d.kind) ? ` (gave up after ${attempts} attempts)` : ""}` : `failed: ${why} (attempt ${attempts} of ${MAX_ATTEMPTS}, trying again in ${retryInSec >= 120 ? `${retryInSec / 60} min` : `${retryInSec} s`})`;
    await repo.finishDelivery(d.id, { status: "failed", error: why, message, retryInSec }).catch((x) => log.error("could not record a failed alert", x));
    return false;
  }
}

/** The synthetic event a grouped summary passes to `deliver`: chat formatting only needs the status and text. */
const groupEvent = (d: Pick<AlertDelivery, "kind" | "monitorName">): Event => ({
  kind: d.kind === GROUP_RECOVERY_KIND ? "incident.resolved" : "incident.opened",
  grouped: true,
  incident: { id: "", title: "" },
  monitor: { name: d.monitorName ?? "Alert group", target: "" },
});

/** Send a grouped chat summary row already claimed in `sending`, with the same retry budget as other incident alerts. */
async function executeGroupDelivery(repo: Repo, d: AlertDelivery, channel: AlertChannel, lang: Lang, entitlements: Entitlements, retry = false) {
  const attempts = d.attempts + 1;
  try {
    if (!d.groupMessage) throw new Skipped("skipped: grouped alert has no message");
    if (!GROUPED_CHANNEL_TYPES.has(channel.type) || !d.projectId || (channel.projectId && channel.projectId !== d.projectId)) {
      throw new Skipped("skipped: grouped alert destination changed");
    }
    const covered = d.groupedIncidents ?? [];
    const kindOf = (inc: GroupedIncident) => inc.kind ?? (d.kind === GROUP_RECOVERY_KIND ? "incident.resolved" : "incident.opened");
    let kept = covered;
    // New summaries have just checked membership under the group lock. A retry is working from stored text: leave out what
    // no longer belongs in it. A member that changed state is reported by the group's next summary.
    if (retry && covered.length) {
      const settings = await repo.getProjectAlerting(d.organizationId, d.projectId);
      if (!settings || settings.groupingMode === "off") throw new Skipped("skipped: alert grouping disabled");
      const [monitors, open, sources] = await Promise.all([
        repo.monitorsByIds([...new Set(covered.flatMap((i) => (i.monitorId ? [i.monitorId] : [])))]),
        repo.openIncidentIds(d.organizationId, covered.map((i) => i.id)).then((ids) => new Set(ids)),
        repo.inboundSourcesOf(d.organizationId, covered.flatMap((i) => (i.monitorId ? [] : [i.id]))).then((rows) => new Map(rows.map((r) => [r.incidentId, r]))),
      ]);
      const routed = new Set(monitors.filter((m) => m.organizationId === d.organizationId && m.projectId === d.projectId
        && (!m.channelIds.length || m.channelIds.includes(channel.id))
        && (settings.groupingMode !== "tag" || m.tags.includes(settings.groupingTag?.trim() ?? ""))).map((m) => m.id));
      kept = covered.filter((i) => {
        const source = sources.get(i.id);
        return source ? source.active && source.channelIds.includes(channel.id) : !i.monitorId || routed.has(i.monitorId);
      });
      if (!kept.length) throw new Skipped("skipped: grouped alert destination changed");
      // an external alert keeps to the project's maintenance on a retry, grouped or not
      if (sources.size && await repo.projectUnderMaintenance(d.organizationId, d.projectId)) {
        kept = kept.filter((i) => !sources.has(i.id));
        if (!kept.length) throw new Skipped("suppressed: maintenance");
      }
      const current = kept.filter((i) => open.has(i.id) === (kindOf(i) === "incident.opened"));
      // "all recovered" stops being true as soon as one of them is failing again
      if (!current.length || (d.kind === GROUP_RECOVERY_KIND && current.length < kept.length)) throw new Skipped("skipped: the incidents changed before this summary could be sent");
      kept = current;
    }
    if (entitlements.allowAlertChannel && kept.length) {
      const allowed: GroupedIncident[] = [];
      for (const inc of kept) {
        let ok: boolean;
        try {
          ok = await entitlements.allowAlertChannel(d.organizationId, {
            projectId: d.projectId ?? null, monitorId: inc.monitorId ?? null, incidentId: inc.id,
            kind: kindOf(inc), at: d.createdAt ?? new Date(), channelId: channel.id,
          });
        } catch (cause) {
          if (!(cause instanceof RoutingUnavailable)) log.error("alert group routing policy failed", { err: cause, channelId: channel.id });
          throw new RoutingUnavailable();
        }
        if (ok === true) allowed.push(inc);
      }
      if (!allowed.length) throw new Skipped("skipped: not selected by alert routing policy");
      kept = allowed;
    }
    let message = d.groupMessage;
    if (kept.length < covered.length) {
      message = groupRetryText(d.monitorName || "Project", kept.filter((i) => kindOf(i) === "incident.opened"), kept.filter((i) => kindOf(i) === "incident.resolved"));
      await repo.rewriteGroupDelivery(d.id, { groupMessage: message, groupedIncidents: kept });
    }
    await deliver(channel, groupEvent(d), message, lang);
    await repo.finishDelivery(d.id, { status: "sent", error: null, message: null });
    return true;
  } catch (e) {
    if (e instanceof RoutingUnavailable) {
      const ageSec = d.createdAt ? (Date.now() - new Date(d.createdAt).getTime()) / 1000 : 0;
      const waiting = ageSec < ROUTING_WINDOW_SEC;
      if (!waiting) inc("openuptime_delivery_exhausted_total", 1, { kind: d.kind });
      const message = waiting ? `failed: ${ROUTING_UNAVAILABLE} (not counted as an attempt, trying again in ${ROUTING_RETRY_SEC / 60} min)` : `failed: ${ROUTING_UNAVAILABLE} (gave up after ${ROUTING_WINDOW_SEC / 3600} hours)`;
      await repo.finishDelivery(d.id, { status: "failed", error: ROUTING_UNAVAILABLE, message, retryInSec: waiting ? ROUTING_RETRY_SEC : null, keepAttempts: waiting }).catch((x) => log.error("could not record a failed alert", x));
      return false;
    }
    if (e instanceof Skipped) {
      inc("openuptime_delivery_skipped_total", 1, { kind: d.kind });
      await repo.finishDelivery(d.id, { status: "skipped", error: e.message, message: e.message }).catch((x) => log.error("could not record a skipped alert", x));
      return false;
    }
    log.error("alert group delivery failed", { err: e, channelId: channel.id, channelName: channel.name, kind: d.kind });
    const why = reason(e);
    const retryInSec = attempts >= MAX_ATTEMPTS ? null : attempts === 1 ? FIRST_RETRY_DELAY_SEC : RETRY_DELAY_SEC;
    if (retryInSec === null) inc("openuptime_delivery_exhausted_total", 1, { kind: d.kind });
    const message = retryInSec == null ? `failed: ${why} (gave up after ${attempts} attempts)` : `failed: ${why} (attempt ${attempts} of ${MAX_ATTEMPTS}, trying again in ${retryInSec >= 120 ? `${retryInSec / 60} min` : `${retryInSec} s`})`;
    await repo.finishDelivery(d.id, { status: "failed", error: why, message, retryInSec }).catch((x) => log.error("could not record a failed alert", x));
    return false;
  }
}

/** A delivery row that counts as an alert people could have seen: not one that was skipped or failed. */
export const wasDelivered = (r: { status?: string | null; ok?: boolean }) => (r.status ? r.status !== "skipped" && r.status !== "failed" : r.ok !== false);

/** The inbound source stored on an external incident's evaluation note, or null for a monitor incident. */
export function inboundSourceOf(incident: { evaluationNote?: string | null }): InboundSource | null {
  if (!incident.evaluationNote?.startsWith("inbound:")) return null;
  const source = incident.evaluationNote.slice("inbound:".length);
  return (INBOUND_SOURCES as readonly string[]).includes(source) ? source as InboundSource : null;
}

/** Try failed incident alerts again. Each channel's own delivery row is updated; nothing here throws. */
export async function retryDeliveries(repo: Repo, limit = 10, entitlements: Entitlements = unmetered) {
  const due: DeliveryRetry[] = await repo.claimRetries(limit);
  for (const { delivery } of due) inc("openuptime_delivery_retries_total", 1, { kind: delivery.kind });
  // a phone is pushed once per event, also when several of its retries are due in the same round
  const pushedBy = new Map<string, PushedDevices>();
  for (const { delivery, incident, monitor, channel, inbound } of due) {
    if (isGroupKind(delivery.kind)) {
      if (!channel.enabled) {
        const why = "skipped: channel disabled";
        await repo.finishDelivery(delivery.id, { status: "skipped", error: why, message: why }).catch((e) => log.error("delivery could not be marked skipped", e));
        continue;
      }
      await executeGroupDelivery(repo, delivery, channel, "en", entitlements, true);
      continue;
    }
    const inboundSource = incident && !monitor ? inboundSourceOf(incident) : null;
    if (!incident || (!monitor && !inboundSource)) {
      const why = "skipped: the incident or monitor was removed";
      await repo.finishDelivery(delivery.id, { status: "skipped", error: why, message: why }).catch((e) => log.error("delivery could not be marked skipped", e));
      continue;
    }
    // a repeat or escalation is pointless once someone has taken the incident
    if ((delivery.kind === "incident.reminder" || delivery.kind === "incident.escalated") && (incident.acknowledgedAt || incident.resolvedAt)) {
      const why = incident.resolvedAt ? "skipped: the incident was resolved before this alert could be sent" : "skipped: the incident was acknowledged before this alert could be sent";
      await repo.finishDelivery(delivery.id, { status: "skipped", error: why, message: why }).catch((e) => log.error("delivery could not be marked skipped", e));
      continue;
    }
    // the incident changed while this alert waited for its retry: a "down" for one that has recovered, or a "recovered" for one that was reopened
    if ((delivery.kind === "incident.opened" && incident.resolvedAt) || (delivery.kind === "incident.resolved" && !incident.resolvedAt)) {
      const why = delivery.kind === "incident.opened" ? "skipped: the incident was resolved before this alert could be sent" : "skipped: the incident was reopened before this alert could be sent";
      await repo.finishDelivery(delivery.id, { status: "skipped", error: why, message: why }).catch((e) => log.error("delivery could not be marked skipped", e));
      continue;
    }
    if (inboundSource) {
      // A retry may outlive the occurrence, its source or the original choice of destinations.
      let skip: string | undefined;
      try {
        const integration = inbound
          ? await repo.getInboundIntegration(incident.organizationId, inbound.integrationId, [incident.projectId])
          : null;
        if (!integration?.enabled || integration.revokedAt || !integration.channelIds.includes(channel.id)) {
          skip = "skipped: inbound source or destination no longer active";
        } else if (await repo.projectUnderMaintenance(incident.organizationId, incident.projectId)) {
          skip = "suppressed: maintenance";
        }
      } catch (e) {
        log.error("inbound retry policy lookup failed", { err: e, deliveryId: delivery.id });
        const waiting = !delivery.createdAt || Date.now() - delivery.createdAt.getTime() < ROUTING_WINDOW_SEC * 1000;
        // Preserve any pending authorization marker without charging another provider attempt.
        await repo.finishDelivery(delivery.id, {
          status: "failed", error: delivery.error ?? null, message: "inbound retry policy unavailable",
          retryInSec: waiting ? ROUTING_RETRY_SEC : null, keepAttempts: true,
        }).catch((err) => log.error("could not defer inbound retry", err));
        continue;
      }
      if (skip) {
        await repo.finishDelivery(delivery.id, { status: "skipped", error: skip, message: skip }).catch((e) => log.error("delivery could not be marked skipped", e));
        continue;
      }
    }
    // A reopened incident alerts again as "down again". Which of its down alerts this is follows from the order they were
    // queued in: a later one makes this a stale original, an earlier one makes this the "again".
    let reopened = false;
    if (delivery.kind === "incident.opened" && incident.evaluationNote?.startsWith("reopened")) {
      // A failed lookup loses the "again" wording and cannot suppress a stale original, but the already-claimed row is
      // still sent rather than left behind.
      const opened = (await repo.incidentDeliveries(incident.organizationId, incident.id, null)
        .catch((e) => (log.error(`delivery history lookup failed for incident ${incident.id}`, e), [])))
        .filter((x) => x.kind === "incident.opened" && x.id !== delivery.id);
      if (opened.some((x) => x.channelId === delivery.channelId && x.createdAt > delivery.createdAt && wasDelivered(x))) {
        const why = "skipped: the incident was reopened and alerted again before this alert could be sent";
        await repo.finishDelivery(delivery.id, { status: "skipped", error: why, message: why }).catch((e) => log.error("delivery could not be marked skipped", e));
        continue;
      }
      reopened = opened.some((x) => x.createdAt < delivery.createdAt);
    }
    const retryEvent: Event = inboundSource
      ? {
          kind: delivery.kind === "incident.resolved" ? "incident.resolved" : "incident.opened",
          incident: { id: incident.id, title: incident.title, startedAt: incident.startedAt, resolvedAt: incident.resolvedAt },
          reason: inbound?.summary ?? incident.title,
          monitor: { projectId: incident.projectId, name: inbound?.summary ?? incident.title, target: inbound?.identity ?? "", type: "external" },
          external: {
            source: inboundSource, identity: inbound?.identity ?? "",
            state: delivery.kind === "incident.resolved" ? "resolved" : "firing",
            summary: inbound?.summary ?? incident.title, labels: inbound?.labels ?? {},
          },
        }
      : eventOf(delivery.kind, incident, monitor!, delivery.kind === "incident.escalated" ? incident.escalationLevel : incident.reminderCount, reopened);
    const ev = await withProject(repo, incident.organizationId, retryEvent);
    const eventKey = `${incident.id}:${delivery.kind}:${ev.count ?? 0}`;
    if (!pushedBy.has(eventKey)) pushedBy.set(eventKey, new Map());
    const pendingRouting = delivery.error === ROUTING_UNAVAILABLE;
    const lang = await languageFor(repo, channel).catch((e) => (log.error(`alert language lookup failed for ${channel.name}`, e), "en" as const));
    await execute(repo, delivery, channel, ev, lang, pendingRouting ? entitlements : undefined, pushedBy.get(eventKey), pendingRouting ? delivery.createdAt : undefined);
  }
  return due.length;
}

/** The grouping rules that apply to this event, or null when it is alerted on its own. */
async function projectGrouping(repo: Repo, orgId: string, ev: Event): Promise<{ settings: ProjectAlerting; spec: { key: string; label: string } } | null> {
  if ((ev.kind !== "incident.opened" && ev.kind !== "incident.resolved") || ev.test || !ev.monitor.projectId) return null;
  if (typeof repo.getProjectAlerting !== "function") return null;
  let settings: ProjectAlerting | null;
  try {
    settings = await repo.getProjectAlerting(orgId, ev.monitor.projectId);
  } catch (e) {
    log.error("alert grouping settings lookup failed", { err: e });
    return null;
  }
  if (!settings || settings.groupingMode === "off") return null;
  if (settings.groupingMode === "project") {
    return { settings, spec: { key: "project", label: ev.project?.name ?? "Project" } };
  }
  const tag = settings.groupingTag?.trim();
  if (!tag || !ev.monitor.tags?.includes(tag)) return null;
  return { settings, spec: { key: `tag:${tag}`, label: `#${tag}` } };
}

/**
 * Send one event individually to `channels`: one delivery row per channel, claimed and sent. Switched-off channels get a
 * row that says so. The event already carries its project and workspace names.
 */
async function fanOutIndividual(repo: Repo, orgId: string, ev: Event, channels: AlertChannel[], entitlements: Entitlements, extra: Partial<NewDelivery> = {}) {
  // every lookup below may fail while the alert itself is still deliverable: keep the alert, lose only the decoration
  const fallback = channels.some((c) => c.type === "email" || hasChatTemplate(c))
    ? await orgLang(repo, orgId).catch((e) => (log.error("owner language lookup failed; alerting in English", e), "en" as const))
    : "en";
  const base = { organizationId: orgId, projectId: ev.monitor.projectId ?? null, kind: ev.kind, incidentId: ev.incident.id, monitorName: ev.monitor.name, ...extra };
  const live = channels.filter((c) => c.enabled);
  const off = channels.filter((c) => !c.enabled);
  await repo.logDeliveries(off.map((c) => ({ ...base, channelId: c.id, channelName: c.name, channelType: c.type, ok: false, status: "skipped" as const, error: "skipped: channel disabled", statusMessage: "skipped: channel disabled" })))
    .catch((e) => log.error("disabled-channel deliveries could not be logged; the alerts still go out", e));
  // a phone is pushed once per event, however many push channels reach it
  const pushed: PushedDevices = new Map();
  // Persist the pending authorization before claiming: worker recovery must not bypass the policy.
  // A completed provider attempt replaces this marker; interrupted attempts retain it for safe reevaluation.
  // Without rows nothing can be claimed or retried, so every channel takes the direct-send path below rather than losing the alert.
  const rows = await repo.queueDeliveries(live.map((c) => ({ ...base, channelId: c.id, channelName: c.name, channelType: c.type, ok: false, ...(entitlements.allowAlertChannel ? { error: ROUTING_UNAVAILABLE } : {}) })))
    .catch((e) => {
      log.error("alert deliveries could not be queued; sending without a durable retry", e);
      return [] as Awaited<ReturnType<Repo["queueDeliveries"]>>;
    });
  /**
   * Send a channel that no claimed row owns, because the queue write failed. Authorization and the email allowance still
   * apply; without a row there is no durable retry, so a policy failure here loses this alert.
   */
  const sendWithoutClaim = async (c: AlertChannel, lang: Lang) => {
    try {
      if (entitlements.allowAlertChannel) await authorizeChannel(c, ev, entitlements, new Date());
    } catch (e) {
      if (e instanceof Skipped) {
        await repo.logDeliveries([{ ...base, channelId: c.id, channelName: c.name, channelType: c.type, ok: false, status: "skipped", error: e.message, statusMessage: e.message }]).catch(() => {});
        return;
      }
      log.error("ALERT NOT SENT: routing policy failed and the delivery could not be queued for retry", { err: e, channelId: c.id, channelName: c.name });
      await repo.logDeliveries([{ ...base, channelId: c.id, channelName: c.name, channelType: c.type, ok: false, status: "failed", error: ROUTING_UNAVAILABLE, statusMessage: `failed: ${ROUTING_UNAVAILABLE} (could not be queued for retry)` }]).catch(() => {});
      return;
    }
    // A direct send has no delivery row to meter, so charge the email allowance here; a failed allowance read stays fail-open.
    if (c.type === "email" && (await withinEmails(entitlements, c.organizationId, [c])).skipped) {
      await repo.logDeliveries([{ ...base, channelId: c.id, channelName: c.name, channelType: c.type, ok: false, status: "skipped", error: SKIPPED, statusMessage: SKIPPED }]).catch(() => {});
      return;
    }
    await deliver(c, ev, alertText(ev), lang, repo, pushed).catch((e) => log.error(`alert via ${c.name} failed`, e));
  };
  await Promise.all(
    live.map(async (c) => {
      const lang = await languageFor(repo, c, fallback).catch((e) => (log.error(`alert language lookup failed for ${c.name}`, e), fallback));
      const row = rows.find((r) => r.channelId === c.id);
      if (!row) {
        // no row to claim: send anyway, only the history is missing
        await sendWithoutClaim(c, lang);
        return;
      }
      let claimed: Awaited<ReturnType<Repo["claimDelivery"]>> = null;
      try {
        claimed = await repo.claimDelivery(row.id);
      } catch (e) {
        // The row is already queued, so the stuck-delivery sweep retries it. Sending here would bypass the claim, spend the
        // email allowance a second time, and then leave that row to be sent again.
        log.error("alert delivery could not be claimed; leaving it for the delivery sweep", { err: e, channelId: c.id, channelName: c.name });
        return;
      }
      if (claimed) await execute(repo, claimed, c, ev, lang, entitlements, pushed, entitlements.allowAlertChannel ? claimed.createdAt ?? new Date() : undefined);
    }),
  );
}

/**
 * Queue one delivery per channel, claim each (one conditional UPDATE, so overlapping runs cannot send the same row twice)
 * and send it. Chat channels of a project with grouping enabled aggregate per authorized destination; every other
 * channel and event uses the individual path unchanged.
 */
async function fanOut(repo: Repo, orgId: string, event: Event, channels: AlertChannel[], entitlements: Entitlements, extra: Partial<NewDelivery> = {}) {
  const ev = await withProject(repo, orgId, event);
  const grouping = await projectGrouping(repo, orgId, ev);
  const chat = grouping ? channels.filter((c) => GROUPED_CHANNEL_TYPES.has(c.type)) : [];
  if (!grouping || !chat.length || (ev.kind !== "incident.opened" && ev.kind !== "incident.resolved")) {
    await fanOutIndividual(repo, orgId, ev, channels, entitlements, extra);
    return;
  }
  const rest = channels.filter((c) => !GROUPED_CHANNEL_TYPES.has(c.type));
  const offChat = chat.filter((c) => !c.enabled);
  if (rest.length) await fanOutIndividual(repo, orgId, ev, rest, entitlements, extra);
  if (offChat.length) await fanOutIndividual(repo, orgId, ev, offChat, entitlements, extra);
  const liveChat = chat.filter((c) => c.enabled);
  const groupedKind = ev.kind;
  const base = { organizationId: orgId, projectId: ev.monitor.projectId ?? null, kind: ev.kind, incidentId: ev.incident.id, monitorName: ev.monitor.name, ...extra };
  await Promise.all(liveChat.map(async (c) => {
    const time = new Date();
    // Routing decides whether the destination may receive this incident before it can enter a group.
    if (entitlements.allowAlertChannel) {
      try {
        await authorizeChannel(c, ev, entitlements, time);
      } catch (e) {
        if (e instanceof Skipped) {
          await repo.logDeliveries([{ ...base, channelId: c.id, channelName: c.name, channelType: c.type, ok: false, status: "skipped", error: e.message, statusMessage: e.message }]).catch((err) => log.error("routed skip could not be logged", err));
          return;
        }
        // Policy unavailable: keep the existing per-channel retry behavior rather than aggregating an unauthorized event.
        await fanOutIndividual(repo, orgId, ev, [c], entitlements, extra);
        return;
      }
    }
    if (typeof repo.recordAlertGroupEvent !== "function") {
      await fanOutIndividual(repo, orgId, ev, [c], entitlements, extra);
      return;
    }
    let result: Awaited<ReturnType<Repo["recordAlertGroupEvent"]>>;
    try {
      result = await repo.recordAlertGroupEvent({
        organizationId: orgId, projectId: ev.monitor.projectId!, channelId: c.id,
        groupKey: grouping.spec.key, label: grouping.spec.label,
        incidentId: ev.incident.id, monitorId: ev.monitor.id ?? null,
        monitorName: ev.monitor.name, incidentTitle: ev.incident.title,
        startedAt: ev.incident.startedAt ?? time, kind: groupedKind,
        updateIntervalMin: grouping.settings.groupingUpdateMin,
        repeatIntervalMin: grouping.settings.groupingRepeatMin,
      });
    } catch (e) {
      log.error("alert grouping failed; sending individually", { err: e, channelId: c.id, channelName: c.name });
      await fanOutIndividual(repo, orgId, ev, [c], entitlements, extra);
      return;
    }
    if (result.action === "unmanaged") {
      await fanOutIndividual(repo, orgId, ev, [c], entitlements, extra);
      return;
    }
    if (result.action === "first" && result.queued) {
      let claimed: AlertDelivery | null = null;
      try {
        claimed = await repo.claimDelivery(result.queued.id);
      } catch (e) {
        log.error("alert delivery could not be claimed; leaving it for the delivery sweep", { err: e, channelId: c.id, channelName: c.name });
        return;
      }
      const lang = await languageFor(repo, c).catch((e) => (log.error(`alert language lookup failed for ${c.name}`, e), "en" as const));
      if (claimed) await execute(repo, claimed, c, ev, lang);
    }
  }));
}

/** Fan an event out to every enabled channel in the org. Failures are logged, never thrown. */
export async function dispatchAlert(repo: Repo, orgId: string, ev: Event, channelIds: string[] = [], entitlements: Entitlements = unmetered) {
  const channels = await repo.channelsToAlert(orgId, { channelIds, projectId: ev.monitor.projectId, withDisabled: true })
    .catch((e) => {
      log.error("alert channels could not be loaded; status page subscribers are still notified", e);
      return [] as AlertChannel[];
    });
  await fanOut(repo, orgId, ev, channels, entitlements);
  const base = { organizationId: orgId, projectId: ev.monitor.projectId ?? null, kind: ev.kind, incidentId: ev.incident.id, monitorName: ev.monitor.name };
  const subs = await notifySubscribers(repo, orgId, ev, entitlements).catch(async () => {
    const error = "subscriber notification unavailable";
    log.error(error);
    await repo.logDeliveries([{ ...base, channelId: null, channelName: "Status page subscribers", channelType: "email", ok: false, status: "failed", error, statusMessage: `failed: ${error}` }]).catch(() => log.error("subscriber delivery log failed"));
    return null;
  });
  if (subs && subs.total > 0) {
    const error = subs.failed ? `${subs.failed}/${subs.total} failed: ${subs.error}` : subs.skipped ? `${subs.denied ? "skipped: subscriber access policy or email allowance" : SKIPPED} (${subs.skipped}/${subs.total} not sent)` : null;
    await repo.logDeliveries([{ ...base, channelId: null, channelName: "Status page subscribers", channelType: "email", ok: !error, error, status: !error ? "sent" : subs.failed ? "failed" : "skipped", statusMessage: error && (subs.failed ? `failed: ${error}` : error) }])
      .catch((e) => log.error("subscriber delivery log failed", e));
  }
}

const suppressed = (organizationId: string, ev: Event, why: string): NewDelivery => ({
  organizationId, projectId: ev.monitor.projectId ?? null, kind: ev.kind, incidentId: ev.incident.id, monitorName: ev.monitor.name,
  channelId: null, channelName: "Alerts", channelType: "none", ok: false, status: "skipped", error: why, statusMessage: why,
});

/**
 * Repeat the down alert for incidents nobody has acknowledged. The repo hands each due repeat to exactly one caller and
 * counts it, so a repeat is sent once however many workers run; intervals that were missed collapse into this one.
 */
export async function sendReminders(repo: Repo, entitlements: Entitlements = unmetered, limit = 10) {
  // Monitors under maintenance are not claimed: a suppressed repeat must not use up the incident's repeats, and it goes out
  // after the window if the incident is still unacknowledged.
  const due = await repo.claimReminders(limit, (monitor) => repo.underMaintenance(monitor));
  for (const { incident, monitor, project, number } of due) {
    const ev = eventOf("incident.reminder", incident, monitor, number);
    const all = await repo.channelsToAlert(incident.organizationId, { channelIds: monitor.channelIds, projectId: monitor.projectId, withDisabled: true });
    // push is what repeats are for; email only when the project opted in
    const channels = all.filter((c) => c.type === "push" || c.type === "browser" || (project.reminderEmail && c.type === "email"));
    if (!channels.length) {
      await repo.logDeliveries([suppressed(incident.organizationId, ev, "skipped: no push or browser channel to repeat the alert on")]);
      continue;
    }
    await fanOut(repo, incident.organizationId, ev, channels, entitlements);
  }
  return due.length;
}

/** Tell the next escalation level about an incident that is still unacknowledged. Claimed once, like a reminder. */
export async function sendEscalations(repo: Repo, entitlements: Entitlements = unmetered, limit = 10) {
  const due = await repo.claimEscalations(limit);
  for (const { incident, monitor, step, level } of due) {
    const ev = eventOf("incident.escalated", incident, monitor, level);
    if (await repo.underMaintenance(monitor)) {
      await repo.logDeliveries([suppressed(incident.organizationId, ev, "suppressed: maintenance")]);
      continue;
    }
    const channels = await repo.channelsByIds(incident.organizationId, step.channelIds);
    if (!channels.length) {
      await repo.logDeliveries([suppressed(incident.organizationId, ev, `skipped: escalation level ${level} has no channel left`)]);
      continue;
    }
    await fanOut(repo, incident.organizationId, ev, channels, entitlements);
  }
  return due.length;
}

const groupLink = (incidentId: string) => {
  const base = appUrl();
  return base ? `${base.replace(/\/+$/, "")}/app/incidents/${incidentId}` : "";
};

const groupLines = (members: { incidentId: string; monitorName: string }[]) => {
  const shown = members.slice(0, 20);
  const lines = shown.map((m) => {
    const link = groupLink(m.incidentId);
    return `- ${m.monitorName}${link ? `: ${link}` : ""}`;
  });
  if (members.length > shown.length) lines.push(`- +${members.length - shown.length} more`);
  return lines.join("\n");
};

/** What a summary still says once members were left out of it: a retry has only the incidents the row covered. */
const groupRetryText = (label: string, failing: GroupedIncident[], recovered: GroupedIncident[]) => {
  const names = recovered.map((i) => i.monitorName).join(", ");
  const lines = (list: GroupedIncident[]) => groupLines(list.map((i) => ({ incidentId: i.id, monitorName: i.monitorName })));
  if (!failing.length) return `🟢 ${label}: ${recovered.length} recovered\n${lines(recovered)}`;
  return [`🔴 ${label}: ${failing.length} still failing`, ...(names ? [`Recovered: ${names}`] : []), lines(failing)].join("\n");
};

const groupCovered = (members: { incidentId: string; monitorName: string; incidentTitle: string; monitorId: string | null; active: boolean }[]) =>
  members.map((m) => ({
    id: m.incidentId, monitorName: m.monitorName, title: m.incidentTitle,
    monitorId: m.monitorId, kind: m.active ? "incident.opened" as const : "incident.resolved" as const,
  }));

/** Decide what one due alert group sends and how its clocks move. Pure so concurrency and restarts are tested around it. */
export function planAlertGroupFlush({ group, members, channel, now }: AlertGroupClaim): AlertGroupFlushPlan {
  const active = members.filter((m) => m.active);
  const changed = members.filter((m) => m.active !== m.notifiedActive);
  const additions = members.filter((m) => m.active && !m.notifiedActive);
  // a monitor whose latency incident gave way to an outage has not recovered
  const recoveries = members.filter((m) => !m.active && m.notifiedActive && !(m.monitorId && active.some((a) => a.monitorId === m.monitorId)));
  const repeat = group.repeatIntervalMin;
  const label = group.label || "Project";
  const base = (kind: string, message: string, covered: typeof members): NewDelivery => ({
    organizationId: group.organizationId, projectId: group.projectId, channelId: group.channelId,
    channelName: channel?.name ?? "Removed channel", channelType: channel?.type ?? "slack",
    kind, incidentId: null, monitorName: label, ok: false, groupMessage: message,
    groupedIncidents: groupCovered(covered), error: null, statusMessage: null,
  });
  const skipped = (kind: string, message: string, covered: typeof members, why: string): NewDelivery => ({
    ...base(kind, message, covered), status: "skipped", error: why, statusMessage: why,
  });
  const notifyAll = members.map((m) => ({ id: m.id, notifiedActive: m.active }));
  const repeatAt = () => (repeat ? new Date(now.getTime() + repeat * 60_000) : null);
  const channelMissing = !channel;
  const channelOff = !!channel && !channel.enabled;
  if (!changed.length) {
    if (!active.length) {
      return { deliveries: [], lastSentAt: group.lastSentAt, nextUpdateAt: null, nextRepeatAt: null, close: true, notify: notifyAll.filter((n) => { const m = members.find((x) => x.id === n.id); return m && m.notifiedActive !== n.notifiedActive; }) };
    }
    const repeatDue = !!group.nextRepeatAt && group.nextRepeatAt.getTime() <= now.getTime();
    if (!repeatDue) {
      return { deliveries: [], lastSentAt: group.lastSentAt, nextUpdateAt: null, nextRepeatAt: group.nextRepeatAt && group.nextRepeatAt.getTime() > now.getTime() ? group.nextRepeatAt : repeatAt() };
    }
    const message = `🔴 ${label}: ${active.length} still failing\n${groupLines(active)}`;
    const kind = GROUP_UPDATE_KIND;
    if (channelMissing || channelOff) {
      const why = channelMissing ? "skipped: the channel was removed" : "skipped: channel disabled";
      return {
        deliveries: [], finished: [skipped(kind, message, active, why)], lastSentAt: now, nextUpdateAt: null,
        nextRepeatAt: channelMissing ? null : repeatAt(), close: channelMissing,
      };
    }
    return { deliveries: [base(kind, message, active)], lastSentAt: now, nextUpdateAt: null, nextRepeatAt: repeatAt() };
  }
  if (!active.length) {
    const message = `🟢 ${label}: all incidents recovered\n${groupLines(members)}`;
    const kind = GROUP_RECOVERY_KIND;
    if (channelMissing || channelOff) {
      const why = channelMissing ? "skipped: the channel was removed" : "skipped: channel disabled";
      return { deliveries: [], finished: [skipped(kind, message, members, why)], lastSentAt: now, nextUpdateAt: null, nextRepeatAt: null, close: true, notify: notifyAll };
    }
    return { deliveries: [base(kind, message, members)], lastSentAt: now, nextUpdateAt: null, nextRepeatAt: null, close: true, notify: notifyAll };
  }
  const parts = [`🔴 ${label}: ${active.length} still failing`];
  if (additions.length) parts.push(`New: ${additions.map((m) => m.monitorName).join(", ")}`);
  if (recoveries.length) parts.push(`Recovered: ${recoveries.map((m) => m.monitorName).join(", ")}`);
  parts.push(groupLines(active));
  const message = parts.join("\n");
  const covered = [...active, ...recoveries.filter((r) => !active.some((a) => a.incidentId === r.incidentId))];
  const kind = GROUP_UPDATE_KIND;
  if (channelMissing || channelOff) {
    const why = channelMissing ? "skipped: the channel was removed" : "skipped: channel disabled";
    return {
      deliveries: [], finished: [skipped(kind, message, covered, why)], lastSentAt: now, nextUpdateAt: null,
      nextRepeatAt: channelMissing ? null : repeatAt(), close: channelMissing, notify: notifyAll,
    };
  }
  return { deliveries: [base(kind, message, covered)], lastSentAt: now, nextUpdateAt: null, nextRepeatAt: repeatAt(), notify: notifyAll };
}

/**
 * Flush due grouped chat updates. The repo locks due groups and writes the summary rows and state change in one
 * transaction; this worker then claims and sends each queued summary, leaving failures to the normal retry sweep.
 */
export async function flushAlertGroups(repo: Repo, entitlements: Entitlements = unmetered, limit = 10) {
  if (typeof repo.flushAlertGroups !== "function") return 0;
  let policyError: unknown;
  const queued = await repo.flushAlertGroups(limit, async (claim) => {
    if (!entitlements.allowAlertChannel) return planAlertGroupFlush(claim);
    const mute: string[] = [];
    // A final recovery can name previously recovered members. Authorize them too.
    for (const member of claim.members) {
      try {
        const allowed = await entitlements.allowAlertChannel(claim.group.organizationId, {
          projectId: claim.group.projectId, monitorId: member.monitorId, incidentId: member.incidentId,
          kind: member.active ? "incident.opened" : "incident.resolved", at: claim.now, channelId: claim.group.channelId,
        });
        if (allowed !== true) mute.push(member.id);
      } catch (error) {
        // Leave this destination due. A transient policy failure must not roll back other destinations.
        policyError = error;
        return { deliveries: [], nextUpdateAt: claim.group.nextUpdateAt, nextRepeatAt: claim.group.nextRepeatAt };
      }
    }
    if (!mute.length) return planAlertGroupFlush(claim);
    const plan = planAlertGroupFlush({ ...claim, members: claim.members.filter((m) => !mute.includes(m.id)) });
    plan.mute = mute;
    plan.notify = (plan.notify ?? []).filter((n) => !mute.includes(n.id));
    return plan;
  });
  if (policyError) {
    if (!queued.length) throw policyError;
    log.error("alert group routing policy unavailable", { err: policyError });
  }
  if (!queued.length) return 0;
  const byOrg = new Map<string, string[]>();
  for (const row of queued) {
    if (!row.channelId) continue;
    byOrg.set(row.organizationId, [...new Set([...(byOrg.get(row.organizationId) ?? []), row.channelId])]);
  }
  const channels = new Map<string, AlertChannel>();
  const failedOrgs = new Set<string>();
  await Promise.all([...byOrg].map(async ([orgId, ids]) => {
    try {
      const found = await repo.channelsByIds(orgId, ids);
      for (const c of found) channels.set(`${orgId}:${c.id}`, c);
    } catch (e) {
      failedOrgs.add(orgId);
      log.error("alert group channels lookup failed", { err: e, orgId });
    }
  }));
  for (const row of queued) {
    if (failedOrgs.has(row.organizationId)) continue;
    const channel = row.channelId ? channels.get(`${row.organizationId}:${row.channelId}`) : undefined;
    let claimed: AlertDelivery | null = null;
    try {
      claimed = await repo.claimDelivery(row.id);
    } catch (e) {
      log.error("alert group delivery could not be claimed; leaving it for the delivery sweep", { err: e, channelId: row.channelId });
      continue;
    }
    if (!claimed) continue;
    if (!channel || !channel.enabled) {
      const why = !channel ? "skipped: the channel was removed" : "skipped: channel disabled";
      await repo.finishDelivery(claimed.id, { status: "skipped", error: why, message: why }).catch((e) => log.error("could not record a skipped alert", e));
      continue;
    }
    await executeGroupDelivery(repo, claimed, channel, "en", entitlements);
  }
  return queued.length;
}

/** Housekeeping for deliveries: free rows a dead worker left in `sending`, then the retries that are due. */
export async function sweepDeliveries(repo: Repo) {
  return repo.sweepStuckDeliveries({ stuckSec: STUCK_SEC, maxAttempts: MAX_ATTEMPTS });
}

/**
 * A notification that is not an incident (for example a certificate about to expire). It goes to the same channels as an
 * incident alert, is logged in the delivery log, and is neither retried nor mailed to status page subscribers.
 * `title`, `body`, `badge.label`, `cta` and the row labels are English keys of the mail dictionary, translated per recipient.
 */
export type Notice = {
  /** Logged as the delivery kind, e.g. "ssl.expiring". */
  kind: string;
  monitor: { id?: string; projectId?: string | null; name: string; target: string };
  emoji: string;
  title: string;
  body: string;
  /** Values for the `{placeholders}` of title and body. */
  vars?: Record<string, string>;
  badge: { label: string; tone: "down" | "up" | "warn" | "neutral" };
  rows?: [label: string, value: string][];
  cta: string;
  url: string;
  /** Extra fields of the webhook payload. */
  data?: Record<string, unknown>;
  /** The webhook-id of a durable delivery, so a retried send can be recognised by the receiver. */
  deliveryId?: string;
  /** PagerDuty: an event with the same key resolves the earlier one. `resolves` sends a resolve instead of a trigger. */
  dedup?: string;
  resolves?: boolean;
};

/** Send one notice to one channel; throws when the provider rejects it. */
export async function deliverNotice(c: { type: string; name?: string; config: unknown; organizationId?: string }, n: Notice, lang: Lang = "en", repo?: Repo, pushed?: PushedDevices) {
  const cfg = c.config as Record<string, string | undefined>;
  const text = `${n.emoji} ${tr("en", n.title, n.vars)}. ${tr("en", n.body, n.vars)}`;
  switch (c.type) {
    case "push":
    case "browser": {
      const web = c.type === "browser";
      await deliverToDevices(repo, c.organizationId, pushed, web, (r, devices, orgId) => (web ? sendWebNotice : sendNoticePush)(r, devices, n, orgId));
      break;
    }
    case "slack":
      if (cfg.url) await post(cfg.url, { text });
      break;
    case "lark":
      if (cfg.url) await postLark(cfg.url, text, cfg.secret || undefined);
      break;
    case "webhook":
      if (n.kind === "monitor.changed") {
        // a webhook takes field changes only when it lists the event: receivers built for incidents never get incident: null
        if (!cfg.url) throw new Skipped("skipped: the channel has no webhook URL");
        if (!webhookWants(c.config as Record<string, unknown>, n.kind)) throw new Skipped(`skipped: the channel does not take ${n.kind} alerts`);
        await postWebhook(c.config as Record<string, unknown>, {
          kind: n.kind, status: "up", message: text, incident: null, monitor: n.monitor,
          url: n.url, payload: { kind: n.kind, monitor: n.monitor, ...n.data },
        }, n.deliveryId ?? crypto.randomUUID());
      } else if (n.kind === "monitor.metric" || n.kind === "monitor.metric.recovered") {
        if (!cfg.url) throw new Skipped("skipped: the channel has no webhook URL");
        if (!webhookWants(c.config as Record<string, unknown>, n.kind)) throw new Skipped(`skipped: the channel does not take ${n.kind} alerts`);
        const monitor = { name: n.monitor.name, target: n.monitor.target };
        await postWebhook(c.config as Record<string, unknown>, {
          kind: n.kind, status: n.resolves ? "up" : "degraded", message: text, incident: null, monitor,
          url: n.url, payload: { kind: n.kind, monitor, ...n.data },
        }, n.deliveryId ?? crypto.randomUUID());
      } else if (n.kind === "server.resource" || n.kind === "server.resource.recovered") {
        if (!cfg.url) throw new Skipped("skipped: the channel has no webhook URL");
        if (!webhookWants(c.config as Record<string, unknown>, n.kind)) throw new Skipped(`skipped: the channel does not take ${n.kind} alerts`);
        const monitor = { name: n.monitor.name, target: n.monitor.target };
        await postWebhook(c.config as Record<string, unknown>, {
          kind: n.kind, status: n.resolves ? "up" : "degraded", message: text, incident: null, monitor,
          url: n.url, payload: { kind: n.kind, monitor, ...n.data },
        }, n.deliveryId ?? crypto.randomUUID());
      } else if (cfg.url) await post(cfg.url, { kind: n.kind, monitor: { name: n.monitor.name, target: n.monitor.target }, ...n.data });
      break;
    case "telegram":
      if (cfg.botToken && cfg.chatId) await post(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, { chat_id: cfg.chatId, text });
      break;
    case "pagerduty":
      // a field change is informational: a PagerDuty change event shows on the service timeline and pages no one
      if (cfg.routingKey && n.kind === "monitor.changed")
        await post("https://events.pagerduty.com/v2/change/enqueue", {
          routing_key: cfg.routingKey,
          payload: { summary: cutText(text, 1024), source: n.monitor.target || n.monitor.name, timestamp: new Date().toISOString() },
          links: [{ href: n.url, text: "OpenUptime" }],
        });
      else if (cfg.routingKey)
        await post("https://events.pagerduty.com/v2/enqueue", {
          routing_key: cfg.routingKey,
          event_action: n.resolves ? "resolve" : "trigger",
          dedup_key: n.dedup ?? `${n.kind}:${n.monitor.id ?? n.monitor.name}`,
          payload: { summary: text, source: n.monitor.target || n.monitor.name, severity: "warning" },
        });
      break;
    case "email":
      if (cfg.to) {
        const L = (k: string) => tr(lang, k, n.vars);
        const mail = actionEmail({
          title: L(n.title),
          body: L(n.body),
          badge: { label: tr(lang, n.badge.label), tone: n.badge.tone },
          rows: [[tr(lang, "Monitor"), n.monitor.name], ...(n.monitor.target ? ([[tr(lang, "Target"), n.monitor.target]] as [string, string][]) : []), ...(n.rows ?? []).map(([k, v]) => [tr(lang, k), v] as [string, string])],
          cta: tr(lang, n.cta),
          url: n.url,
          footer: tr(lang, "You get this because {name} is an alert channel in your workspace.", { name: c.name ?? tr(lang, "this email") }),
          footerUrl: { text: tr(lang, "Manage alerting"), url: `${appUrl()}/app/alerting` },
          lang,
        });
        await sendEmail({ to: cfg.to, subject: `${n.emoji} ${L(n.title)} · OpenUptime`, fromName: "OpenUptime Alerts", ...mail });
      }
      break;
    case "discord":
      if (cfg.url) {
        const endpoint = new URL(cfg.url);
        endpoint.searchParams.set("wait", "true");
        await post(endpoint.href, { content: `${cutText(text, 2000 - n.url.length - 1)}\n${n.url}`, allowed_mentions: { parse: [] } });
      }
      break;
    case "teams":
      if (cfg.url) await postTeams(cfg.url, text, n.url);
      break;
    case "ntfy":
      if (cfg.url && cfg.topic) await postGuarded(cfg.url, json({ topic: cfg.topic, message: `${cutBytes(text, 4000 - new TextEncoder().encode(n.url).length - 1)}\n${n.url}`, title: "OpenUptime", priority: Number(cfg.priority || "3") }), cfg.token);
      break;
    case "bark":
      if (cfg.deviceKey) await postGuarded(`${(cfg.url || "https://api.day.app").replace(/\/$/, "")}/push`, json({ device_key: cfg.deviceKey, title: "OpenUptime", body: `${cutText(text, 1000 - n.url.length - 1)}\n${n.url}`, group: "OpenUptime", level: "active" }));
      break;
    case "apprise":
      if (cfg.url) await postGuarded(cfg.url, json({ title: "OpenUptime", body: `${cutText(text, 4000 - n.url.length - 1)}\n${n.url}`, type: n.badge.tone === "up" ? "success" : n.badge.tone === "down" ? "failure" : n.badge.tone === "warn" ? "warning" : "info", ...(cfg.tag ? { tag: cfg.tag } : {}) }), cfg.token);
      break;
    default:
      throw new Error(`Unsupported notice channel: ${c.type}`);
  }
}

async function deliverToDevices(repo: Repo | undefined, orgId: string | undefined, pushed: PushedDevices | undefined, web: boolean, send: (repo: Repo, devices: PushDevice[], orgId: string) => Promise<void>) {
  // devices belong to people: every member of the workspace who registered one is reached, each in their own language
  if (!repo || !orgId) throw new Error(`${web ? "Browser" : "Push"} channel has no workspace to look devices up in`);
  const devices = (await repo.pushDevicesForOrganization(orgId)).filter((d) => isWebDevice(d) === web);
  if (!devices.length) throw new Skipped(web ? "skipped: no browser has turned on notifications" : "skipped: no phone has registered for push alerts");
  // devices another channel of the same kind is already handling are claimed by it; they are taken over only if that push fails
  const mine = pushed ? devices.filter((d) => !pushed.has(d.id)) : devices;
  const theirs = pushed ? devices.filter((d) => pushed.has(d.id)).map((d) => ({ d, done: pushed.get(d.id)! })) : [];
  let settle: (ok: boolean) => void = () => {};
  const mineDone = new Promise<boolean>((r) => { settle = r; });
  mine.forEach((d) => pushed?.set(d.id, mineDone));
  try {
    if (mine.length) await send(repo, mine, orgId);
    settle(true);
  } catch (e) {
    mine.forEach((d) => pushed?.delete(d.id));
    settle(false);
    throw e;
  }
  const retake = [];
  for (const { d, done } of theirs) if (!(await done)) retake.push(d);
  if (!mine.length && !retake.length) throw new Skipped(`skipped: every ${web ? "browser" : "phone"} was already notified through another channel`);
  if (retake.length) await send(repo, retake, orgId);
}

/** POSTs to a user-chosen server without following redirects; errors name the host only, never the response. */
async function postGuarded(url: string, init: RequestInit & { headers?: Record<string, string> }, token?: string) {
  let res: Response;
  try {
    res = (await guardedFetch(url, { ...init, headers: { ...init.headers, ...(token ? { authorization: `Bearer ${token}` } : {}) } }, { follow: false })).res;
  } catch (e) {
    throw new Error((e as Error).name === "TimeoutError" ? `${hostOf(url)} timed out` : `Could not reach ${hostOf(url)}`);
  }
  await res.body?.cancel().catch(() => {});
  if (!res.ok) throw new Error(`${hostOf(url)} responded HTTP ${res.status}`);
}

/** The text cut to `budget` UTF-8 bytes (what ntfy counts), on a character boundary, with an ellipsis. */
const cutBytes = (text: string, budget: number) => {
  let content = "";
  let bytes = 0;
  for (const character of text) {
    const size = new TextEncoder().encode(character).length;
    if (bytes + size > budget) return `${content}…`;
    content += character;
    bytes += size;
  }
  return content;
};

/** Microsoft Teams: one Adaptive Card whose text is escaped, since TextBlock renders Markdown. */
async function postTeams(url: string, text: string, link: string) {
  try {
    await post(url, { type: "message", attachments: [{
      contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null,
      content: { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.2",
        body: [{ type: "TextBlock", text: link ? `${teamsText(text, TEAMS_LIMIT - teamsText(link).length - 1)}\n${teamsText(link)}` : teamsText(text), wrap: true }], msteams: { width: "Full" } },
    }] });
  } catch (e) {
    // The Workflow trigger must allow "Anyone"; a tenant/user-authenticated trigger answers 401 or 403 to us.
    if (/HTTP (401|403)\b/.test((e as Error).message)) throw new Error(`${(e as Error).message} (the Teams Workflow must be triggerable by “Anyone”; authenticated triggers are not supported)`);
    throw e;
  }
}

/** Send one alert to one channel; throws when the provider rejects it. */
export async function deliver(c: { type: string; name?: string; config: unknown; organizationId?: string }, ev: Event, text: string, lang: Lang = "en", repo?: Repo, pushed?: PushedDevices) {
  const L = (k: string, v?: Record<string, string>) => tr(lang, k, v);
  // a repeat or an escalation reads like the down alert
  const opened = ev.kind !== "incident.resolved";
  const cfg = c.config as Record<string, string | undefined>;
  const need = (v: unknown, what: string) => { if (!v) throw new Skipped(`skipped: the channel has no ${what}`); };
  // chat messages end with a link to the incident, as the email's button does; a test alert has no incident to open,
  // and without a configured web origin there is no address to give. Where a message is shortened to fit, the text is
  // cut and the link kept whole.
  const link = !ev.test && !ev.grouped && appUrl() ? `${appUrl().replace(/\/+$/, "")}/app/incidents/${ev.incident.id}` : "";
  const linked = (body: string) => (link ? `${body}\n${link}` : body);
  const room = (limit: number) => limit - (link ? link.length + 1 : 0);
  // slow responses and schema drift are warnings, not outages
  const warning = !!(ev.slow || ev.schemaDrift);
  // Custom wording applies to opening and recovery messages of one incident only; tests, grouped summaries and every other event use the built-in renderer.
  const chatTemplates = c.type === "slack" || c.type === "lark" ? readChatTemplates(c.config) : {};
  const templated = !ev.test && !ev.grouped;
  const chatTemplate = templated && ev.kind === "incident.opened" ? chatTemplates.opened : templated && ev.kind === "incident.resolved" ? chatTemplates.resolved : undefined;
  const chatText = (type: ChatChannelType) => renderChatAlert({ type, template: chatTemplate, builtin: text, ev, lang, link });
  /** POSTs to a user-chosen server without following redirects; errors name the host only, never the response. */
  const postGuarded = async (url: string, init: RequestInit & { headers?: Record<string, string> }, token?: string) => {
    let res: Response;
    try {
      res = (await guardedFetch(url, { ...init, headers: { ...init.headers, ...(token ? { authorization: `Bearer ${token}` } : {}) } }, { follow: false })).res;
    } catch (e) {
      throw new Error((e as Error).name === "TimeoutError" ? `${hostOf(url)} timed out` : `Could not reach ${hostOf(url)}`);
    }
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`${hostOf(url)} responded HTTP ${res.status}`);
  };
  switch (c.type) {
    case "slack":
      need(cfg.url, "webhook URL");
      await post(cfg.url!, { text: chatText("slack") });
      break;
    case "discord": {
      need(cfg.url, "webhook URL");
      const endpoint = new URL(cfg.url!);
      // Wait for Discord to confirm creation, instead of accepting a fire-and-forget response.
      endpoint.searchParams.set("wait", "true");
      // Discord refuses a message over 2000 characters
      await post(endpoint.href, { content: linked(cutText(text, room(2000))), allowed_mentions: { parse: [] } });
      break;
    }
    case "teams": {
      need(cfg.url, "webhook URL");
      // Workflow webhooks accept the Adaptive Card message envelope. TextBlock text is rendered as Markdown, so
      // monitor names and URLs are escaped and cannot format the message or inject links.
      try {
        await post(cfg.url!, { type: "message", attachments: [{
          contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null,
          content: { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.2",
            body: [{ type: "TextBlock", text: link ? `${teamsText(text, TEAMS_LIMIT - teamsText(link).length - 1)}\n${teamsText(link)}` : teamsText(text), wrap: true }], msteams: { width: "Full" } },
        }] });
      } catch (e) {
        // The Workflow trigger must allow "Anyone"; a tenant/user-authenticated trigger answers 401 or 403 to us.
        if (/HTTP (401|403)\b/.test((e as Error).message)) throw new Error(`${(e as Error).message} (the Teams Workflow must be triggerable by “Anyone”; authenticated triggers are not supported)`);
        throw e;
      }
      break;
    }
    case "ntfy": {
      need(cfg.url && cfg.topic, "server URL or topic");
      // Keep the UTF-8 message under ntfy's default 4096-byte limit, without creating an attachment.
      const budget = 4000 - (link ? new TextEncoder().encode(link).length + 1 : 0);
      let content = "";
      let bytes = 0;
      for (const character of text) {
        const size = new TextEncoder().encode(character).length;
        if (bytes + size > budget) { content += "…"; break; }
        content += character; bytes += size;
      }
      content = linked(content);
      await postGuarded(cfg.url!, json({ topic: cfg.topic, message: content, title: "OpenUptime", priority: Number(cfg.priority || "3") }), cfg.token);
      break;
    }
    case "bark": {
      need(cfg.deviceKey, "device key");
      const server = cfg.url || "https://api.day.app";
      // Bark's own URL scheme caps a push at a few KB; a time-sensitive level breaks through Focus modes, so only outages get it.
      await postGuarded(`${server.replace(/\/$/, "")}/push`, json({ device_key: cfg.deviceKey, title: "OpenUptime", body: linked(cutText(text, room(1000))), group: "OpenUptime", level: opened && !warning ? "timeSensitive" : "active" }));
      break;
    }
    case "apprise": {
      need(cfg.url, "Apprise API URL");
      // Apprise's notification types colour the message on the services that support it.
      const type = !opened ? "success" : warning ? "warning" : "failure";
      await postGuarded(cfg.url!, json({ title: "OpenUptime", body: linked(cutText(text, room(4000))), type, ...(cfg.tag ? { tag: cfg.tag } : {}) }), cfg.token);
      break;
    }
    case "lark":
      need(cfg.url, "webhook URL");
      await postLark(cfg.url!, chatText("lark"), cfg.secret || undefined);
      break;
    case "webhook": {
      need(cfg.url, "webhook URL");
      if (!ev.test && !webhookWants(c.config as Record<string, unknown>, ev.kind)) throw new Skipped(`skipped: the channel does not take ${ev.kind} alerts`);
      const payload = { kind: ev.kind, ...(ev.count ? { count: ev.count } : {}), incident: withoutDiagnostics(ev.incident), monitor: { name: ev.monitor.name, target: ev.monitor.target }, ...(ev.project ? { project: ev.project } : {}), ...(ev.slow ? { slow: true } : {}), ...(ev.schemaDrift ? { schemaDrift: true } : {}), ...(ev.reopened ? { reopened: true } : {}), ...(ev.external ? { external: ev.external } : {}) };
      const alert: WebhookAlert = { kind: ev.kind, status: !opened ? "up" : warning ? "degraded" : "down", message: text, incident: withoutDiagnostics(ev.incident), monitor: ev.monitor, project: ev.project, url: link, payload };
      // a delivery that was not queued (a channel test, or a log that could not be written) gets an id of its own
      await postWebhook(c.config as Record<string, unknown>, alert, ev.deliveryId ?? crypto.randomUUID());
      break;
    }
    case "telegram":
      need(cfg.botToken && cfg.chatId, "bot token or chat id");
      // Telegram refuses a message over 4096 characters
      await post(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, { chat_id: cfg.chatId, text: linked(cutText(text, room(4096))) });
      break;
    case "pagerduty":
      need(cfg.routingKey, "routing key");
      await post("https://events.pagerduty.com/v2/enqueue", {
          routing_key: cfg.routingKey,
          event_action: opened ? "trigger" : "resolve",
          dedup_key: ev.incident.id,
          payload: { summary: text, source: ev.monitor.target || ev.monitor.name, severity: ev.schemaDrift ? "warning" : "critical" },
        });
      break;
    case "push":
    case "browser": {
      // devices belong to people: every member of the workspace who registered one is reached, each in their own language.
      // The phone channel reaches phones (APNs) and the browser channel reaches browsers (Web Push), never the other kind.
      const web = c.type === "browser";
      if (!repo || !c.organizationId) throw new Error(`${web ? "Browser" : "Push"} channel has no workspace to look devices up in`);
      const orgId = c.organizationId;
      const devices = (await repo.pushDevicesForOrganization(orgId)).filter((d) => isWebDevice(d) === web);
      if (!devices.length) throw new Skipped(web ? "skipped: no browser has turned on notifications" : "skipped: no phone has registered for push alerts");
      const send = (list: PushDevice[]) => (web ? sendWebPush : sendPush)(repo, list, ev, orgId);
      // devices another channel of the same kind is already handling are claimed by it; they are taken over only if that push fails
      const mine = pushed ? devices.filter((d) => !pushed.has(d.id)) : devices;
      const theirs = pushed ? devices.filter((d) => pushed.has(d.id)).map((d) => ({ d, done: pushed.get(d.id)! })) : [];
      let settle: (ok: boolean) => void = () => {};
      const mineDone = new Promise<boolean>((r) => { settle = r; });
      mine.forEach((d) => pushed?.set(d.id, mineDone));
      try {
        if (mine.length) await send(mine);
        settle(true);
      } catch (e) {
        mine.forEach((d) => pushed?.delete(d.id));
        settle(false);
        throw e;
      }
      const retake = [];
      for (const { d, done } of theirs) if (!(await done)) retake.push(d);
      if (!mine.length && !retake.length) throw new Skipped(`skipped: every ${web ? "browser" : "phone"} was already notified through another channel`);
      if (retake.length) await send(retake);
      break;
    }
    case "email":
      need(cfg.to, "email address");
      if (cfg.to) {
        if (ev.test) {
          const t = actionEmail({
            title: L("Your channel is connected"),
            body: L("This is a test alert from OpenUptime. When a monitor goes down or recovers, you'll get a message like this one at this address."),
            badge: { label: L("Test"), tone: "neutral" },
            cta: L("Open alerting"),
            url: `${appUrl()}/app/alerting`,
            lang,
          });
          await sendEmail({ to: cfg.to, subject: L("Test alert from OpenUptime"), fromName: "OpenUptime Alerts", ...t });
          break;
        }
        const started = ev.incident.startedAt;
        const rows: [string, string][] = ev.external
          ? [[L("Source"), sourceLabel(ev.external.source)], [L("Alert"), ev.external.summary]]
          : [[L("Monitor"), ev.monitor.name]];
        if (ev.workspace) rows.push([L("Workspace"), ev.workspace.name]);
        if (ev.project && ev.multiProject) rows.push([L("Project"), ev.project.name]);
        if (!ev.external && ev.monitor.target) rows.push([L("Target"), ev.monitor.target]);
        if (started) rows.push([L("Started"), utc(started)]);
        if (opened && ev.reason && !ev.external) rows.push([L("Error"), ev.reason]);
        if (!opened && started && ev.incident.resolvedAt) {
          rows.push([L(ev.monitor.type === "domain" || ev.schemaDrift ? "Time needing attention" : "Downtime"), duration(ev.incident.resolvedAt.getTime() - started.getTime(), lang)]);
          rows.push([L("Resolved"), utc(ev.incident.resolvedAt)]);
        }
        const still = ev.kind === "incident.reminder" || ev.kind === "incident.escalated";
        const heading = ev.schemaDrift ? schemaHeading(opened) : ev.monitor.type === "domain" ? domainHeading(ev, opened) : ev.external ? (opened ? "{name} is firing" : "{name} has recovered") : still ? (ev.slow ? "{name} is still responding slowly" : "{name} is still down") : opened ? (ev.slow ? "{name} is responding slowly" : "{name} is down") : "{name} has recovered";
        const intro = ev.schemaDrift ? L(opened ? "Tool schemas changed while the MCP server remains reachable." : "Tool schema monitoring no longer reports a degraded state.") : ev.external
          ? L(opened ? "An external alert source reported this alert as firing." : "An external alert source reported this alert as resolved.")
          : ev.kind === "incident.reminder"
            ? L("Nobody has acknowledged this incident yet. This is reminder {n} of {max}.", { n: String(ev.count ?? 1), max: String(MAX_REMINDERS) })
            : ev.kind === "incident.escalated"
              ? L("Nobody acknowledged this incident in time, so it was escalated to this channel.")
              : L(opened ? (ev.slow ? "The monitor responded slower than its threshold on several checks in a row, so an incident was opened." : "The monitor failed its consecutive checks, so an incident was opened.") : "Checks are passing again and the incident is resolved.");
        const mail = actionEmail({
          title: L(heading, { name: ev.monitor.name }),
          body: intro,
          badge: ev.schemaDrift ? { label: L(opened ? "Schema changed" : "Schema alert cleared"), tone: opened ? "warn" : "up" } : ev.monitor.type === "domain" ? { label: L(opened ? "Domain attention" : "Verified"), tone: opened ? "warn" : "up" } : opened ? (ev.slow ? { label: L("Slow"), tone: "warn" } : { label: L("Down"), tone: "down" }) : { label: L("Recovered"), tone: "up" },
          rows,
          cta: L("View incident"),
          url: `${appUrl()}/app/incidents/${ev.incident.id}`,
          footer: L("You get this because {name} is an alert channel in your workspace.", { name: c.name ?? L("this email") }),
          footerUrl: { text: L("Manage alerting"), url: `${appUrl()}/app/alerting` },
          lang,
        });
        await sendEmail({ to: cfg.to, subject: `${tag(ev)}${opened ? (ev.slow || ev.schemaDrift ? "🟡" : "🔴") : "🟢"} ${L(heading, { name: ev.monitor.name })} · OpenUptime`, fromName: "OpenUptime Alerts", ...mail });
      }
      break;
  }
}

/** A page that hides the OpenUptime brand also sends its mail under its own name, when the plan allows it. */
const mayHideBranding = async (entitlements: Entitlements, orgId: string) => (await entitlements.plan(orgId))?.hideBranding !== false;

async function mailSubscribers(
  subs: SubscriberTarget[],
  allowHide: boolean,
  o: { subject: (pageTitle: string, lang: Lang) => string; title: (lang: Lang) => string; body: (lang: Lang) => string; badge: (lang: Lang) => { label: string; tone: "down" | "up" | "warn" | "neutral" } },
) {
  const results = await Promise.allSettled(
    subs.map((s) => {
      const lang: Lang = isLang(s.locale) ? s.locale : "en";
      const white = allowHide && s.hideBranding;
      const mail = actionEmail({
        title: o.title(lang),
        body: `${s.title}\n\n${o.body(lang)}`,
        badge: o.badge(lang),
        cta: tr(lang, "View status page"),
        url: `${appUrl()}/status/${s.slug}`,
        footer: tr(lang, "You receive this because you subscribed to updates from {title}.", { title: s.title }),
        footerUrl: { text: tr(lang, "Unsubscribe"), url: `${appUrl()}/api/public/status/_/unsubscribe?token=${s.token}` },
        lang,
        brand: white ? s.title : undefined,
      });
      // one-click unsubscribe (RFC 8058): mail clients show their own button and POST to this address
      const unsubscribe = `${appUrl()}/api/public/status/_/unsubscribe?token=${s.token}`;
      return sendEmail({ to: s.email, subject: o.subject(s.title, lang), fromName: white ? s.title : `${s.title} via OpenUptime`, headers: { "List-Unsubscribe": `<${unsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }, ...mail });
    }),
  );
  results.forEach((r, i) => r.status === "rejected" && log.error(`subscriber email to ${subs[i].email} failed`, r.reason));
  const bad = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  return { total: subs.length, failed: results.filter((r) => r.status === "rejected").length, error: bad ? reason(bad.reason) : "" };
}

async function notifySubscribers(repo: Repo, orgId: string, ev: Event, entitlements: Entitlements) {
  if (!ev.monitor.id) return null;
  const all = await repo.subscribersFor(orgId, ev.monitor.id);
  let allowance: Awaited<ReturnType<typeof subscriberAllowance>>;
  try { allowance = await subscriberAllowance(entitlements, orgId, all); }
  catch {
    log.error("subscriber policy unavailable");
    return { total: all.length, failed: all.length, error: "subscriber policy unavailable", skipped: 0, denied: 0 };
  }
  const { send: subs, skipped, denied } = allowance;
  const opened = ev.kind === "incident.opened";
  const head = (lang: Lang) => `${opened ? (ev.slow ? "🟡" : "🔴") : "🟢"} ${tr(lang, ev.monitor.type === "domain" ? domainHeading(ev, opened) : opened ? (ev.slow ? "{name} is responding slowly" : "{name} is down") : "{name} has recovered", { name: ev.monitor.name })}`;
  const sent = await mailSubscribers(subs, await mayHideBranding(entitlements, orgId), {
    subject: (p, lang) => `[${p}] ${head(lang)}`,
    title: head,
    body: () => ev.monitor.type === "domain" ? ev.reason ?? ev.monitor.domainExpiry?.error ?? ev.monitor.name : ev.monitor.name,
    badge: (lang) => ev.monitor.type === "domain" ? { label: tr(lang, opened ? "Domain attention" : "Verified"), tone: opened ? "warn" : "up" } : (opened ? (ev.slow ? { label: tr(lang, "Slow"), tone: "warn" } : { label: tr(lang, "Down"), tone: "down" }) : { label: tr(lang, "Recovered"), tone: "up" }),
  });
  return { ...sent, total: all.length, skipped, denied };
}

/** A manual incident update (investigating → identified → … → resolved) goes to the same subscribers. */
export async function notifyIncidentUpdate(
  repo: Repo,
  inc: { organizationId: string; monitorId: string | null; projectId: string; auto?: boolean; title: string },
  update: { status: string; body: string },
  entitlements: Entitlements = unmetered,
) {
  // an automatic incident whose monitor was deleted is on no status page, so nobody subscribed to it
  if (!inc.monitorId && inc.auto) return;
  let subs: SubscriberTarget[];
  try {
    ({ send: subs } = await subscriberAllowance(entitlements, inc.organizationId, await repo.subscribersFor(inc.organizationId, inc.monitorId, inc.projectId)));
  } catch {
    // The update is already saved. Fail closed without turning a notification outage into a retry of the update.
    log.error("incident update subscriber policy unavailable");
    return;
  }
  const label = (lang: Lang) => tr(lang, update.status === "resolved" ? "Resolved" : update.status[0].toUpperCase() + update.status.slice(1));
  await mailSubscribers(subs, await mayHideBranding(entitlements, inc.organizationId), {
    subject: (p, lang) => `[${p}] ${label(lang)}: ${inc.title}`,
    title: (lang) => `${label(lang)}: ${inc.title}`,
    body: () => update.body,
    badge: (lang) => ({ label: label(lang), tone: update.status === "resolved" ? "up" : update.status === "investigating" ? "down" : "warn" }),
  }).catch((e) => log.error("incident update notify failed", e));
}

/** How many times a reminder whose every mail failed is handed back before it is given up on. */
const REMINDER_ATTEMPTS = 3;

/**
 * Reminds the confirmed subscribers of a page shortly before one of its maintenance windows starts. Each window is claimed
 * once per page before anything is sent, so overlapping ticks never send twice. The claim stays when the plan's email
 * allowance leaves nobody to mail, and when at least one mail went out. It is given back only when every mail failed, and
 * only for the first few attempts, so a broken mail setup does not retry for ever.
 */
export async function sendMaintenanceReminders(repo: Repo, entitlements: Entitlements = unmetered) {
  for (const r of await repo.claimMaintenanceReminders(20)) {
    let subs: SubscriberTarget[];
    try {
      ({ send: subs } = await subscriberAllowance(entitlements, r.page.organizationId, r.subscribers));
    } catch {
      // A temporary policy outage is not a denial. Send nothing, return this claim within the same bounded
      // retry budget as mail failures, and continue so one page cannot strand the rest of the claimed batch.
      log.error("maintenance subscriber policy unavailable");
      const retry = await repo.withinLimit(`maint-reminder:${r.window.id}:${r.page.id}`, REMINDER_ATTEMPTS, 24 * 3600).catch(() => false);
      if (retry) await repo.releaseMaintenanceReminder(r.window.id, r.page.id).catch((e) => log.error("maintenance reminder release failed", e));
      continue;
    }
    // the plan allows no more mail: nothing to send and nothing to retry, so the claim stays
    if (!subs.length) continue;
    const sent = await mailSubscribers(subs, await mayHideBranding(entitlements, r.page.organizationId), {
      subject: (p, lang) => `[${p}] ${tr(lang, "Scheduled maintenance: {name}", { name: r.window.name })}`,
      title: (lang) => tr(lang, "Scheduled maintenance: {name}", { name: r.window.name }),
      body: (lang) => `${tr(lang, "Scheduled maintenance for {title} starts soon. Checks keep running, but alerts are paused while it lasts.", { title: r.page.title })}\n\n${tr(lang, "Starts")}: ${utc(r.window.startsAt)}\n${tr(lang, "Ends")}: ${utc(r.window.endsAt)}`,
      badge: (lang) => ({ label: tr(lang, "Scheduled"), tone: "neutral" }),
    }).catch((e) => { log.error("maintenance reminder failed", e); return null; });
    if (sent && sent.failed < sent.total) continue;
    // every mail failed: hand the claim back for another try, up to REMINDER_ATTEMPTS times
    const retry = await repo.withinLimit(`maint-reminder:${r.window.id}:${r.page.id}`, REMINDER_ATTEMPTS, 24 * 3600).catch(() => false);
    if (retry) await repo.releaseMaintenanceReminder(r.window.id, r.page.id).catch((e) => log.error("maintenance reminder release failed", e));
  }
}

/** Stable subscriber identity in the MCP outbox; never persist email addresses or unsubscribe tokens there. */
export async function mcpSubscriberRecipient(token: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return "subscriber:" + [...new Uint8Array(hash)].map(value => value.toString(16).padStart(2, "0")).join("");
}

/** One already-leased durable task. Throws on transient errors so the task remains retriable. */
export async function deliverMcpAlertTask(repo: Repo, task: DurableAlertTask, entitlements: Entitlements, pushed: PushedDevices = new Map()) {
  if (task.event.kind === "monitor.metric" || task.event.kind === "monitor.metric.recovered") {
    if (!task.channelId) throw new Skipped("skipped: metric alerts only notify workspace channels");
    const channels = await repo.channelsToAlert(task.organizationId, { channelIds: [task.channelId], projectId: task.event.monitor.projectId, withDisabled: true });
    const channel = channels.find(channel => channel.id === task.channelId);
    if (!channel?.enabled) throw new Skipped("skipped: channel removed or disabled");
    if (entitlements.allowAlertChannel && await entitlements.allowAlertChannel(task.organizationId, {
      projectId: task.event.monitor.projectId, monitorId: task.monitorId, incidentId: null,
      kind: task.event.kind, at: task.createdAt, channelId: channel.id,
    }) !== true) throw new Skipped("skipped: not selected by alert routing policy");
    if (channel.type === "email") {
      if (task.quotaDecision === "denied") throw new Skipped(SKIPPED);
      if (task.quotaDecision !== "granted") {
        if (!(await repo.markMcpAlertQuota(task.id, task.leaseToken))) throw new Error("Alert lease lost");
        const decision = (await withinEmails(entitlements, task.organizationId, [task])).skipped ? "denied" : "granted";
        if (!(await repo.settleMcpAlertQuota(task.id, task.leaseToken, decision))) throw new Error("Quota decision not persisted");
        if (decision === "denied") throw new Skipped(SKIPPED);
      }
    }
    if (!(await repo.renewMcpAlertLease(task.id, task.leaseToken))) throw new Error("Alert lease lost");
    const { metricAlertNotice } = await import("./monitor-metrics");
    const lang = await languageFor(repo, channel);
    await deliverNotice(channel, metricAlertNotice(task.event, task.id), lang, repo, pushed);
    return;
  }
  if (task.event.kind === "monitor.changed") {
    if (!task.channelId) throw new Skipped("skipped: field changes only notify workspace channels");
    const channels = await repo.channelsToAlert(task.organizationId, { channelIds: [task.channelId], projectId: task.event.monitor.projectId, withDisabled: true });
    const channel = channels.find(channel => channel.id === task.channelId);
    if (!channel?.enabled) throw new Skipped("skipped: channel removed or disabled");
    if (entitlements.allowAlertChannel && await entitlements.allowAlertChannel(task.organizationId, {
      projectId: task.event.monitor.projectId, monitorId: task.monitorId, incidentId: null,
      kind: "monitor.changed", at: task.createdAt, channelId: channel.id,
    }) !== true) throw new Skipped("skipped: not selected by alert routing policy");
    if (channel.type === "email") {
      if (task.quotaDecision === "denied") throw new Skipped(SKIPPED);
      if (task.quotaDecision !== "granted") {
        if (!(await repo.markMcpAlertQuota(task.id, task.leaseToken))) throw new Error("Alert lease lost");
        const decision = (await withinEmails(entitlements, task.organizationId, [task])).skipped ? "denied" : "granted";
        if (!(await repo.settleMcpAlertQuota(task.id, task.leaseToken, decision))) throw new Error("Quota decision not persisted");
        if (decision === "denied") throw new Skipped(SKIPPED);
      }
    }
    if (!(await repo.renewMcpAlertLease(task.id, task.leaseToken))) throw new Error("Alert lease lost");
    const { fieldChangeNotice } = await import("./field-change-alerts");
    const lang = await languageFor(repo, channel);
    await deliverNotice(channel, fieldChangeNotice(task.event, task.id, lang), lang, repo, pushed);
    return;
  }
  const incidentEvent = task.event as McpAlertEvent;
  const current = await repo.incidentDetail(task.organizationId, incidentEvent.incident.id, null);
  if (!current) throw new Skipped("skipped: incident removed");
  if ((incidentEvent.kind === "incident.opened" && current.incident.resolvedAt) || (incidentEvent.kind === "incident.resolved" && !current.incident.resolvedAt)) throw new Skipped("skipped: incident changed before delivery");
  const ev = await withProject(repo, task.organizationId, { ...incidentEvent, incident: {
    ...incidentEvent.incident,
    startedAt: incidentEvent.incident.startedAt ? new Date(incidentEvent.incident.startedAt) : undefined,
    resolvedAt: incidentEvent.incident.resolvedAt ? new Date(incidentEvent.incident.resolvedAt) : null,
  } });
  const meter = async () => {
    if (task.quotaDecision === "denied") throw new Skipped(SKIPPED);
    if (task.quotaDecision === "granted") return;
    if (!(await repo.markMcpAlertQuota(task.id, task.leaseToken))) throw new Error("MCP alert lease lost");
    const decision = (await withinEmails(entitlements, task.organizationId, [task])).skipped ? "denied" : "granted";
    // An attempt checkpoint is not permission. Interrupted/unknown decisions are checked again.
    // A ledger without idempotency keys may debit twice if it charged immediately before this write was lost.
    if (!(await repo.settleMcpAlertQuota(task.id, task.leaseToken, decision))) throw new Error("MCP quota decision not persisted");
    if (decision === "denied") throw new Skipped(SKIPPED);
  };
  if (task.channelId) {
    const channels = await repo.channelsToAlert(task.organizationId, { channelIds: [task.channelId], projectId: ev.monitor.projectId, withDisabled: true });
    const channel = channels.find(channel => channel.id === task.channelId);
    if (!channel?.enabled) throw new Skipped("skipped: channel removed or disabled");
    if (entitlements.allowAlertChannel) await authorizeChannel(channel, ev, entitlements, task.createdAt);
    if (channel.type === "email") await meter();
    const lang = await languageFor(repo, channel);
    if (!(await repo.renewMcpAlertLease(task.id, task.leaseToken))) throw new Error("MCP alert lease lost");
    await deliver(channel, { ...ev, deliveryId: task.id }, alertText(ev), lang, repo, pushed);
    return;
  }
  const subscribers = await repo.subscribersFor(task.organizationId, task.monitorId);
  let selected: SubscriberTarget | undefined;
  for (const subscriber of subscribers) if (await mcpSubscriberRecipient(subscriber.token) === task.recipient) { selected = subscriber; break; }
  if (!selected) throw new Skipped("skipped: subscription removed or no longer eligible");
  if (entitlements.canNotifySubscriber && await entitlements.canNotifySubscriber(task.organizationId, selected) !== true) throw new Skipped("skipped: subscriber policy denied");
  await meter();
  const opened = ev.kind !== "incident.resolved";
  const head = (lang: Lang) => tr(lang, ev.schemaDrift ? schemaHeading(opened) : opened ? "{name} is down" : "{name} has recovered", { name: ev.monitor.name });
  const hideBranding = await mayHideBranding(entitlements, task.organizationId);
  if (!(await repo.renewMcpAlertLease(task.id, task.leaseToken))) throw new Error("MCP alert lease lost");
  const sent = await mailSubscribers([selected], hideBranding, {
    subject: (page, lang) => `[${page}] ${head(lang)}`, title: head,
    body: () => ev.reason ?? ev.monitor.name,
    badge: lang => ({ label: tr(lang, ev.schemaDrift ? opened ? "Schema changed" : "Schema alert cleared" : opened ? "Down" : "Recovered"), tone: opened ? ev.schemaDrift ? "warn" : "down" : "up" }),
  });
  if (sent.failed) throw new Error("MCP subscriber delivery failed");
}
