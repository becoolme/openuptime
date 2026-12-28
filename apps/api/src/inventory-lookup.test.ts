import { beforeEach, describe, expect, it, vi } from "vitest";
import { InventoryApplyError, analyzeInventory, withinDeadline } from "./inventory";

// stands in for the guard's target check, which asks the system resolver
const lookup = vi.hoisted(() => vi.fn());
vi.mock("./netguard", async (original) => ({ ...(await original<typeof import("./netguard")>()), targetProblem: (_type: string, target: string) => lookup(target) }));

/** `n` services, each on a host of its own so no lookup is shared. */
const input = (n: number, extra: Record<string, unknown> = {}) => {
  const run = crypto.randomUUID().slice(0, 8);
  return {
    inventory: { source: "inventory:test", organizationId: "o", projectId: "p", updatedAt: new Date(0) } as never,
    entries: Array.from({ length: n }, (_, i) => ({ id: `s${i}`, name: `S${i}`, target: `https://h${i}-${run}.example.com/health`, ...extra })),
    current: [], plan: null, activeCount: 0, autoChannelIds: [], probeRegions: new Set<string>(),
  };
};

describe("inventory analysis against a slow resolver", () => {
  beforeEach(() => { lookup.mockReset().mockImplementation(() => new Promise(() => {})); });

  it("gives up on a lookup that never answers, as for a name that does not resolve", async () => {
    const { report } = await analyzeInventory({ ...input(4), lookupTimeoutMs: 20 });
    expect(report.additions).toHaveLength(4);
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it("refuses a flow whose steps could not all be checked", async () => {
    const apiFlow = { steps: [{ url: "https://slow-step.example.com/" }, { url: "http://127.0.0.1/" }].map((s, i) => ({ name: `Step ${i}`, method: "GET", ...s })) };
    const { report } = await analyzeInventory({ ...input(1, { target: "https://1.1.1.1/", apiFlow }), lookupTimeoutMs: 20 });
    expect(report.additions).toHaveLength(0);
    expect(report.skipped[0].error).toMatch(/could not be checked in time/);
  });

  it("stops at the deadline, a few lookups in", async () => {
    const run = withinDeadline(50, (signal) => analyzeInventory({ ...input(100), signal }));
    await expect(run).rejects.toBeInstanceOf(InventoryApplyError);
    await expect(run).rejects.toMatchObject({ code: "inventory_timeout", status: 504 });
    expect(lookup.mock.calls.length).toBeGreaterThan(0);
    expect(lookup.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it("still skips refused targets and keeps skipped rows in document order", async () => {
    lookup.mockImplementation(async (target: string) => target.startsWith("https://h1-") ? "Private address" : null);
    const asked = input(3);
    asked.entries.push({ ...asked.entries[0], id: "bad", type: "ping" } as never);
    const { report } = await analyzeInventory(asked);
    expect(report.additions.map((a) => a.sourceId)).toEqual(["s0", "s2"]);
    expect(report.skipped.map((s) => s.index)).toEqual([1, 3]);
  });
});
