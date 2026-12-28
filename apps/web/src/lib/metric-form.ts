import type { MonitorMetric, MonitorMetricThreshold } from "./api";

/** What the form holds while someone types: thresholds stay text, so clearing the field or typing "-" is not a zero. */
export type MetricRuleDraft = { on: boolean; threshold: string; consecutive: number; recovery: number };
export type MetricDraft = { path: string; name: string; unit: string; above: MetricRuleDraft; below: MetricRuleDraft };

const ruleDraft = (rule?: MonitorMetricThreshold): MetricRuleDraft => rule
  ? { on: true, threshold: String(rule.threshold), consecutive: rule.consecutive, recovery: rule.recovery }
  : { on: false, threshold: "", consecutive: 2, recovery: 1 };

export const metricDraft = (metric: MonitorMetric): MetricDraft =>
  ({ path: metric.path, name: metric.name, unit: metric.unit ?? "", above: ruleDraft(metric.above), below: ruleDraft(metric.below) });

export const blankMetric = (): MetricDraft => metricDraft({ path: "", name: "" });

/** The name a metric gets when none was typed: its path without the leading "$.". */
export const metricNameFor = (path: string) => path.trim().replace(/^\$\.?/, "").slice(0, 80);

/** The metrics to send, or the English text of what still needs filling in. Rows left entirely empty are dropped. */
export function metricsForSave(drafts: MetricDraft[]): { metrics: MonitorMetric[] } | { problem: string } {
  const metrics: MonitorMetric[] = [];
  for (const draft of drafts) {
    const path = draft.path.trim();
    const name = draft.name.trim();
    const unit = draft.unit.trim();
    if (!path) {
      if (name || unit || draft.above.on || draft.below.on) return { problem: "Enter a JSON path for every metric, or remove the empty one." };
      continue;
    }
    const metric: MonitorMetric = { path, name: name || metricNameFor(path) || path, ...(unit ? { unit } : {}) };
    for (const direction of ["above", "below"] as const) {
      const rule = draft[direction];
      if (!rule.on) continue;
      const threshold = Number(rule.threshold);
      if (!rule.threshold.trim() || !Number.isFinite(threshold)) return { problem: "Enter a number for every metric threshold you turned on." };
      metric[direction] = { threshold, consecutive: rule.consecutive, recovery: rule.recovery };
    }
    metrics.push(metric);
  }
  return { metrics };
}
