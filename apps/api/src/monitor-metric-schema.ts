import type { MonitorMetric } from "@openuptime/repo";
import { z } from "zod";
import { jsonAssertionSchema, jsonValueAt } from "./json-assert";

/** A probe must understand metric extraction before the scheduler sends it a monitor that asks for readings. */
export const MONITOR_METRICS_CAPABILITY = "monitor-metrics-v1";
export const MAX_MONITOR_METRICS = 5;
/** Bound the state one monitor may keep: five metrics times twenty regions times two directions. */
export const MAX_METRIC_REGIONS = 20;
export const MAX_METRIC_NAME_LENGTH = 80;
export const MAX_METRIC_UNIT_LENGTH = 20;
export const MAX_METRIC_VALUES_BYTES = 8_192;

const printable = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);

const thresholdSchema = z.object({
  threshold: z.number().finite().min(-1e12).max(1e12),
  consecutive: z.number().int().min(1).max(20).default(1),
  recovery: z.number().int().min(1).max(20).default(1),
}).strict();

export const monitorMetricSchema = z.object({
  path: jsonAssertionSchema.shape.path.refine(printable, "Use printable characters"),
  name: z.string().trim().min(1).max(MAX_METRIC_NAME_LENGTH).refine(printable, "Use printable characters"),
  unit: z.string().trim().max(MAX_METRIC_UNIT_LENGTH).refine(printable, "Use printable characters").transform(value => value || undefined).optional(),
  above: thresholdSchema.optional(),
  below: thresholdSchema.optional(),
}).strict();

export const monitorMetricsSchema = z.array(monitorMetricSchema).max(MAX_MONITOR_METRICS)
  .refine(metrics => new Set(metrics.map(metric => metric.path)).size === metrics.length, "Each JSON path may appear once");

/** What an HTTP check reports back: one bounded number or an explicit gap for every configured path. */
export const metricValuesSchema = z.record(z.string().max(256), z.number().finite().nullable())
  .refine(values => Object.keys(values).length <= MAX_MONITOR_METRICS && JSON.stringify(values).length <= MAX_METRIC_VALUES_BYTES);

export const metricConfigProblem = (v: { type: string; method: string; metrics?: MonitorMetric[]; regions?: string[] }): string | null => {
  if (!v.metrics?.length) return null;
  if (v.type !== "http") return "Metric readings are available for HTTP monitors only";
  if (v.method === "HEAD") return "Metric readings need a response body; use GET instead of HEAD";
  if (new Set(v.regions ?? []).size > MAX_METRIC_REGIONS) return `Metric readings support at most ${MAX_METRIC_REGIONS} regions`;
  return null;
};

/** Read the configured numeric fields from the response body already in hand. Nothing here makes another request. */
export function readMetricValues(body: string, metrics: MonitorMetric[]): Record<string, number | null> | undefined {
  if (!metrics.length) return undefined;
  let doc: unknown;
  let valid = true;
  try { doc = JSON.parse(body); } catch { valid = false; }
  const values = Object.fromEntries(metrics.map(metric => {
    const found = valid ? jsonValueAt(doc, metric.path) : { found: false };
    return [metric.path, found.found && typeof found.value === "number" && Number.isFinite(found.value) ? found.value : null];
  }));
  return metricValuesSchema.safeParse(values).success ? values : undefined;
}
