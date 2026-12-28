import type { MonitorListItem } from "@openuptime/repo";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assembleProbeHealth, fetchLiveProbe, probeReadyUrl, PROBE_LIVE_TTL_MS, PROBE_OBSERVATION_STALE_MS, PROBE_WORKLOAD_TTL_MS,
  readLiveProbes, recentWorkload, resetProbeHealthCache, type LiveProbe,
} from "./probe-health";
import { capabilityNeeds, parseProbeAdvertisement, probeReason } from "./probe-info";

const endpoint = (id: string) => `https://probe.test/api/probe/${id}`;
/** A region with one probe, or with `count` of them under the ids `eu#1`, `eu#2`. */
const probe = (id: string, count = 1) => ({
  id, name: id,
  instances: Array.from({ length: count }, (_, i) => ({ id: count > 1 ? `${id}#${i + 1}` : id, key: `key-${i + 1}`, url: `${endpoint(id)}${count > 1 ? `/${i + 1}` : ""}` })),
});
const live = (over: Partial<LiveProbe> = {}): LiveProbe => ({
  checkedAt: "2026-12-27T12:00:00.000Z", reachable: true, ready: true, readyError: null,
  version: "0.1.0", capabilities: ["http-request-body-v1", "status-spec-v1"], infoObserved: true, error: null, ...over,
});

afterEach(() => { vi.unstubAllGlobals(); resetProbeHealthCache(); });

describe("probe health helpers", () => {
  it("parses capability answers and leaves missing version or capabilities unknown", () => {
    expect(parseProbeAdvertisement({ capabilities: ["a", "a", 3, "b"], version: " 1.2.3 " })).toEqual({ version: "1.2.3", capabilities: ["a", "b"] });
    expect(parseProbeAdvertisement({ capabilities: ["a"] })).toEqual({ version: null, capabilities: ["a"] });
    expect(parseProbeAdvertisement({})).toEqual({ version: null, capabilities: null });
    expect(parseProbeAdvertisement([])).toBeNull();
    expect(parseProbeAdvertisement("nope")).toBeNull();
  });

  it("lists the capabilities and concise reasons a selected check needs", () => {
    const basic = { method: "GET", requestBody: null, acceptedStatuses: null, keyword: null, keywordMode: "contains", jsonAssertions: [], changePaths: [], apiFlow: null };
    expect(capabilityNeeds({ ...basic, type: "http" })).toEqual([]);
    expect(capabilityNeeds({ ...basic, type: "http", acceptedStatuses: "200-299" })).toEqual([{ capability: "status-spec-v1", reason: "Probe upgrade required for status lists and ranges" }]);
    expect(capabilityNeeds({ ...basic, type: "http", jsonAssertions: [{ path: "$.a", op: "exists", value: "", type: "number" }] }).map((n) => n.capability)).toEqual(["json-assert-v1", "json-assert-v2"]);
    expect(capabilityNeeds({ ...basic, type: "http", jsonAssertions: [{ path: "$.a", op: "equals", value: "null", type: "null" }] }).map((n) => n.capability)).toEqual(["json-assert-v1", "json-assert-v2", "json-assert-v3"]);
    expect(capabilityNeeds({ ...basic, type: "http", captureResponse: true }).map((n) => n.capability)).toEqual(["http-response-preview-v1"]);
    expect(capabilityNeeds({ ...basic, type: "http", changePaths: ["$.a"] }).map((n) => n.capability)).toEqual(["field-changes-v1"]);
    expect(capabilityNeeds({ ...basic, type: "http", changePaths: ["$"] }).map((n) => n.capability)).toEqual(["body-changes-v1", "field-changes-v1"]);
    expect(capabilityNeeds({ ...basic, type: "http", method: "PATCH" }).map((n) => n.capability)).toEqual(["http-request-body-v1"]);
    expect(capabilityNeeds({ ...basic, type: "http", keyword: "a+", keywordMode: "matches" }).map((n) => n.capability)).toEqual(["keyword-regex-v1"]);
    expect(capabilityNeeds({ ...basic, type: "http", apiFlow: { extract: [], steps: [{ name: "s", method: "GET", url: "/next", headers: {}, body: null, expectedStatus: 200, jsonAssertions: [], extract: [] }] } }).map((n) => n.capability)).toEqual(["api-flow-v1"]);
    expect(capabilityNeeds({ ...basic, type: "mcp" })).toEqual([{ capability: "mcp-monitor-v2", reason: "Probe upgrade required for MCP monitoring" }]);
    expect(capabilityNeeds({ ...basic, type: "ping" })).toEqual([{ capability: "icmp-ping-v1", reason: "This probe cannot run ping checks" }]);
  });

  it("derives readiness and capability endpoints for root and Vercel probes", () => {
    expect(probeReadyUrl("https://probe.example.com/")).toBe("https://probe.example.com/ready");
    expect(probeReadyUrl("https://probe.example.com/api/probe/eu-central")).toBe("https://probe.example.com/api/probe/eu-central/ready");
    expect(probeReadyUrl("https://probe.example.com/probe?token=secret")).toBe("https://probe.example.com/probe/ready");
  });

  it("keeps URLs, secrets and control characters out of operator-visible reasons", () => {
    const reason = probeReason("Probe unreachable: https://private.example/api?token=secret\n\tconnect failed", ["private-token"]);
    expect(reason).not.toContain("https://");
    expect(reason).not.toContain("secret");
    expect(reason).not.toMatch(/[\n\t]/);
    expect(probeReason("failed at https://private.example/path")).toBe("failed at [probe]");
  });

  it("keeps free-form probe metadata and readiness errors out of the operator response", async () => {
    const url = "https://probe.test/api/probe/eu?key=sample";
    vi.stubGlobal("fetch", vi.fn(async (input: string) => String(input).endsWith("/ready")
      ? Response.json({ ready: false, error: "cannot load probe.test config, key=sample" }, { status: 503 })
      : Response.json({ version: url, capabilities: ["status-spec-v1", url, "key=sample"] })));
    const result = await fetchLiveProbe(url);
    expect(result).toMatchObject({ ready: false, readyError: "Probe is not ready", version: null, capabilities: ["status-spec-v1"] });
    expect(JSON.stringify(result)).not.toMatch(/probe\.test|sample/);
  });

  it("reads readiness and capabilities with GET only and never a check POST", async () => {
    const calls: { method: string; url: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(input) });
      if (String(input).endsWith("/ready")) return Response.json({ ok: true, ready: true, region: "eu", version: "0.1.0" });
      return Response.json({ ok: true, region: "eu", version: "0.1.0", capabilities: ["status-spec-v1"] });
    }));
    const result = await fetchLiveProbe(endpoint("eu"));
    expect(result).toMatchObject({ reachable: true, ready: true, version: "0.1.0", capabilities: ["status-spec-v1"], infoObserved: true, error: null });
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(calls.map((c) => c.url).sort()).toEqual(["https://probe.test/api/probe/eu", "https://probe.test/api/probe/eu/ready"]);
  });

  it("reports an old probe without version as unknown and an unreachable probe without leaking its URL", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string) => String(input).endsWith("/ready")
      ? Response.json({ ok: true, capabilities: [] })
      : Response.json({ ok: true, capabilities: ["http-request-body-v1"] })));
    expect(await fetchLiveProbe(endpoint("old"))).toMatchObject({ reachable: true, ready: null, version: null, capabilities: ["http-request-body-v1"], infoObserved: true });

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connect ECONNREFUSED https://probe.test/api/probe/down?token=secret"); }));
    const down = await fetchLiveProbe("https://probe.test/api/probe/down?token=secret");
    expect(down).toMatchObject({ reachable: false, ready: null, version: null, capabilities: null });
    expect(down.error).toContain("Probe unreachable");
    expect(down.error).not.toContain("probe.test");
    expect(down.error).not.toContain("secret");
  });

  it("asks once when the capability answer already says the probe is ready", async () => {
    const get = vi.fn(async () => Response.json({ ok: true, ready: true, version: "0.1.0", capabilities: [] }));
    vi.stubGlobal("fetch", get);
    expect(await fetchLiveProbe(endpoint("eu"))).toMatchObject({ reachable: true, ready: true });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("does not call an outbound-only probe ready for signed checks", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string) => String(input).endsWith("/ready")
      ? Response.json({ ok: true, ready: true, mode: "outbound" })
      : Response.json({ ok: true, ready: false, version: "0.1.0", capabilities: [] })));
    expect(await fetchLiveProbe(endpoint("office"))).toMatchObject({ reachable: true, ready: false, readyError: "Probe is not ready" });
  });

  it("reuses recent live answers and reads only a few probes at a time", async () => {
    let running = 0, most = 0;
    const get = vi.fn(async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return Response.json({ ok: true, ready: true, capabilities: [] });
    });
    vi.stubGlobal("fetch", get);
    const definitions = [probe("eu", 10), probe("us", 10)];
    const now = new Date("2026-12-27T12:00:00.000Z");
    expect((await readLiveProbes(definitions, now)).size).toBe(20);
    expect(most).toBeLessThanOrEqual(6);
    expect((await readLiveProbes(definitions, new Date(now.getTime() + PROBE_LIVE_TTL_MS - 1))).size).toBe(20);
    expect(get).toHaveBeenCalledTimes(20);
    await readLiveProbes(definitions, new Date(now.getTime() + PROBE_LIVE_TTL_MS));
    expect(get).toHaveBeenCalledTimes(40);
  });

  it("reuses workload counts for the same workspace and projects only", async () => {
    const now = new Date("2026-12-27T12:00:00.000Z");
    const load = vi.fn(async () => []);
    await recentWorkload("org", ["a", "b"], now, load);
    await recentWorkload("org", ["b", "a"], now, load);
    expect(load).toHaveBeenCalledTimes(1);
    await recentWorkload("org", ["a"], now, load);
    await recentWorkload("other", ["a", "b"], now, load);
    expect(load).toHaveBeenCalledTimes(3);
    await recentWorkload("org", ["a", "b"], new Date(now.getTime() + PROBE_WORKLOAD_TTL_MS), load);
    expect(load).toHaveBeenCalledTimes(4);
  });
});

describe("assembleProbeHealth", () => {
  const now = new Date("2026-12-27T12:00:00.000Z");
  const scope = { workspaceId: "org", projectId: "project-a", allProjects: false, projectIds: ["project-a"] };
  const monitor = (over: Partial<MonitorListItem>): MonitorListItem => ({
    id: "m1", organizationId: "org", projectId: "project-a", name: "Status list", type: "http", target: "https://secret.example",
    method: "GET", expectedStatus: 200, acceptedStatuses: "200-299", intervalSec: 60, timeoutMs: 1000, failureThreshold: 3,
    regions: ["eu"], status: "up", consecutiveFailures: 0, lastCheckedAt: null, nextCheckAt: now, paused: false,
    heartbeatToken: null, keyword: null, keywordMode: "contains", expectedLocation: null, jsonAssertions: [], apiFlow: null,
    headers: {}, wsMessage: null, graceSec: 0, channelIds: [], tags: [], slowThresholdMs: 1500, slowAlertAfter: 0,
    consecutiveSlow: 0, dependsOnMonitorId: null, minRegionsFailing: 0, createdAt: now, uptime24h: null, avgLatency24h: null,
    spark: [], hourly: [], ...over,
  } as MonitorListItem);

  it("keeps missing history unknown and marks old contact stale", () => {
    const fresh = assembleProbeHealth({
      definitions: [probe("new"), probe("old")], statuses: [], monitors: [], workload: [], now, scope,
      live: new Map([["new", live()], ["old", live({ version: null, capabilities: null, ready: null })]]),
    });
    expect(fresh.probes[0]).toMatchObject({ state: "new", version: "0.1.0", lastAttemptAt: null, lastSuccessAt: null, stale: false });
    expect(fresh.probes[1]).toMatchObject({ state: "new", version: null, capabilities: null, readiness: "unknown" });

    const old = new Date(now.getTime() - PROBE_OBSERVATION_STALE_MS - 1000);
    const stale = assembleProbeHealth({
      definitions: [probe("eu")], statuses: [{ region: "eu", instance: "key-1", lastAttemptAt: old, lastSuccessAt: old, lastFailureAt: null, lastFailureReason: null, version: "0.1.0", capabilities: ["status-spec-v1"], infoObservedAt: old, updatedAt: old }],
      monitors: [monitor({})], workload: [], live: new Map([["eu", live()]]), now, scope,
    });
    expect(stale.probes[0]).toMatchObject({ state: "stale", stale: true, selectedMonitors: 1 });
  });

  it("shows a concise blocker for an unsupported selected check without exposing its target", () => {
    const view = assembleProbeHealth({
      definitions: [probe("eu")], statuses: [],
      monitors: [monitor({ target: "https://private.example/secret?token=abc", headers: { authorization: "Bearer secret" } })],
      workload: [{ region: "eu", checks: 2, failed: 1, lastCheckAt: now }],
      live: new Map([["eu", live({ capabilities: ["http-request-body-v1"] })]]), now, scope,
    });
    expect(view.probes[0]).toMatchObject({
      state: "unsupported", reason: "Probe upgrade required for status lists and ranges", blockedCount: 1,
      workload: { checks: 2, ok: 1, failed: 1 },
    });
    expect(view.probes[0].blocked[0]).toMatchObject({ monitorId: "m1", monitorName: "Status list", reason: "Probe upgrade required for status lists and ranges" });
    const text = JSON.stringify(view);
    expect(text).not.toContain("private.example");
    expect(text).not.toContain("Bearer");
    expect(text).not.toContain("probe.test");
  });

  it("reports the scheduler blocker when a legacy probe answers without a capability list", () => {
    const view = assembleProbeHealth({
      definitions: [probe("eu")], statuses: [], monitors: [monitor({})], workload: [], now, scope,
      live: new Map([["eu", live({ ready: null, capabilities: null, version: null })]]),
    });
    expect(view.probes[0]).toMatchObject({
      state: "unsupported", capabilities: null, reason: "Probe upgrade required for status lists and ranges", blockedCount: 1,
    });
    // No capability answer at all is different from an old probe that returned an object.
    const unknown = assembleProbeHealth({
      definitions: [probe("eu")], statuses: [], monitors: [monitor({})], workload: [], now, scope,
      live: new Map([["eu", live({ infoObserved: false, capabilities: null, version: null })]]),
    });
    expect(unknown.probes[0].blockedCount).toBe(0);
  });

  it("keeps a failed target check as healthy probe contact and marks a newer failure unreachable", () => {
    const at = new Date(now.getTime() - 10_000);
    const failedTarget = assembleProbeHealth({
      definitions: [probe("eu")], monitors: [monitor({ acceptedStatuses: null })], workload: [{ region: "eu", checks: 1, failed: 1, lastCheckAt: at }],
      statuses: [{ region: "eu", instance: "key-1", lastAttemptAt: at, lastSuccessAt: at, lastFailureAt: null, lastFailureReason: null, version: "0.1.0", capabilities: null, infoObservedAt: null, updatedAt: at }],
      live: new Map([["eu", live({ capabilities: null })]]), now, scope,
    });
    expect(failedTarget.probes[0]).toMatchObject({ state: "healthy", reason: null, workload: { checks: 1, ok: 0, failed: 1 } });

    const later = new Date(now.getTime() - 5_000);
    const unreachable = assembleProbeHealth({
      definitions: [probe("eu")], monitors: [monitor({ acceptedStatuses: null })], workload: [],
      statuses: [{ region: "eu", instance: "key-1", lastAttemptAt: later, lastSuccessAt: at, lastFailureAt: later, lastFailureReason: "Probe answered 503", version: null, capabilities: null, infoObservedAt: null, updatedAt: later }],
      live: new Map([["eu", live({ capabilities: null })]]), now, scope,
    });
    expect(unreachable.probes[0]).toMatchObject({ state: "unreachable", reason: "Probe answered 503" });
  });

  const status = (instance: string, over: { success?: number; failure?: number; reason?: string }) => {
    const at = (ago?: number) => (ago === undefined ? null : new Date(now.getTime() - ago));
    const newest = at(Math.min(over.success ?? Infinity, over.failure ?? Infinity));
    return { region: "eu", instance, lastAttemptAt: newest, lastSuccessAt: at(over.success), lastFailureAt: at(over.failure), lastFailureReason: over.reason ?? null, version: null, capabilities: null, infoObservedAt: null, updatedAt: now };
  };
  const MIN = 60_000;

  it("does not keep a recovered probe unreachable when nothing has checked from it since", () => {
    const view = (reason: string, ago: number) => assembleProbeHealth({
      definitions: [probe("eu")], monitors: [monitor({})], workload: [], now, scope,
      statuses: [status("key-1", { success: ago + MIN, failure: ago, reason })], live: new Map([["eu", live()]]),
    }).probes[0];
    expect(view("Probe answered 503", 30_000).state).toBe("unreachable");
    expect(view("Probe answered 503", 2 * MIN)).toMatchObject({ state: "healthy", lastFailureReason: "Probe answered 503" });
    // A plain GET cannot show that the shared secret matches again.
    expect(view("Probe answered 401", 2 * MIN)).toMatchObject({ state: "unreachable", reason: "Probe answered 401" });
  });

  it("allows for the interval of the region's own monitors before calling contact stale", () => {
    const view = (intervalSec: number, ago: number) => assembleProbeHealth({
      definitions: [probe("eu")], monitors: [monitor({ intervalSec })], workload: [], now, scope,
      statuses: [status("key-1", { success: ago })], live: new Map([["eu", live()]]),
    }).probes[0];
    expect(view(3600, 50 * MIN)).toMatchObject({ state: "healthy", stale: false, staleAfterMs: 120 * MIN });
    expect(view(3600, 121 * MIN).state).toBe("stale");
    expect(view(60, 6 * MIN)).toMatchObject({ state: "stale", staleAfterMs: 5 * MIN });
  });

  it("reports each probe of a region and calls the region degraded while another probe still works", () => {
    const down = live({ reachable: false, ready: null, version: null, capabilities: null, infoObserved: false, error: "Probe unreachable" });
    const input = {
      definitions: [probe("eu", 2)], monitors: [monitor({})], workload: [], now, scope,
      statuses: [status("key-1", { success: 10 * MIN, failure: 1000, reason: "Probe unreachable" }), status("key-2", { success: 1000 }), status("removed", { failure: 500, reason: "Probe answered 500" })],
    };
    const degraded = assembleProbeHealth({ ...input, live: new Map([["eu#1", down], ["eu#2", live()]]) }).probes[0];
    expect(degraded).toMatchObject({ state: "degraded", reason: "Probe unreachable", readiness: "ready", blockedCount: 0, lastFailureReason: "Probe unreachable" });
    expect(degraded.instances.map((i) => [i.id, i.state])).toEqual([["eu#1", "unreachable"], ["eu#2", "healthy"]]);
    expect(JSON.stringify(degraded)).not.toMatch(/key-|probe\.test/);

    const gone = assembleProbeHealth({ ...input, live: new Map([["eu#1", down], ["eu#2", down]]) }).probes[0];
    expect(gone.state).toBe("unreachable");
  });

  it("blocks a monitor only when no working probe of the region can run it", () => {
    const old = live({ version: "0.0.9", capabilities: ["http-request-body-v1"] });
    const view = (first: LiveProbe, second: LiveProbe) => assembleProbeHealth({
      definitions: [probe("eu", 2)], monitors: [monitor({})], workload: [], now, scope,
      statuses: [status("key-1", { success: 1000 }), status("key-2", { success: 1000 })], live: new Map([["eu#1", first], ["eu#2", second]]),
    }).probes[0];
    expect(view(old, live())).toMatchObject({ state: "healthy", blockedCount: 0, version: null });
    expect(view(old, old)).toMatchObject({ state: "unsupported", blockedCount: 1, version: "0.0.9" });
    expect(view(old, live({ ready: false, readyError: "Probe is not ready" }))).toMatchObject({ state: "unsupported", blockedCount: 1 });
  });
});
