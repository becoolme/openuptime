import type { Monitor, McpObservation } from "@openuptime/repo";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureProbes, measure, runInRegion, usesOnlyPrivateProbes, usesOnlyPrivateRegions } from "./probes";
import { runCheck } from "./checker";
import { ENVELOPE_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER, verifyProbe, verifyProbeEnvelope } from "./probe-protocol";
vi.mock("./checker", () => ({ runCheck: vi.fn() }));
const observation: McpObservation = { stage: "complete", toolsComplete: true, timings: { "tools/list": 5 }, tools: [{ name: "lookup", inputSchema: { type: "object", properties: { q: { type: "string" } } } }], changes: [] };
const m: Monitor = { id: "m", organizationId: "fixture", projectId: "project", name: "Regional MCP",
  intervalSec: 60, failureThreshold: 3, status: "up", consecutiveFailures: 0, lastCheckedAt: null, nextCheckAt: new Date(), paused: false,
  heartbeatToken: null, keyword: null, keywordMode: "contains", expectedLocation: null, jsonAssertions: [], apiFlow: null, headers: {}, wsMessage: null, graceSec: 0, channelIds: [], tags: [],
  slowThresholdMs: 1500, slowAlertAfter: 0, consecutiveSlow: 0, dependsOnMonitorId: null, createdAt: new Date(), type: "mcp", target: "http://10.0.0.1/mcp", method: "GET", expectedStatus: 200, acceptedStatuses: null, timeoutMs: 1000, regions: ["private-a", "private-b"], minRegionsFailing: 0, mcpConfig: { requiredTools: [], schemaCheck: true, toolCall: null }, mcpBaseline: null };
function configure() { configureProbes({ PROBE_SECRET: "fixture-secret", PROBE_REGIONS: JSON.stringify({ "private-a": { url: "https://probe.example/a", private: true }, "private-b": { url: "https://probe.example/b", private: true }, public: "https://probe.example/public" }) }); }
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); configureProbes({}); });
describe("MCP regional checks", () => {
  it("allows private targets only with exclusively configured private MCP probes", () => {
    configure();
    expect(usesOnlyPrivateProbes("mcp", m.regions)).toBe(true);
    for (const ids of [[], ["auto"], ["private-a", "public"], ["missing"]]) expect(usesOnlyPrivateProbes("mcp", ids)).toBe(false);
    expect(usesOnlyPrivateProbes("http", m.regions)).toBe(false);
  });

  it("lets only MCP checks reach private targets through a deployment's private region, and HTTP or TCP through the project's own probes", async () => {
    configure();
    const repo = { async enrolledProbeByRegion(_org: string, project: string, region: string) { return project === "p1" && region === "office" ? {} : null; } } as never;
    const only = (type: string, ids: string[], project = "p1") => usesOnlyPrivateRegions(repo, type, ids, "org", project);
    expect(await only("mcp", m.regions)).toBe(true);
    for (const type of ["http", "tcp"]) {
      expect(await only(type, m.regions)).toBe(false);
      expect(await only(type, ["office"])).toBe(true);
      expect(await only(type, ["office", m.regions[0]])).toBe(false);
      expect(await only(type, ["office", "auto"])).toBe(false);
      expect(await only(type, ["office"], "p2")).toBe(false);
    }
    expect(await only("postgres", ["office"])).toBe(false);
  });
  it("requires a current capability advertisement before sending a possibly mutating tool call", async () => {
    configure(); const fetcher = vi.fn(async () => Response.json({ capabilities: [] })); vi.stubGlobal("fetch", fetcher);
    expect(await runInRegion("private-a", m)).toMatchObject({ unreachable: expect.stringContaining("upgrade") });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("honours a withdrawn MCP capability even within the positive cache lifetime", async () => {
    configure();
    let posts = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ capabilities: posts ? [] : ["mcp-monitor-v2"] });
      posts++;
      return Response.json({ ok: true, mcp: observation });
    });
    expect(await runInRegion("private-a", m)).toMatchObject({ outcome: { ok: true } });
    expect(await runInRegion("private-a", m)).toMatchObject({ unreachable: expect.stringContaining("upgrade") });
    expect(posts).toBe(1);
  });
  it("signs MCP config, retains phase diagnostics and establishes a consistent multi-region schema", async () => {
    configure(); let posts = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ capabilities: ["mcp-monitor-v2"] });
      posts++;
      const headers = new Headers(init.headers), body = String(init.body);
      expect(await verifyProbe("fixture-secret", { timestamp: headers.get(TIMESTAMP_HEADER), signature: headers.get(SIGNATURE_HEADER), body })).toBe(true);
      // the declared length is signed separately so the probe can accept a large body before reading it
      expect(await verifyProbeEnvelope("fixture-secret", { timestamp: headers.get(TIMESTAMP_HEADER), envelope: headers.get(ENVELOPE_HEADER), byteLength: Buffer.byteLength(body) })).toBe(true);
      expect(await verifyProbeEnvelope("fixture-secret", { timestamp: headers.get(TIMESTAMP_HEADER), envelope: headers.get(ENVELOPE_HEADER), byteLength: Buffer.byteLength(body) + 1 })).toBe(false);
      expect(JSON.parse(body)).toMatchObject({ type: "mcp", mcpConfig: m.mcpConfig, mcpBaseline: null });
      const tools = posts === 1 ? observation.tools : [{ inputSchema: { properties: { q: { type: "string" } }, type: "object" }, name: "lookup" }];
      return Response.json({ ok: true, latencyMs: 20, mcp: { ...observation, tools } });
    }));
    const result = await measure(m);
    expect(result.out).toMatchObject({ ok: true, mcp: { toolsComplete: true, stage: "complete" } });
    expect(result.out.mcp?.regions).toHaveLength(2); expect(posts).toBe(2);
    expect(runCheck).not.toHaveBeenCalled();
  });
  it("does not permit acceptance of a baseline that disagrees between regions", async () => {
    configure();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => init?.method !== "POST" ? Response.json({ capabilities: ["mcp-monitor-v2"] }) : Response.json({ ok: true, mcp: { ...observation, tools: url.endsWith("/b") ? [] : observation.tools } })));
    expect((await measure(m)).out).toMatchObject({ ok: false, mcp: { stage: "schema", toolsComplete: false } });
  });
  it("retains degraded schema status even when every region is reachable", async () => {
    configure();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method !== "POST" ? Response.json({ capabilities: ["mcp-monitor-v2"] }) : Response.json({ ok: true, degraded: true, mcp: { ...observation, changes: ["Tool description changed"] } })));
    expect((await measure({ ...m, mcpBaseline: observation.tools })).out).toMatchObject({ ok: true, degraded: true, mcp: { changes: ["[private-a] Tool description changed", "[private-b] Tool description changed"] } });
  });
  it("retains minority-region schema drift in history without accepting an inconsistent contract", async () => {
    configure();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => init?.method !== "POST" ? Response.json({ capabilities: ["mcp-monitor-v2"] }) : Response.json(url.endsWith("/b") ? { ok: false, mcp: { ...observation, stage: "schema", tools: [], changes: ["Tool removed"], drift: [{ severity: "breaking", kind: "removed", tool: "lookup", message: "Tool removed" }] } } : { ok: true, mcp: observation })));
    const result = await measure({ ...m, mcpBaseline: observation.tools });
    expect(result.out).toMatchObject({ ok: true, mcp: { toolsComplete: false, changes: ["[private-b] Tool removed"], drift: [{ severity: "breaking", message: "[private-b] Tool removed" }] } });
  });

  it("never falls back to another location after probe failure or malformed diagnostics", async () => {
    configure();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method !== "POST" ? Response.json({ capabilities: ["mcp-monitor-v2"] }) : Response.json({ ok: true, mcp: { ...observation, stage: "invented" } })));
    expect((await measure(m)).out.inconclusive).toBe(true); expect(runCheck).not.toHaveBeenCalled();
  });
});
