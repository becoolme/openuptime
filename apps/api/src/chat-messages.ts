import { z } from "zod";
import { tr, type Lang } from "./mail-i18n";

/**
 * Custom opening and recovery messages for Slack and Lark / Feishu chat channels. The same renderer builds the live
 * preview and the message that is actually delivered. Only plain text is interpolated; values are escaped so data
 * such as a monitor name cannot inject mentions, and the incident link is always kept whole.
 */

export type ChatChannelType = "slack" | "lark";
export type ChatTemplates = { opened?: string; resolved?: string };

/** The placeholders a chat message template may use. */
export const CHAT_PLACEHOLDERS = ["project", "monitor", "state", "time", "duration", "incident.url"] as const;
type ValueKey = (typeof CHAT_PLACEHOLDERS)[number];

/** `project.name` and `monitor.name` match the webhook template names. */
const VALUE_KEYS: Record<string, ValueKey> = {
  project: "project",
  "project.name": "project",
  monitor: "monitor",
  "monitor.name": "monitor",
  state: "state",
  time: "time",
  duration: "duration",
  "incident.url": "incident.url",
};
const PLACEHOLDER_HINT =
  "{{project}} (or {{project.name}}), {{monitor}} (or {{monitor.name}}), {{state}}, {{time}}, {{duration}} and {{incident.url}}";

/** The placeholder syntax: anything between double braces, so a misspelling is caught instead of sent as written. */
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
export const MAX_CHAT_TEMPLATE_LENGTH = 4000;
/** Slack incoming webhooks split or drop messages longer than about 4,000 characters. */
export const SLACK_MESSAGE_LIMIT = 4000;
/** Feishu custom bot requests are limited to 20 KB; leave room for JSON escaping and the optional signature. */
export const LARK_MESSAGE_LIMIT_BYTES = 8000;

const trimmed = z.string().max(MAX_CHAT_TEMPLATE_LENGTH, `Use at most ${MAX_CHAT_TEMPLATE_LENGTH} characters`).transform((t) => t.trim() || undefined);

/** Validated custom messages; an empty template clears it and falls back to the built-in renderer. */
export const chatTemplatesSchema = z.object({
  opened: trimmed.optional(),
  resolved: trimmed.optional(),
}).superRefine((v, ctx) => {
  for (const key of ["opened", "resolved"] as const) {
    const problem = v[key] ? chatTemplateProblem(v[key]!) : null;
    if (problem) ctx.addIssue({ code: "custom", path: [key], message: problem });
  }
}).transform((v): ChatTemplates | undefined => {
  const out: ChatTemplates = {};
  if (v.opened) out.opened = v.opened;
  if (v.resolved) out.resolved = v.resolved;
  return out.opened || out.resolved ? out : undefined;
});

/** Why a template cannot be saved: an unknown or malformed placeholder. */
export function chatTemplateProblem(template: string): string | null {
  const rest = template.replace(PLACEHOLDER, "");
  if (template.includes("{{{") || template.includes("}}}") || rest.includes("{{") || rest.includes("}}")) return `Placeholders use double braces, such as {{monitor}}. Supported placeholders: ${PLACEHOLDER_HINT}`;
  for (const match of template.matchAll(PLACEHOLDER)) {
    const name = match[1]!.trim();
    if (!Object.hasOwn(VALUE_KEYS, name)) return `Unknown placeholder {{${name}}}. Supported placeholders: ${PLACEHOLDER_HINT}`;
  }
  return null;
}

/** The stored custom messages of a channel, ignoring anything that is not a string. */
export function readChatTemplates(config: unknown): ChatTemplates {
  const raw = config && typeof config === "object" && !Array.isArray(config) ? (config as { templates?: unknown }).templates : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const out: ChatTemplates = {};
  if (typeof source.opened === "string" && source.opened.trim()) out.opened = source.opened;
  if (typeof source.resolved === "string" && source.resolved.trim()) out.resolved = source.resolved;
  return out;
}

export type ChatMessageEvent = {
  kind: string;
  incident: { id: string; title?: string; startedAt?: Date; resolvedAt?: Date | null };
  monitor: { name: string; type?: string };
  project?: { id: string; name: string };
  slow?: true;
  schemaDrift?: true;
};

export const utc = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
export const duration = (ms: number, lang: Lang = "en") => {
  const m = Math.max(1, Math.round(ms / 60000));
  // The hosted edition also has Traditional Chinese; keep its unit wording when that language is present.
  const traditional = (lang as string) === "zh-TW";
  const [h, min] = lang === "zh-CN" ? ["小时", "分钟"] : traditional ? ["小時", "分鐘"] : ["h", "min"];
  const sp = lang === "zh-CN" || traditional ? "" : " ";
  return m < 60 ? `${m}${sp}${min}` : `${Math.floor(m / 60)}${sp}${h}${m % 60 ? ` ${m % 60}${sp}${min}` : ""}`;
};

/** Neutralize plain-text mention tokens in data as well as provider markup. */
const breakMentions = (value: string) =>
  value.replace(/(^|[^\w])@(channel|here|everyone|all|_all)\b/gi, "$1@\u200B$2");
/** Slack mentions use <!channel>, <@U…> and <#C…>; escaping &, < and > keeps them literal. */
const escapeSlack = (value: string) => breakMentions(value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
/** Lark / Feishu mentions use <at …>…</at>; fullwidth-like angle brackets keep data from forming the tag. */
const escapeLark = (value: string) => breakMentions(value.replace(/</g, "\u2039").replace(/>/g, "\u203A"));

const stateText = (ev: ChatMessageEvent, lang: Lang) => {
  const opened = ev.kind !== "incident.resolved";
  if (ev.schemaDrift) return tr(lang, opened ? "Schema changed" : "Schema alert cleared");
  if (ev.monitor.type === "domain") return tr(lang, opened ? "Domain attention" : "Verified");
  if (!opened) return tr(lang, "Recovered");
  return tr(lang, ev.slow ? "Slow" : "Down");
};

/** The safe values a chat template can reference. Nothing from request headers, responses, credentials or private notes is included. */
export function chatTemplateValues(ev: ChatMessageEvent, lang: Lang, link: string): Record<ValueKey, string> {
  const opened = ev.kind !== "incident.resolved";
  const at = opened ? ev.incident.startedAt : ev.incident.resolvedAt ?? ev.incident.startedAt;
  const started = ev.incident.startedAt;
  const resolved = ev.incident.resolvedAt;
  return {
    project: ev.project?.name ?? "",
    monitor: ev.monitor.name ?? "",
    state: stateText(ev, lang),
    time: at ? utc(at) : "",
    duration: !opened && started && resolved ? duration(resolved.getTime() - started.getTime(), lang) : "",
    "incident.url": link,
  };
}

const cutChars = (text: string, max: number) => {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  if (max === 1) return "…";
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
};
const cutBytes = (text: string, max: number) => {
  if (new TextEncoder().encode(text).length <= max) return text;
  if (max <= 0) return "";
  if (max < 3) {
    const first = Array.from(text)[0] ?? "";
    return new TextEncoder().encode(first).length <= max ? first : "";
  }
  const target = max - 3;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const size = new TextEncoder().encode(ch).length;
    if (bytes + size > target) break;
    out += ch;
    bytes += size;
  }
  return `${out}…`;
};
/** Cut an overlong message to the channel limit while keeping the incident link whole. */
function fitMessage(type: ChatChannelType, text: string, link: string): string {
  if (type === "slack") {
    if (text.length <= SLACK_MESSAGE_LIMIT) return text;
    const budget = link ? Math.max(1, SLACK_MESSAGE_LIMIT - link.length - 1) : SLACK_MESSAGE_LIMIT;
    let out = cutChars(text, budget);
    if (link && !out.includes(link)) out += `${out ? "\n" : ""}${link}`;
    return out.length <= SLACK_MESSAGE_LIMIT ? out : cutChars(out, SLACK_MESSAGE_LIMIT);
  }
  const bytes = (value: string) => new TextEncoder().encode(value).length;
  if (bytes(text) <= LARK_MESSAGE_LIMIT_BYTES) return text;
  const budget = link ? Math.max(1, LARK_MESSAGE_LIMIT_BYTES - bytes(link) - 1) : LARK_MESSAGE_LIMIT_BYTES;
  let out = cutBytes(text, budget);
  if (link && !out.includes(link)) out += `${out ? "\n" : ""}${link}`;
  return bytes(out) <= LARK_MESSAGE_LIMIT_BYTES ? out : cutBytes(out, LARK_MESSAGE_LIMIT_BYTES);
}

/**
 * The one renderer used by both delivery and preview. With no template it returns the built-in message (escaped so
 * monitor names and titles cannot mention people), with the incident link kept whole and the text within the limit.
 */
export function renderChatAlert(opts: { type: ChatChannelType; template?: string; builtin: string; ev: ChatMessageEvent; lang?: Lang; link?: string }): string {
  const { type, template, builtin, ev, lang = "en", link = "" } = opts;
  const escape = type === "slack" ? escapeSlack : escapeLark;
  const useTemplate = typeof template === "string" && template.trim().length > 0;
  if (!useTemplate) {
    const body = escape(builtin);
    return fitMessage(type, link ? `${body}\n${link}` : body, link);
  }
  const values = chatTemplateValues(ev, lang, link);
  let hasLinkPlaceholder = false;
  let body = template.replace(PLACEHOLDER, (whole, rawName: string) => {
    const name = rawName.trim();
    if (!Object.hasOwn(VALUE_KEYS, name)) return whole;
    const key = VALUE_KEYS[name];
    if (key === "incident.url") hasLinkPlaceholder = true;
    return escape(values[key] ?? "");
  });
  // A template made only of absent values still sends a useful message instead of a blank one.
  if (!body.trim()) {
    const fallback = escape(builtin);
    body = link ? `${fallback}\n${link}` : fallback;
  } else if (link && !hasLinkPlaceholder) {
    body = `${body}\n${link}`;
  }
  return fitMessage(type, body, link);
}
