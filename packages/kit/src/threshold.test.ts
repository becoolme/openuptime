import { describe, expect, it } from "vitest";
import { advanceThreshold, type ThresholdState } from "./threshold";
import { serverUsageReading } from "./server-usage";

const rule = { threshold: 90, consecutive: 3, recovery: 2 };
const start: ThresholdState = { above: 0, below: 0, active: false };

describe("sustained thresholds", () => {
  it("ignores a one-report spike and warns once a sustained streak completes", () => {
    let s = start;
    let warned = 0;
    for (const value of [95, 20, 91, 92, 93, 94]) {
      const next = advanceThreshold(s, value, rule);
      s = next.state;
      if (next.triggered) warned++;
    }
    expect(warned).toBe(1);
    expect(s.active).toBe(true);
    expect(s.above).toBe(3);
  });

  it("recovers only after the configured number of low readings, once", () => {
    let s: ThresholdState = { above: 3, below: 0, active: true };
    const results = [89, 50, 40].map((v) => { const r = advanceThreshold(s, v, rule); s = r.state; return r.recovered; });
    expect(results).toEqual([false, true, false]);
    expect(s.active).toBe(false);
  });

  it("treats an unknown reading as neither high nor low but keeps an active warning", () => {
    let r = advanceThreshold({ above: 0, below: 0, active: true }, 10, rule);
    expect(r.recovered).toBe(false);
    expect(r.state).toEqual({ above: 0, below: 1, active: true });
    r = advanceThreshold(r.state, null, rule);
    expect(r.state).toEqual({ above: 0, below: 0, active: true });
    r = advanceThreshold(r.state, undefined, rule);
    expect(r.state).toEqual({ above: 0, below: 0, active: true });
    expect(r.recovered).toBe(false);
  });
});

describe("server usage readings", () => {
  const snap = {
    metrics: { cpu: 92.5, memUsed: 91 },
    disks: [
      { mount: "/", used: 10, total: 100 },
      { mount: "/data", used: 95, total: 100 },
      { mount: "/broken", used: 1, total: 0 },
    ],
  };
  it("reads CPU, memory and each disk mount separately", () => {
    expect(serverUsageReading("cpu", "", snap, 100)).toBe(92.5);
    expect(serverUsageReading("memory", "", snap, 100)).toBe(91);
    expect(serverUsageReading("disk", "/data", snap, 100)).toBe(95);
    expect(serverUsageReading("disk", "/", snap, 100)).toBe(10);
  });
  it("returns null for unknown totals or a missing mount", () => {
    expect(serverUsageReading("memory", "", snap, 0)).toBeNull();
    expect(serverUsageReading("disk", "/missing", snap, 100)).toBeNull();
    expect(serverUsageReading("disk", "/broken", snap, 100)).toBeNull();
    expect(serverUsageReading("disk", "/data", null, 100)).toBeNull();
  });
});
