import { describe, expect, it } from "vitest";
import { createMetrics } from "./metrics";

describe("metrics registry", () => {
  it("counts with labels, gauges current values, and renders Prometheus text", () => {
    const m = createMetrics();
    m.inc("checks_total", 2, { outcome: "ok", type: "http" });
    m.inc("checks_total", undefined, { type: "http", outcome: "failed" });
    m.inc("checks_total", 0, { type: "http", outcome: "ok" });
    m.set("queue_depth", 7);
    m.set("queue_depth", 3);
    expect(m.get("checks_total", { type: "http", outcome: "ok" })).toBe(2);
    expect(m.get("missing")).toBe(0);
    const text = m.render();
    expect(text).toContain("# TYPE checks_total counter");
    expect(text).toContain('# TYPE queue_depth gauge');
    expect(text).toContain('checks_total{outcome="ok",type="http"} 2');
    expect(text).toContain('checks_total{outcome="failed",type="http"} 1');
    expect(text).toContain("queue_depth 3");
    expect(m.snapshot().counters).toEqual({
      'checks_total{outcome="failed",type="http"}': 1,
      'checks_total{outcome="ok",type="http"}': 2,
    });
  });

  it("escapes label values for the text format", () => {
    const m = createMetrics();
    m.inc("odd_total", 1, { region: 'a"b\\c\nd' });
    expect(m.render()).toContain('odd_total{region="a\\"b\\\\c\\nd"} 1');
  });

  it("resets and ignores negative or non-finite increments", () => {
    const m = createMetrics();
    m.inc("x_total", -1);
    m.inc("x_total", Number.NaN);
    m.inc("idle_total", 0);
    m.set("y", Number.POSITIVE_INFINITY);
    expect(m.render()).toContain("idle_total 0");
    expect(m.render()).not.toContain("x_total");
    m.inc("x_total");
    m.reset();
    expect(m.render()).toBe("");
    expect(m.get("x_total")).toBe(0);
  });
});
