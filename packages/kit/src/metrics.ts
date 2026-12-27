/**
 * A tiny in-memory metrics registry: named counters and gauges with string labels, renderable in the Prometheus
 * text exposition format. It lives in this package so the API scheduler and the probe share one implementation.
 *
 * Counters only ever grow and gauges are set to a current value; both reset when the process restarts (and, on
 * Workers, when an isolate is recycled), which is the documented contract of the `/internal/metrics` endpoint.
 * Label values must come from bounded sets (monitor type, outcome, region id, delivery kind): a label that can
 * take a user-supplied value would grow the registry without bound.
 */
export type MetricLabels = Record<string, string>;

const escapeLabel = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

const keyOf = (name: string, labels?: MetricLabels) => {
  const entries = labels ? Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : [];
  return entries.length ? `${name}{${entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",")}}` : name;
};

export interface MetricsRegistry {
  /** Add `by` (default 1) to a counter. */
  inc(name: string, by?: number, labels?: MetricLabels): void;
  /** Set a gauge to `value` (now, by default). */
  set(name: string, value: number, labels?: MetricLabels): void;
  /** The current value of a counter or gauge, 0 when never touched. */
  get(name: string, labels?: MetricLabels): number;
  /** Every series, keyed by its rendered `name{labels}` form. */
  snapshot(): { counters: Record<string, number>; gauges: Record<string, number> };
  /** Prometheus text exposition: a TYPE line per metric family, then one line per series, sorted by series key. */
  render(): string;
  /** Forget every series (tests). */
  reset(): void;
}

export function createMetrics(): MetricsRegistry {
  const counters = new Map<string, number>();
  const gauges = new Map<string, number>();
  const family = (key: string) => key.split("{")[0];
  return {
    inc(name, by = 1, labels) {
      // a zero increment still creates the series, so an idle funnel scrapes as 0 rather than absent
      if (!Number.isFinite(by) || by < 0) return;
      const k = keyOf(name, labels);
      counters.set(k, (counters.get(k) ?? 0) + by);
    },
    set(name, value, labels) {
      if (!Number.isFinite(value)) return;
      gauges.set(keyOf(name, labels), value);
    },
    get(name, labels) {
      const k = keyOf(name, labels);
      return counters.get(k) ?? gauges.get(k) ?? 0;
    },
    snapshot() {
      return { counters: Object.fromEntries([...counters].sort(([a], [b]) => (a < b ? -1 : 1))), gauges: Object.fromEntries([...gauges].sort(([a], [b]) => (a < b ? -1 : 1))) };
    },
    render() {
      const lines: string[] = [];
      const families = new Map<string, string>();
      for (const [name, kind] of [["counters", "counter"], ["gauges", "gauge"]] as const) {
        const map = name === "counters" ? counters : gauges;
        for (const k of [...map.keys()].sort()) families.set(family(k), kind);
      }
      for (const [f, kind] of [...families].sort(([a], [b]) => (a < b ? -1 : 1))) lines.push(`# TYPE ${f} ${kind}`);
      for (const k of [...counters.keys()].sort()) lines.push(`${k} ${counters.get(k)}`);
      for (const k of [...gauges.keys()].sort()) lines.push(`${k} ${gauges.get(k)}`);
      return lines.length ? `${lines.join("\n")}\n` : "";
    },
    reset() {
      counters.clear();
      gauges.clear();
    },
  };
}

/** The process-wide registry the API and the probe write to. */
export const metrics: MetricsRegistry = createMetrics();
