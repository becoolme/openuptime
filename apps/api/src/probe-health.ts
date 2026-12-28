import type { MonitorListItem, ProbeStatus, RegionWorkload } from "@openuptime/repo";
import { readCapped } from "./netguard";
import { capabilityNeeds, parseProbeAdvertisement, type CapabilityInput, type CapabilityNeed } from "./probe-info";
import { PROBE_TYPES, effectiveRegions } from "./regions";

/** Checks of a region are overdue after this, or after twice its shortest check interval when that is longer. */
export const PROBE_OBSERVATION_STALE_MS = 5 * 60_000;
/** Recent workload is the check results from this window. */
export const PROBE_WORKLOAD_WINDOW_MS = 24 * 60 * 60_000;
/** Live readiness and capability reads must not make the health page wait like a target check. */
export const PROBE_HEALTH_TIMEOUT_MS = 3000;
/** How long a live answer and the workload counts are reused, so open pages do not multiply the work. */
export const PROBE_LIVE_TTL_MS = 15_000;
export const PROBE_WORKLOAD_TTL_MS = 60_000;
/** A failed contact older than this no longer outweighs a probe that answers as ready now. */
export const PROBE_RECENT_FAILURE_MS = 60_000;
const MAX_LIVE_READS = 6;
const MAX_CACHED_WORKLOADS = 200;
const MAX_BLOCKED = 20;

/** `key` is the instance's key in the shared record; `id` is what the view shows. */
export type ProbeDefinition = { id: string; name: string; instances: { id: string; key: string; url: string }[] };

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

/** Errors of the bundled probe that are safe to repeat: a proxy can put endpoints or credentials in its own. */
const READY_ERRORS = ["Probe has no PROBE_SECRET configured", "Probe has no PROBE_SECRET or PROBE_TOKEN configured", "Probe token was rejected"];

/**
 * Readiness and capabilities straight from a probe. This sends the same GET the scheduler discovers probes with, and
 * `/ready` when that answer does not say the probe is ready, never a check request, so opening the operator view cannot
 * run a target check, change a verdict or send an alert.
 */
export async function fetchLiveProbe(url: string, now = new Date()): Promise<LiveProbe> {
  const read = async (endpoint: string) => {
    try {
      const res = await fetch(endpoint, { redirect: "manual", signal: timeout() });
      if (res.ok || res.status === 503) return { status: res.status, body: await readJson(res), error: res.ok ? null : `Probe answered ${res.status}` };
      await res.body?.cancel().catch(() => {});
      return { status: res.status, body: null, error: `Probe answered ${res.status}` };
    } catch (e) {
      return { status: 0, body: null, error: fetchError(e) };
    }
  };
  const info = await read(url);
  const advertisement = info.status === 200 ? parseProbeAdvertisement(info.body) : null;
  let ready = advertisement && typeof info.body?.ready === "boolean" ? info.body.ready : null;
  let readyError: string | null = null;
  // Older probes answer readiness only here, and this answer says why a probe is not ready. A probe that only polls for
  // work answers ready here while it refuses signed checks, so an explicit "not ready" above stands.
  if (ready !== true && info.status) {
    const answer = await read(probeReadyUrl(url));
    if (ready === null && typeof answer.body?.ready === "boolean") ready = answer.body.ready;
    if (ready === false) readyError = READY_ERRORS.find((known) => known === answer.body?.error) ?? "Probe is not ready";
  }
  const reachable = Boolean(advertisement) || ready !== null;
  return {
    checkedAt: now.toISOString(),
    reachable,
    ready,
    readyError,
    version: advertisement?.version ?? null,
    capabilities: advertisement?.capabilities ?? null,
    infoObserved: Boolean(advertisement),
    error: reachable ? null : (info.error ?? "Probe answered with something that is not a capability list"),
  };
}

const liveCache = new Map<string, { at: number; probe: LiveProbe }>();
const workloadCache = new Map<string, { at: number; rows: RegionWorkload[] }>();
/** Forgets live answers and workload counts (tests). */
export function resetProbeHealthCache() { liveCache.clear(); workloadCache.clear(); }

/** Live answers of every probe by instance id, a few at a time, reusing recent ones. Only finished answers are shared between requests. */
export async function readLiveProbes(definitions: ProbeDefinition[], now = new Date()): Promise<Map<string, LiveProbe>> {
  const out = new Map<string, LiveProbe>();
  const queue = definitions.flatMap((d) => d.instances);
  await Promise.all(Array.from({ length: Math.min(MAX_LIVE_READS, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const cached = liveCache.get(next.url);
      if (cached && now.getTime() - cached.at < PROBE_LIVE_TTL_MS) { out.set(next.id, cached.probe); continue; }
      const probe = await fetchLiveProbe(next.url, now);
      liveCache.set(next.url, { at: now.getTime(), probe });
      out.set(next.id, probe);
    }
  }));
  return out;
}

/** `load` counts a day of raw results, too much to repeat for every open page. */
export async function recentWorkload(orgId: string, projectIds: string[], now: Date, load: () => Promise<RegionWorkload[]>): Promise<RegionWorkload[]> {
  const key = JSON.stringify([orgId, ...[...projectIds].sort()]);
  const cached = workloadCache.get(key);
  if (cached && now.getTime() - cached.at < PROBE_WORKLOAD_TTL_MS) return cached.rows;
  const rows = await load();
  workloadCache.delete(key);
  workloadCache.set(key, { at: now.getTime(), rows });
  if (workloadCache.size > MAX_CACHED_WORKLOADS) workloadCache.delete(workloadCache.keys().next().value!);
  return rows;
}

export type ProbeInstanceState = "new" | "healthy" | "stale" | "unreachable" | "not_ready" | "unknown";
export type ProbeHealthState = ProbeInstanceState | "idle" | "degraded" | "unsupported";
export type ProbeHealthScope = { workspaceId: string; projectId: string | null; allProjects: boolean; projectIds: string[] };
export type ProbeBlocker = { monitorId: string; monitorName: string; monitorType: string; reason: string };
type ProbeObservation = {
  reason: string | null;
  readiness: "ready" | "not_ready" | "unknown";
  /** For a region, null also when its probes run different versions; `instances` has each one. */
  version: string | null;
  /** For a region, what at least one of its usable probes advertises. */
  capabilities: string[] | null;
  metadataObservedAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
  live: { checkedAt: string; reachable: boolean; error: string | null };
  stale: boolean;
};
export type ProbeInstanceHealth = ProbeObservation & { id: string; state: ProbeInstanceState };
export type ProbeHealthItem = ProbeObservation & {
  region: string;
  name: string;
  state: ProbeHealthState;
  observedAt: string;
  staleAfterMs: number;
  selectedMonitors: number;
  workload: { windowSec: number; checks: number; ok: number; failed: number; lastCheckAt: string | null };
  blocked: ProbeBlocker[];
  blockedCount: number;
  instances: ProbeInstanceHealth[];
};
export type ProbeHealth = {
  observedAt: string;
  staleAfterMs: number;
  workloadWindowSec: number;
  scope: ProbeHealthScope;
  probes: ProbeHealthItem[];
};

const iso = (d: Date | string | null | undefined) => (d ? (d instanceof Date ? d : new Date(d)).toISOString() : null);
/** The newest of several ISO times, which sort as text. */
const latest = (values: (string | null)[]) => values.reduce<string | null>((max, v) => (v && (!max || v > max) ? v : max), null);

function observeInstance(id: string, stored: ProbeStatus | undefined, answer: LiveProbe | undefined, now: Date, staleAfterMs: number): ProbeInstanceHealth {
  const live = answer ?? { checkedAt: now.toISOString(), reachable: false, ready: null, readyError: null, version: null, capabilities: null, infoObserved: false, error: "Probe has not been checked" };
  const attempt = stored?.lastAttemptAt ?? null, success = stored?.lastSuccessAt ?? null, failure = stored?.lastFailureAt ?? null;
  const contact = Math.max(attempt?.getTime() ?? 0, success?.getTime() ?? 0);
  const stale = contact > 0 && now.getTime() - contact > staleAfterMs;
  // A probe that answers now has recovered from an older failure, unless it refused our signature: only a check shows that.
  const failureCountsMs = stored?.lastFailureReason === "Probe answered 401" ? staleAfterMs : PROBE_RECENT_FAILURE_MS;
  const contactFailed = !!failure && (!success || failure > success) && now.getTime() - failure.getTime() <= failureCountsMs;
  let state: ProbeInstanceState, reason: string | null = null;
  if (!live.reachable) { state = "unreachable"; reason = live.error ?? "Probe unreachable"; }
  else if (live.ready === false) { state = "not_ready"; reason = live.readyError ?? "Probe is not ready"; }
  else if (contactFailed) { state = "unreachable"; reason = stored?.lastFailureReason ?? "Probe unreachable"; }
  else if (!contact) state = "new";
  else if (stale) state = "stale";
  else state = success || live.ready ? "healthy" : "unknown";
  return {
    id, state, reason, stale,
    readiness: live.ready === true ? "ready" : live.ready === false ? "not_ready" : "unknown",
    version: live.infoObserved ? live.version : (stored?.version ?? null),
    capabilities: live.infoObserved ? live.capabilities : (stored?.capabilities ?? null),
    metadataObservedAt: live.infoObserved ? live.checkedAt : iso(stored?.infoObservedAt),
    lastAttemptAt: iso(attempt), lastSuccessAt: iso(success), lastFailureAt: iso(failure), lastFailureReason: stored?.lastFailureReason ?? null,
    live: { checkedAt: live.checkedAt, reachable: live.reachable, error: live.error },
  };
}

/** What keeps a check from running on any of these probes: the gaps of the one that comes closest, none if one fits. */
function missingEverywhere(needs: CapabilityNeed[], instances: ProbeInstanceHealth[]): CapabilityNeed[] {
  let fewest: CapabilityNeed[] | null = null;
  for (const instance of instances) {
    // Without any capability answer nothing is known; an answer without a list is an old probe, which cannot run it.
    const missing = instance.metadataObservedAt || instance.capabilities ? needs.filter((n) => !instance.capabilities?.includes(n.capability)) : [];
    if (!fewest || missing.length < fewest.length) fewest = missing;
  }
  return fewest ?? [];
}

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
  const statusOf = new Map(statuses.map((s) => [`${s.region}#${s.instance}`, s] as const));
  const workloadByRegion = new Map(workload.map((w) => [w.region, w] as const));
  const active = monitors.filter((m) => !m.paused && (PROBE_TYPES as readonly string[]).includes(m.type));
  const probes = definitions.map((definition): ProbeHealthItem => {
    const selected = active.filter((m) => effectiveRegions(m).includes(definition.id));
    const shortest = selected.length ? Math.min(...selected.map((m) => m.intervalSec)) : 0;
    const staleAfterMs = Math.max(PROBE_OBSERVATION_STALE_MS, 2 * shortest * 1000);
    const instances = definition.instances.map((i) => observeInstance(i.id, statusOf.get(`${definition.id}#${i.key}`), live.get(i.id), now, staleAfterMs));
    const usable = instances.filter((i) => i.state !== "unreachable" && i.state !== "not_ready");
    const relevant = usable.length ? usable : instances;
    const blockedAll = selected.flatMap((m): ProbeBlocker[] => missingEverywhere(capabilityNeeds(m as unknown as CapabilityInput), relevant)
      .map((need) => ({ monitorId: m.id, monitorName: m.name, monitorType: m.type, reason: need.reason })));

    const contacted = relevant.some((i) => i.state !== "new");
    const stale = contacted && relevant.every((i) => i.stale || i.state === "new");
    const failing = instances.find((i) => !usable.includes(i));
    let state: ProbeHealthState, reason: string | null = null;
    if (!usable.length) {
      const shown = instances.find((i) => i.state === "not_ready") ?? instances[0];
      state = shown.state; reason = shown.reason;
    }
    else if (blockedAll.length) { state = "unsupported"; reason = blockedAll[0].reason; }
    else if (failing) { state = "degraded"; reason = failing.reason; }
    else if (!contacted) state = "new";
    else if (!selected.length) state = "idle";
    else if (stale) state = "stale";
    else state = relevant.some((i) => i.state === "healthy") ? "healthy" : "unknown";

    const versions = new Set(instances.map((i) => i.version));
    const lists = relevant.flatMap((i) => (i.capabilities ? [i.capabilities] : []));
    const lastFailed = instances.reduce((a, b) => ((b.lastFailureAt ?? "") > (a.lastFailureAt ?? "") ? b : a));
    const lastAttemptAt = latest(instances.map((i) => i.lastAttemptAt)), lastSuccessAt = latest(instances.map((i) => i.lastSuccessAt));
    const metadataObservedAt = latest(instances.map((i) => i.metadataObservedAt));
    const w = workloadByRegion.get(definition.id);
    const checks = w?.checks ?? 0;
    const failed = w?.failed ?? 0;
    return {
      region: definition.id,
      name: definition.name,
      state,
      reason,
      readiness: instances.some((i) => i.readiness === "ready") ? "ready" : instances.every((i) => i.readiness === "not_ready") ? "not_ready" : "unknown",
      version: versions.size === 1 ? instances[0].version : null,
      capabilities: lists.length ? [...new Set(lists.flat())] : null,
      metadataObservedAt,
      lastAttemptAt,
      lastSuccessAt,
      lastFailureAt: lastFailed.lastFailureAt,
      lastFailureReason: lastFailed.lastFailureReason,
      live: {
        checkedAt: latest(instances.map((i) => i.live.checkedAt))!,
        reachable: instances.some((i) => i.live.reachable),
        error: instances.some((i) => i.live.reachable) ? null : instances[0].live.error,
      },
      observedAt: latest([now.toISOString(), lastAttemptAt, lastSuccessAt, metadataObservedAt])!,
      stale,
      staleAfterMs,
      selectedMonitors: selected.length,
      workload: {
        windowSec: Math.round(PROBE_WORKLOAD_WINDOW_MS / 1000),
        checks,
        ok: Math.max(0, checks - failed),
        failed,
        lastCheckAt: iso(w?.lastCheckAt ?? null),
      },
      blocked: blockedAll.slice(0, MAX_BLOCKED),
      blockedCount: blockedAll.length,
      instances,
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
