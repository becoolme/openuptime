import { log } from "@openuptime/kit/logger";
import type { MonitorListItem, ProbeStatus, Repo, RegionWorkload } from "@openuptime/repo";
import type { CheckInput } from "./checker";
import { API_FLOW_CAPABILITY } from "./api-flow";
import { BODY_CHANGES_CAPABILITY, FIELD_CHANGES_CAPABILITY } from "./field-changes";
import { HTTP_REQUEST_CAPABILITY } from "./http-request";
import { JSON_ASSERT_CAPABILITY, JSON_ASSERT_V2_CAPABILITY, needsAssertV2 } from "./json-assert";
import { isPatternMode, KEYWORD_REGEX_CAPABILITY } from "./keyword";
import { readCapped } from "./netguard";
import { ICMP_PING_CAPABILITY } from "./ping";
import { MCP_MONITOR_CAPABILITY } from "./probe-protocol";
import { PROBE_TYPES, effectiveRegions } from "./regions";
import { STATUS_SPEC_CAPABILITY } from "./status-spec";

/** A probe health observation older than this is shown as stale. */
export const PROBE_OBSERVATION_STALE_MS = 5 * 60_000;
/** Recent workload is the check results from this window. */
export const PROBE_WORKLOAD_WINDOW_MS = 24 * 60 * 60_000;
/** Live readiness and capability reads must not make the health page wait like a target check. */
export const PROBE_HEALTH_TIMEOUT_MS = 3000;
const MAX_BLOCKED = 20;

export type ProbeDefinition = { id: string; name: string; url: string };

export type ProbeAdvertisement = { version: string | null; capabilities: string[] | null };

/** Parses a probe's capability answer; an older probe has no version and yields null rather than a guess. */
export function parseProbeAdvertisement(value: unknown): ProbeAdvertisement | null {
  const o = value as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  // Probe metadata goes to every reader of this view. Keep identifiers, never arbitrary response text or URLs.
  const raw = o.capabilities;
  const capabilities = Array.isArray(raw)
    ? [...new Set(raw.filter((v): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(v)))].slice(0, 64)
    : null;
  const label = typeof o.version === "string" ? o.version.trim() : "";
  const version = label.length <= 40 && /^v?\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]+)?$/i.test(label) ? label : null;
  return { version, capabilities };
}

export type CapabilityNeed = { capability: string; reason: string };

type CapabilityInput = Pick<CheckInput, "type" | "method" | "requestBody" | "acceptedStatuses" | "keyword" | "keywordMode" | "jsonAssertions" | "changePaths" | "apiFlow">;

/** What a probe must advertise before it can run this check, with the concise reason an operator sees when it cannot. */
export function capabilityNeeds(input: CapabilityInput): CapabilityNeed[] {
  const needs: CapabilityNeed[] = [];
  if (input.type === "mcp") needs.push({ capability: MCP_MONITOR_CAPABILITY, reason: "Probe upgrade required for MCP monitoring" });
  if (input.type === "http" && (input.requestBody || !["GET", "HEAD", "POST"].includes(input.method))) needs.push({ capability: HTTP_REQUEST_CAPABILITY, reason: "Probe upgrade required for HTTP request bodies and methods" });
  if (input.type === "http" && input.changePaths?.includes("$")) needs.push({ capability: BODY_CHANGES_CAPABILITY, reason: "Probe upgrade required for whole-response change alerts" });
  if (input.type === "http" && input.changePaths?.length) needs.push({ capability: FIELD_CHANGES_CAPABILITY, reason: "Probe upgrade required for field change alerts" });
  if (input.type === "http" && input.jsonAssertions?.length) needs.push({ capability: JSON_ASSERT_CAPABILITY, reason: "Probe upgrade required for JSON assertions" });
  if (input.type === "http" && input.jsonAssertions?.some(needsAssertV2)) needs.push({ capability: JSON_ASSERT_V2_CAPABILITY, reason: "Probe upgrade required for typed JSON assertions and assertions limited to a status" });
  if (input.type === "http" && input.acceptedStatuses) needs.push({ capability: STATUS_SPEC_CAPABILITY, reason: "Probe upgrade required for status lists and ranges" });
  if (input.keyword && isPatternMode(input.keywordMode)) needs.push({ capability: KEYWORD_REGEX_CAPABILITY, reason: "Probe upgrade required for keyword patterns" });
  if (input.type === "http" && input.apiFlow?.steps.length) needs.push({ capability: API_FLOW_CAPABILITY, reason: "Probe upgrade required for multi-step API checks" });
  // A probe offers ping only where it can send ICMP; an old probe and one without permission look the same.
  if (input.type === "ping") needs.push({ capability: ICMP_PING_CAPABILITY, reason: "This probe cannot run ping checks" });
  return needs;
}

/** Removes URLs, endpoint addresses, secrets and control characters before a probe error becomes operator-visible text. */
export function probeReason(value: string, secrets: string[] = []): string {
  let text = value;
  for (const secret of secrets) if (secret) text = text.split(secret).join("[probe]");
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[probe]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[probe]")
    .replace(/\[[0-9a-f:]{2,}\](?::\d+)?/gi, "[probe]")
    .replace(/\blocalhost(?::\d+)?\b/gi, "[probe]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
}

export type ProbeContactInput = {
  region: string;
  attemptedAt?: Date;
  succeededAt?: Date;
  failedAt?: Date;
  failureReason?: string | null;
  info?: { observedAt: Date; version: string | null; capabilities: string[] | null };
};

/** Writes the shared bounded record; an unavailable record must never fail or change a check. */
export async function recordProbeContact(repo: Repo | undefined, update: ProbeContactInput): Promise<void> {
  if (!repo || typeof repo.recordProbeStatus !== "function") return;
  try {
    await repo.recordProbeStatus({
      ...update,
      // Free-form transport errors can contain the probe's private endpoint; the shared record keeps only the class.
      ...(update.failureReason ? { failureReason: /^Probe unreachable\b/i.test(update.failureReason) ? "Probe unreachable" : probeReason(update.failureReason) } : {}),
    });
  } catch (e) {
    log.warn("could not record probe status", { err: e, region: update.region });
  }
}

export type LiveProbe = {
  checkedAt: string;
  reachable: boolean;
  ready: boolean | null;
  readyError: string | null;
  version: string | null;
  capabilities: string[] | null;
  /** True when the capability endpoint answered with an object, so a missing version is genuinely unknown. */
  infoObserved: boolean;
  error: string | null;
};

/** The readiness path beside a configured POST endpoint: `/ready` at the root, or `<region endpoint>/ready` on Vercel. */
export function probeReadyUrl(url: string): string {
  const u = new URL(url);
  const path = u.pathname.replace(/\/+$/, "");
  u.pathname = path.endsWith("/ready") ? path : `${path}/ready`;
  u.search = "";
  u.hash = "";
  return u.toString();
}

const timeout = () => AbortSignal.timeout(PROBE_HEALTH_TIMEOUT_MS);

function fetchError(e: unknown): string {
  // The transport error can mention the endpoint host or address; only its class is safe to show.
  return (e as Error | null)?.name === "TimeoutError" ? "Probe did not answer in time" : "Probe unreachable";
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readCapped(res, 4096));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Readiness and capabilities straight from a probe. This sends the same GET answers the scheduler discovers probes
 * with (plus `/ready`), never a check request, so opening the operator view cannot run a target check, change a
 * verdict or send an alert.
 */
export async function fetchLiveProbe(probe: ProbeDefinition, now = new Date()): Promise<LiveProbe> {
  const checkedAt = now.toISOString();
  const endpoints = await Promise.all([
    fetch(probe.url, { redirect: "manual", signal: timeout() }).then(async (res) => {
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: false as const, status: res.status, body: null, error: `Probe answered ${res.status}` };
      }
      const body = await readJson(res);
      return body
        ? { ok: true as const, status: res.status, body, error: null }
        : { ok: false as const, status: res.status, body: null, error: "Probe answered with something that is not a capability list" };
    }, (e) => ({ ok: false as const, status: 0, body: null, error: fetchError(e) })),
    fetch(probeReadyUrl(probe.url), { redirect: "manual", signal: timeout() }).then(async (res) => {
      if (res.ok || res.status === 503) {
        const body = await readJson(res);
        const ready = body && typeof body.ready === "boolean" ? body.ready : null;
        // A proxy can include endpoints or credentials in its error. Recognize the bundled probe's
        // configuration error and use a generic message for all other readiness failures.
        const error = body?.error === "Probe has no PROBE_SECRET configured" ? body.error : null;
        return { ok: ready !== null, status: res.status, body: ready !== null ? { ready, error } : null, error: !res.ok && ready === null ? `Probe answered ${res.status}` : null };
      }
      await res.body?.cancel().catch(() => {});
      return { ok: false as const, status: res.status, body: null, error: `Probe answered ${res.status}` };
    }, (e) => ({ ok: false as const, status: 0, body: null, error: fetchError(e) })),
  ]);
  const [cap, readyAnswer] = endpoints;
  const advertisement = cap.ok ? parseProbeAdvertisement(cap.body) : null;
  const readyBody = readyAnswer.body as { ready?: unknown; error?: unknown } | null;
  const ready = readyBody && typeof readyBody.ready === "boolean" ? readyBody.ready : null;
  const readyError = ready === false ? (typeof readyBody?.error === "string" && readyBody.error ? readyBody.error : "Probe is not ready") : null;
  const reachable = Boolean(advertisement || ready !== null);
  return {
    checkedAt,
    reachable,
    ready,
    readyError,
    version: advertisement?.version ?? null,
    capabilities: advertisement?.capabilities ?? null,
    infoObserved: Boolean(advertisement),
    error: reachable ? null : (cap.error ?? readyAnswer.error ?? "Probe unreachable"),
  };
}

export type ProbeHealthState = "new" | "idle" | "healthy" | "stale" | "unreachable" | "not_ready" | "unsupported" | "unknown";
export type ProbeHealthScope = { workspaceId: string; projectId: string | null; allProjects: boolean; projectIds: string[] };
export type ProbeBlocker = { monitorId: string; monitorName: string; monitorType: string; reason: string };
export type ProbeHealthItem = {
  region: string;
  name: string;
  state: ProbeHealthState;
  reason: string | null;
  readiness: "ready" | "not_ready" | "unknown";
  version: string | null;
  capabilities: string[] | null;
  metadataObservedAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
  live: { checkedAt: string; reachable: boolean; error: string | null };
  observedAt: string;
  stale: boolean;
  selectedMonitors: number;
  workload: { windowSec: number; checks: number; ok: number; failed: number; lastCheckAt: string | null };
  blocked: ProbeBlocker[];
  blockedCount: number;
};
export type ProbeHealth = {
  observedAt: string;
  staleAfterMs: number;
  workloadWindowSec: number;
  scope: ProbeHealthScope;
  probes: ProbeHealthItem[];
};

const iso = (d: Date | string | null | undefined) => (d ? (d instanceof Date ? d : new Date(d)).toISOString() : null);
const latest = (...values: (Date | null | undefined)[]) => values.reduce<Date | null>((max, v) => (v && (!max || v > max) ? v : max), null);

/** Builds the scoped operator view from observations, live probe answers and the project's recent check history. */
export function assembleProbeHealth(input: {
  definitions: ProbeDefinition[];
  statuses: ProbeStatus[];
  monitors: MonitorListItem[];
  workload: RegionWorkload[];
  live: Map<string, LiveProbe>;
  scope: ProbeHealthScope;
  now: Date;
}): ProbeHealth {
  const { definitions, statuses, monitors, workload, live, scope, now } = input;
  const statusByRegion = new Map(statuses.map((s) => [s.region, s] as const));
  const workloadByRegion = new Map(workload.map((w) => [w.region, w] as const));
  const active = monitors.filter((m) => !m.paused && (PROBE_TYPES as readonly string[]).includes(m.type));
  const probes = definitions.map((definition): ProbeHealthItem => {
    const stored = statusByRegion.get(definition.id);
    const state = live.get(definition.id);
    const liveCheckedAt = state?.checkedAt ?? now.toISOString();
    const liveState = state ?? { checkedAt: liveCheckedAt, reachable: false, ready: null, readyError: null, version: null, capabilities: null, infoObserved: false, error: "Probe has not been checked" };
    const version = liveState.infoObserved ? liveState.version : (stored?.version ?? null);
    const capabilities = liveState.infoObserved ? liveState.capabilities : (stored?.capabilities ?? null);
    const metadataObservedAt = liveState.infoObserved ? liveState.checkedAt : iso(stored?.infoObservedAt);
    const readiness = liveState.ready === true ? "ready" : liveState.ready === false ? "not_ready" : "unknown";
    const selected = active.filter((m) => effectiveRegions(m).includes(definition.id));
    const blockedAll: ProbeBlocker[] = [];
    // The scheduler refuses capability-dependent checks on a legacy GET answer with no list.
    // A missing GET answer is inconclusive unless a stored advertisement is available.
    if (liveState.infoObserved || stored?.infoObservedAt || capabilities) {
      for (const m of selected) {
        const needs = capabilityNeeds(m as unknown as CapabilityInput);
        for (const need of needs) {
          if (!capabilities?.includes(need.capability)) blockedAll.push({ monitorId: m.id, monitorName: m.name, monitorType: m.type, reason: need.reason });
        }
      }
    }
    const blocked = blockedAll.slice(0, MAX_BLOCKED);
    const selectedMonitors = selected.length;
    const lastAttemptAt = stored?.lastAttemptAt ?? null;
    const lastSuccessAt = stored?.lastSuccessAt ?? null;
    const lastFailureAt = stored?.lastFailureAt ?? null;
    const lastFailureReason = stored?.lastFailureReason ?? null;
    const contact = latest(lastAttemptAt, lastSuccessAt);
    const stale = !!contact && now.getTime() - contact.getTime() > PROBE_OBSERVATION_STALE_MS;
    const contactFailed = !!lastFailureAt && (!lastSuccessAt || lastFailureAt > lastSuccessAt);
    let probeState: ProbeHealthState;
    if (!liveState.reachable) probeState = "unreachable";
    else if (readiness === "not_ready") probeState = "not_ready";
    else if (contactFailed) probeState = "unreachable";
    else if (blockedAll.length) probeState = "unsupported";
    else if (!lastAttemptAt && !lastSuccessAt) probeState = "new";
    else if (selectedMonitors === 0) probeState = "idle";
    else if (stale) probeState = "stale";
    else if (lastSuccessAt) probeState = "healthy";
    else probeState = "unknown";
    const reason = !liveState.reachable
      ? (liveState.error ?? "Probe unreachable")
      : readiness === "not_ready"
        ? (liveState.readyError ?? "Probe is not ready")
        : contactFailed
          ? (lastFailureReason ?? "Probe unreachable")
          : blockedAll.length
            ? blockedAll[0].reason
            : null;
    const w = workloadByRegion.get(definition.id);
    const checks = w?.checks ?? 0;
    const failed = w?.failed ?? 0;
    return {
      region: definition.id,
      name: definition.name,
      state: probeState,
      reason,
      readiness,
      version,
      capabilities,
      metadataObservedAt,
      lastAttemptAt: iso(lastAttemptAt),
      lastSuccessAt: iso(lastSuccessAt),
      lastFailureAt: iso(lastFailureAt),
      lastFailureReason,
      live: { checkedAt: liveCheckedAt, reachable: liveState.reachable, error: liveState.error },
      observedAt: iso(latest(now, lastAttemptAt, lastSuccessAt, stored?.infoObservedAt))!,
      stale,
      selectedMonitors,
      workload: {
        windowSec: Math.round(PROBE_WORKLOAD_WINDOW_MS / 1000),
        checks,
        ok: Math.max(0, checks - failed),
        failed,
        lastCheckAt: iso(w?.lastCheckAt ?? null),
      },
      blocked,
      blockedCount: blockedAll.length,
    };
  });
  return {
    observedAt: now.toISOString(),
    staleAfterMs: PROBE_OBSERVATION_STALE_MS,
    workloadWindowSec: Math.round(PROBE_WORKLOAD_WINDOW_MS / 1000),
    scope,
    probes,
  };
}
