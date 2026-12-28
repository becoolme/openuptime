import { describe, expect, it } from "vitest";
import type { Monitor, MonitorMetric, RegionResult } from "@openuptime/repo";
import { advanceMonitorMetrics, metricAlertEvent, metricAlertNotice } from "./monitor-metrics";
import { metricConfigProblem, readMetricValues } from "./monitor-metric-schema";

const metric: MonitorMetric = { path: "$.depth", name: "Queue depth", unit: "jobs", above: { threshold: 100, consecutive: 2, recovery: 1 } };

const monitor = (metrics: MonitorMetric[], regions = ["auto"]): Monitor => ({
  id: "m1", organizationId: "o1", projectId: "p1", name: "API", type: "http", target: "https://example.test",
  method: "GET", expectedStatus: 200, acceptedStatuses: null, intervalSec: 60, timeoutMs: 10000,
  failureThreshold: 3, regions, status: "up", consecutiveFailures: 0, lastCheckedAt: null, nextCheckAt: new Date(),
  paused: false, heartbeatToken: null, keyword: null, keywordMode: "contains", expectedLocation: null,
  jsonAssertions: [], apiFlow: null, headers: {}, wsMessage: null, graceSec: 0, channelIds: [], tags: [],
  slowThresholdMs: 1500, slowAlertAfter: 0, consecutiveSlow: 0, dependsOnMonitorId: null, minRegionsFailing: 0,
  createdAt: new Date(), metrics,
});

const sample = (value: number | null, region = "auto"): RegionResult => ({
  region, ok: value != null, metricValues: value == null ? undefined : { "$.depth": value },
});

const run = (values: (number | null)[]) => {
  let m = monitor([metric]);
  const kinds: string[] = [];
  for (const value of values) {
    const result = advanceMonitorMetrics(m, [sample(value)], new Date("2026-01-01T00:00:00Z"), false);
    m = { ...m, metricStates: result.states };
    for (const transition of result.transitions) kinds.push(metricAlertEvent(m, transition).kind);
  }
  return { m, kinds };
};

describe("monitor metric readings", () => {
  it("reads numeric JSON fields, keeps zero and reports missing or non-numeric values as gaps", () => {
    expect(readMetricValues('{"depth":0,"text":"12","nothing":null}', [
      { path: "$.depth", name: "Depth" },
      { path: "$.text", name: "Text" },
      { path: "$.nothing", name: "Nothing" },
      { path: "$.missing", name: "Missing" },
    ])).toEqual({ "$.depth": 0, "$.text": null, "$.nothing": null, "$.missing": null });
    expect(readMetricValues("not json", [{ path: "$.depth", name: "Depth" }])).toEqual({ "$.depth": null });
  });

  it("rejects metric configuration that cannot work", () => {
    expect(metricConfigProblem({ type: "tcp", method: "GET", metrics: [metric] })).toContain("HTTP");
    expect(metricConfigProblem({ type: "http", method: "HEAD", metrics: [metric] })).toContain("HEAD");
    expect(metricConfigProblem({ type: "http", method: "GET", metrics: [metric], regions: Array.from({ length: 21 }, (_, i) => `r${i}`) })).toContain("20");
  });

  it("warns once for two readings above 100 and recovers once after a reading below", () => {
    const { kinds } = run([90, 110, 120, 130, 80]);
    expect(kinds).toEqual(["monitor.metric", "monitor.metric.recovered"]);
  });

  it("never treats two regions as two consecutive readings", () => {
    let m = monitor([metric], ["east", "west"]);
    let first = advanceMonitorMetrics(m, [sample(110, "east"), sample(90, "west")], new Date(), false);
    m = { ...m, metricStates: first.states };
    expect(first.transitions).toEqual([]);
    let second = advanceMonitorMetrics(m, [sample(120, "east"), sample(80, "west")], new Date(), false);
    m = { ...m, metricStates: second.states };
    expect(second.transitions).toHaveLength(1);
    expect(second.transitions[0]).toMatchObject({ region: "east", direction: "above", value: 120 });
    const third = advanceMonitorMetrics(m, [sample(130, "east"), sample(70, "west")], new Date(), false);
    expect(third.transitions).toEqual([]);
  });

  it("resets the streak of a configured region that did not answer", () => {
    let m = monitor([{ ...metric, above: { threshold: 100, consecutive: 2, recovery: 1 } }], ["east", "west"]);
    const first = advanceMonitorMetrics(m, [sample(110, "east"), sample(110, "west")], new Date(), false);
    expect(first.transitions).toEqual([]);
    m = { ...m, metricStates: first.states };
    const westOnly = advanceMonitorMetrics(m, [sample(90, "east"), { region: "west", ok: false }], new Date(), false);
    expect(westOnly.transitions).toEqual([]);
    m = { ...m, metricStates: westOnly.states };
    const westAgain = advanceMonitorMetrics(m, [sample(90, "east"), sample(110, "west")], new Date(), false);
    expect(westAgain.transitions).toEqual([]);
    m = { ...m, metricStates: westAgain.states };
    const westTwo = advanceMonitorMetrics(m, [sample(90, "east"), sample(110, "west")], new Date(), false);
    expect(westTwo.transitions).toHaveLength(1);
    expect(westTwo.transitions[0]).toMatchObject({ region: "west" });
  });

  it("does not recover on a missing, null, non-numeric or failed reading", () => {
    let m = monitor([{ ...metric, above: { threshold: 100, consecutive: 1, recovery: 2 } }]);
    m = { ...m, metricStates: advanceMonitorMetrics(m, [sample(110)], new Date(), false).states };
    for (const gap of [null, 110]) {
      const next = advanceMonitorMetrics(m, gap == null ? [{ region: "auto", ok: false }] : [sample(gap)], new Date(), false);
      m = { ...m, metricStates: next.states };
      expect(next.transitions).toEqual([]);
    }
    const one = advanceMonitorMetrics(m, [sample(80)], new Date(), false);
    expect(one.transitions).toEqual([]);
    const two = advanceMonitorMetrics({ ...m, metricStates: one.states }, [sample(80)], new Date(), false);
    expect(two.transitions).toHaveLength(1);
    expect(metricAlertEvent(m, two.transitions[0]).kind).toBe("monitor.metric.recovered");
  });

  it("holds streaks during maintenance while keeping an open warning", () => {
    let m = monitor([metric]);
    const triggered = advanceMonitorMetrics(m, [sample(110), ], new Date(), false);
    const second = advanceMonitorMetrics({ ...m, metricStates: triggered.states }, [sample(120)], new Date(), false);
    m = { ...m, metricStates: second.states };
    expect(second.transitions).toHaveLength(1);
    const suppressed = advanceMonitorMetrics(m, [sample(80)], new Date(), true);
    expect(suppressed.transitions).toEqual([]);
    expect(suppressed.states![JSON.stringify(["$.depth", "auto", "above"])].active).toBe(true);
    expect(suppressed.states![JSON.stringify(["$.depth", "auto", "above"])].clear).toBe(0);
  });

  it("starts a new streak when the rule changes", () => {
    let m = monitor([metric]);
    const first = advanceMonitorMetrics(m, [sample(110)], new Date(), false);
    m = { ...m, metricStates: first.states };
    m = { ...m, metrics: [{ ...metric, above: { threshold: 120, consecutive: 2, recovery: 1 } }] };
    const next = advanceMonitorMetrics(m, [sample(110)], new Date(), false);
    expect(next.transitions).toEqual([]);
    expect(next.states![JSON.stringify(["$.depth", "auto", "above"])].breached).toBe(0);
  });

  it("supports a below rule with at-or-below threshold semantics", () => {
    let m = monitor([{ path: "$.depth", name: "Depth", below: { threshold: 10, consecutive: 1, recovery: 1 } }]);
    const first = advanceMonitorMetrics(m, [sample(10)], new Date(), false);
    expect(first.transitions).toHaveLength(1);
    m = { ...m, metricStates: first.states };
    const recovery = advanceMonitorMetrics(m, [sample(11)], new Date(), false);
    expect(recovery.transitions).toHaveLength(1);
    expect(metricAlertEvent(m, recovery.transitions[0]).kind).toBe("monitor.metric.recovered");
  });
});

describe("metric alert notice", () => {
  it("says what crossed the threshold and where it was read", () => {
    const m = monitor([metric]);
    const transition = { metric, direction: "above" as const, region: "east", value: 120, at: new Date("2026-01-01T00:00:00Z") };
    const notice = metricAlertNotice(metricAlertEvent(m, transition), "delivery-1");
    expect(notice).toMatchObject({ kind: "monitor.metric", emoji: "⚠️", badge: { label: "Metric threshold", tone: "warn" }, deliveryId: "delivery-1" });
    expect(notice.vars).toMatchObject({ metric: "Queue depth", value: "120 jobs", threshold: "100 jobs", region: "east" });
    expect(notice.body).toContain("in {region}");
    const local = metricAlertNotice(metricAlertEvent(m, { ...transition, region: "auto" }), "delivery-2");
    expect(local.body).toBe("The reading is {value}, at or above the {threshold} threshold.");
    expect(local.rows).not.toContainEqual(["Region", "auto"]);
  });
});
