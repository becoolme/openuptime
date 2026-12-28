import { INBOUND_SOURCES, type InboundAlert, type InboundIntegration, type InboundSource, type NormalizedInboundAlert } from "@openuptime/repo";
import type { Event } from "./alerts";

/** Hard cap on one inbound request body (bytes) and on alerts in one batch. */
export const INBOUND_BODY_BYTES = 64 * 1024;
export const MAX_INBOUND_BATCH = 100;
/** Fixed-window traffic limits per credential and per client address. */
export const INBOUND_RATE_LIMIT = 60;
export const INBOUND_IP_RATE_LIMIT = 240;
export const INBOUND_RATE_WINDOW_SEC = 60;
/** Bounded labels and summaries stored for an external alert. */
export const MAX_LABELS = 32;
const MAX_LABEL_KEY = 64;
const MAX_LABEL_VALUE = 200;
const MAX_SUMMARY = 300;
const MAX_IDENTITY = 200;

export class InboundPayloadError extends Error {}

const CONTROL = /[\u0000-\u001f\u007f]+/g;
const clean = (value: string, max: number) => value.replace(CONTROL, " ").trim().slice(0, max);

/** A fresh inbound credential. Only its hash is stored; the token is returned once when created or rotated. */
export function newInboundToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `oui_${b64}`;
}

export async function hashInboundToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A non-secret prefix to tell two credentials of one integration apart in the UI. */
export const tokenHint = (token: string) => token.slice(0, 8);

export const isInboundSource = (value: string): value is InboundSource => (INBOUND_SOURCES as readonly string[]).includes(value);

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function readLabels(raw: unknown, path: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) throw new InboundPayloadError(`${path} must be an object of labels`);
  const out: Record<string, string> = {};
  for (const key of Object.keys(raw).sort().slice(0, MAX_LABELS)) {
    const value = raw[key];
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    const k = clean(key, MAX_LABEL_KEY);
    if (!k) continue;
    out[k] = clean(String(value), MAX_LABEL_VALUE);
    if (Object.keys(out).length >= MAX_LABELS) break;
  }
  return out;
}

function readTimestamp(raw: unknown, name: string, allowZero = false): Date | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" && typeof raw !== "number") throw new InboundPayloadError(`${name} must be an ISO 8601 time`);
  const text = String(raw).trim();
  if (allowZero && /^0001-01-01(?:[T ]|$)/.test(text)) return null;
  const date = typeof raw === "number" ? new Date(raw) : new Date(text);
  if (Number.isNaN(date.getTime())) throw new InboundPayloadError(`${name} must be an ISO 8601 time`);
  return date;
}

function readState(raw: unknown): "firing" | "resolved" | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toLowerCase()) {
    case "firing":
    case "alerting":
      return "firing";
    case "resolved":
    case "ok":
    case "normal":
    case "recovered":
      return "resolved";
    default:
      return null;
  }
}

const canonicalLabels = (labels: Record<string, string>) => JSON.stringify(Object.keys(labels).sort().map((k) => [k, labels[k]]));

async function labelsIdentity(raw: unknown): Promise<string | null> {
  // Hash the full label set within the request size limit. Display limits must not merge distinct alerts.
  if (!isObject(raw)) return null;
  const labels = Object.fromEntries(Object.entries(raw)
    .filter(([key, value]) => key.trim() && ["string", "boolean", "number"].includes(typeof value))
    .map(([key, value]) => [key, String(value)]));
  if (!Object.keys(labels).length) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalLabels(labels)));
  return `labels:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function stringField(record: Record<string, unknown>, ...names: string[]): string {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

async function normalizeOne(
  source: InboundSource,
  raw: unknown,
  index: number,
  fallback: { status?: unknown; summary?: string; commonLabels?: unknown },
): Promise<NormalizedInboundAlert> {
  const path = `alerts[${index}]`;
  if (!isObject(raw)) throw new InboundPayloadError(`${path} must be an object`);
  const labels = readLabels(raw.labels ?? fallback.commonLabels, `${path}.labels`);
  const state = readState(raw.status ?? raw.state ?? fallback.status);
  if (!state) throw new InboundPayloadError(`${path}.status must be firing or resolved`);
  const startsAt = readTimestamp(raw.startsAt ?? raw.startedAt, `${path}.startsAt`);
  if (!startsAt) throw new InboundPayloadError(`${path}.startsAt is required`);
  const parsedEnd = readTimestamp(raw.endsAt ?? raw.resolvedAt, `${path}.endsAt`, true);
  if (state === "resolved" && parsedEnd && parsedEnd.getTime() < startsAt.getTime()) {
    throw new InboundPayloadError(`${path}.endsAt must not be before startsAt`);
  }
  const endsAt = state === "resolved" ? parsedEnd : null;

  let identity: string;
  if (source === "generic") {
    const id = stringField(raw, "id", "identity");
    if (!id) throw new InboundPayloadError(`${path}.id is required`);
    if (id.length > MAX_IDENTITY) throw new InboundPayloadError(`${path}.id exceeds ${MAX_IDENTITY} characters`);
    identity = clean(id, MAX_IDENTITY);
    if (!identity) throw new InboundPayloadError(`${path}.id is required`);
  } else {
    const fingerprint = stringField(raw, "fingerprint");
    if (fingerprint.length > 128) throw new InboundPayloadError(`${path}.fingerprint exceeds 128 characters`);
    if (fingerprint) identity = `fp:${clean(fingerprint, 128)}`;
    else {
      const hashed = await labelsIdentity(raw.labels ?? fallback.commonLabels);
      if (!hashed) throw new InboundPayloadError(`${path} needs a fingerprint or labels`);
      identity = hashed;
    }
  }

  const annotations = isObject(raw.annotations) ? raw.annotations : {};
  const summarySource = source === "generic"
    ? stringField(raw, "summary", "title", "message")
    : stringField(annotations, "summary", "description", "message") || stringField(raw, "summary", "title", "message");
  const summary = clean(summarySource || labels.alertname || fallback.summary || identity, MAX_SUMMARY);
  const eventAt = state === "resolved" ? (endsAt ?? startsAt) : startsAt;
  return { identity, state, startsAt, endsAt, eventAt, summary, labels };
}

function alertsOf(payload: Record<string, unknown>, source: InboundSource): unknown[] {
  if (Array.isArray(payload.alerts)) return payload.alerts as unknown[];
  if (Array.isArray(payload.events)) return payload.events as unknown[];
  if (source === "grafana" && (payload.state !== undefined || payload.status !== undefined || payload.title !== undefined || payload.ruleName !== undefined)) return [payload];
  if (source === "generic" && (payload.id !== undefined || payload.state !== undefined)) return [payload];
  throw new InboundPayloadError("Payload needs an alerts array");
}

/** Parse and normalize one inbound payload for the integration's configured source. */
export async function parseInboundPayload(source: InboundSource, payload: unknown): Promise<NormalizedInboundAlert[]> {
  if (!isObject(payload) && !Array.isArray(payload)) throw new InboundPayloadError("Payload must be a JSON object or array");
  if (Array.isArray(payload)) {
    if (source !== "generic") throw new InboundPayloadError("Payload must be a JSON object");
    if (!payload.length) throw new InboundPayloadError("Payload has no alerts");
    if (payload.length > MAX_INBOUND_BATCH) throw new InboundPayloadError(`At most ${MAX_INBOUND_BATCH} alerts per request`);
    return Promise.all(payload.map((raw, index) => normalizeOne(source, raw, index, {})));
  }
  if (source === "generic" && !Array.isArray(payload.alerts) && !Array.isArray(payload.events) && (payload.id !== undefined || payload.state !== undefined)) {
    return [await normalizeOne(source, payload, 0, {})];
  }
  const list = alertsOf(payload, source);
  if (!list.length) throw new InboundPayloadError("Payload has no alerts");
  if (list.length > MAX_INBOUND_BATCH) throw new InboundPayloadError(`At most ${MAX_INBOUND_BATCH} alerts per request`);
  const fallback = {
    status: payload.status,
    summary: stringField(payload, "title", "message", "ruleName"),
    // Top-level commonLabels are only a fallback for a single alert; per-alert labels always take precedence.
    commonLabels: list.length === 1 ? payload.commonLabels : undefined,
  };
  return Promise.all(list.map((raw, index) => normalizeOne(source, raw, index, fallback)));
}

/** The event passed to the shared dispatch pipeline for one inbound lifecycle transition. */
export function inboundAlertEvent(
  integration: Pick<InboundIntegration, "source" | "projectId">,
  alert: Pick<InboundAlert, "identity" | "summary" | "labels"> | NormalizedInboundAlert,
  incident: { id: string; title: string; startedAt?: Date; resolvedAt?: Date | null },
  notify: "opened" | "resolved",
): Event {
  const state = notify === "opened" ? "firing" : "resolved";
  return {
    kind: notify === "opened" ? "incident.opened" : "incident.resolved",
    incident: { id: incident.id, title: incident.title, startedAt: incident.startedAt, resolvedAt: incident.resolvedAt },
    reason: alert.summary,
    monitor: {
      projectId: integration.projectId,
      name: alert.summary || alert.labels.alertname || alert.identity,
      target: alert.labels.instance || alert.labels.service || alert.identity,
      type: "external",
    },
    external: {
      source: integration.source,
      identity: alert.identity,
      state,
      summary: alert.summary,
      labels: alert.labels,
    },
  };
}
