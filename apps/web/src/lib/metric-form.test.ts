import { describe, expect, it } from "vitest";
import { blankMetric, metricDraft, metricsForSave } from "./metric-form";
import { zh } from "./zh";

describe("metric form", () => {
  it("round-trips a saved metric", () => {
    const saved = { path: "$.queue.depth", name: "Queue depth", unit: "jobs", above: { threshold: 100, consecutive: 3, recovery: 2 }, below: { threshold: -1.5, consecutive: 1, recovery: 1 } };
    expect(metricsForSave([metricDraft(saved)])).toEqual({ metrics: [saved] });
  });

  it("names a metric after its path instead of dropping it, and skips empty rows", () => {
    expect(metricsForSave([{ ...blankMetric(), path: " $.queue.depth " }, blankMetric()])).toEqual({ metrics: [{ path: "$.queue.depth", name: "queue.depth" }] });
  });

  it("asks for a threshold instead of saving zero", () => {
    const row = { ...blankMetric(), path: "$.depth" };
    for (const threshold of ["", " ", "-"]) {
      const result = metricsForSave([{ ...row, above: { on: true, threshold, consecutive: 2, recovery: 1 } }]);
      expect(result).toHaveProperty("problem");
      expect(zh).toHaveProperty([(result as { problem: string }).problem]);
    }
    expect(metricsForSave([{ ...row, below: { on: true, threshold: "0", consecutive: 2, recovery: 1 } }])).toMatchObject({ metrics: [{ below: { threshold: 0 } }] });
  });

  it("asks for a path when the rest of the row was filled in", () => {
    const result = metricsForSave([{ ...blankMetric(), name: "Queue depth" }]);
    expect(zh).toHaveProperty([(result as { problem: string }).problem]);
  });
});
