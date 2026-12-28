import type { MetricAlertEvent, MetricDirection, MetricRuleState, MetricThresholdRule, Monitor, MonitorMetric, MonitorMetricStates, NewMetricAlertTask, RegionResult, Repo } from "@openuptime/repo";
import { metricStateKey, pruneMetricStates } from "@openuptime/repo";
import { appUrl } from "./email";
import { effectiveRegions } from "./regions";
import { MAX_METRIC_REGIONS } from "./monitor-metric-schema";
import type { Notice } from "./alerts";

const sameRule = (a: MetricThresholdRule | undefined, b: MetricThresholdRule) => !!a
  && a.threshold === b.threshold && a.consecutive === b.consecutive && a.recovery === b.recovery;

const safe = (direction: MetricDirection, value: number, threshold: number) => direction === "above" ? value < threshold : value > threshold;

export type MetricTransition = { metric: MonitorMetric; direction: MetricDirection; region: string; value: number; at: Date };

/**
 * Advance every configured rule by one run's samples. Regions are separate dimensions: two regions can never make up
 * one consecutive streak. A missing, null, non-numeric or failed sample resets the streaks and never recovers a warning.
 */
export function advanceMonitorMetrics(m: Monitor, results: RegionResult[], at: Date, suppressed: boolean): { states: MonitorMetricStates | null; transitions: MetricTransition[] } {
  const metrics = m.metrics ?? [];
  if (!metrics.length) return { states: null, transitions: [] };
  const previous = m.metricStates ?? {};
  const next: MonitorMetricStates = {};
  const transitions: MetricTransition[] = [];
  const regions = [...new Set(effectiveRegions(m))].slice(0, MAX_METRIC_REGIONS);
  for (const metric of metrics) {
    for (const region of regions) {
      const result = results.find(row => row.region === region);
      const raw = result?.metricValues?.[metric.path];
      const value = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
      for (const direction of ["above", "below"] as const) {
        const rule = metric[direction];
        if (!rule) continue;
        const key = metricStateKey(metric.path, region, direction);
        const before = previous[key];
        // A changed threshold, streak length or recovery condition starts a new streak, but an open warning stays open.
        const base: MetricRuleState = before && sameRule(before.rule, rule)
          ? before
          : { breached: 0, clear: 0, active: before?.active === true, activeSince: before?.activeSince ?? null, rule };
        let state: MetricRuleState;
        let triggered = false;
        let recovered = false;
        if (suppressed || value == null) {
          state = { ...base, breached: 0, clear: 0, rule };
        } else if (safe(direction, value, rule.threshold)) {
          const clear = Math.min(rule.recovery, base.clear + 1);
          recovered = base.active && clear >= rule.recovery;
          state = { ...base, breached: 0, clear, active: recovered ? false : base.active, activeSince: recovered ? null : base.activeSince, rule };
        } else {
          const breached = Math.min(rule.consecutive, base.breached + 1);
          triggered = !base.active && breached >= rule.consecutive;
          state = { ...base, breached, clear: 0, active: base.active || triggered, activeSince: triggered ? at.toISOString() : base.activeSince, rule };
        }
        next[key] = state;
        if (triggered) transitions.push({ metric, direction, region, value: value!, at });
        else if (recovered) transitions.push({ metric, direction, region, value: value!, at });
      }
    }
  }
  return { states: pruneMetricStates(next, metrics, regions), transitions };
}

export function metricAlertEvent(m: Monitor, transition: MetricTransition): MetricAlertEvent {
  const triggered = transition.direction === "above"
    ? transition.value >= transition.metric.above!.threshold
    : transition.value <= transition.metric.below!.threshold;
  return {
    kind: triggered ? "monitor.metric" : "monitor.metric.recovered",
    monitor: { id: m.id, projectId: m.projectId, name: m.name, target: m.target, type: "http" },
    metric: { path: transition.metric.path, name: transition.metric.name, ...(transition.metric.unit ? { unit: transition.metric.unit } : {}) },
    region: transition.region,
    direction: transition.direction,
    value: transition.value,
    threshold: (transition.direction === "above" ? transition.metric.above! : transition.metric.below!).threshold,
    consecutive: (transition.direction === "above" ? transition.metric.above! : transition.metric.below!).consecutive,
    recovery: (transition.direction === "above" ? transition.metric.above! : transition.metric.below!).recovery,
    at: transition.at.toISOString(),
  };
}

/** Stable short key for provider deduplication and the outbox; metric paths may be longer than either accepts. */
const dedupHash = (text: string) => {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
};

/** Queue one durable task per configured channel. The caller runs this under the monitor row lock. */
export async function enqueueMetricAlerts(repo: Repo, m: Monitor, transitions: MetricTransition[]): Promise<boolean> {
  if (!transitions.length) return false;
  const channels = await repo.channelsToAlert(m.organizationId, { channelIds: m.channelIds, projectId: m.projectId });
  if (!channels.length) return false;
  const tasks: NewMetricAlertTask[] = [];
  for (const [index, transition] of transitions.entries()) {
    const event = metricAlertEvent(m, transition);
    const eventKey = `${m.id}:metric:${index}:${dedupHash(`${transition.metric.path}\u0000${transition.region}\u0000${transition.direction}\u0000${event.kind}\u0000${transition.at.toISOString()}`)}`;
    for (const channel of channels) tasks.push({ eventKey, organizationId: m.organizationId, monitorId: m.id,
      recipient: `channel:${channel.id}`, channelId: channel.id, event });
  }
  await repo.enqueueFieldAlerts(tasks);
  return true;
}

const number = (value: number) => Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)));
const withUnit = (value: number, unit?: string) => `${number(value)}${unit ? (/^[%‰°]/.test(unit) ? unit : ` ${unit}`) : ""}`;
const reading = (event: MetricAlertEvent) => withUnit(event.value, event.metric.unit);
const threshold = (event: MetricAlertEvent) => withUnit(event.threshold, event.metric.unit);

/** The warning or recovery a metric rule sends to each configured channel. */
export function metricAlertNotice(event: MetricAlertEvent, deliveryId: string): Notice {
  const triggered = event.kind === "monitor.metric";
  const above = event.direction === "above";
  // "auto" means the scheduler's own location, which has no name a reader would know
  const place = event.region === "auto" ? "" : " in {region}";
  return {
    kind: event.kind,
    monitor: event.monitor,
    emoji: triggered ? "⚠️" : "🟢",
    title: triggered ? (above ? "{name}: {metric} is at or above the threshold" : "{name}: {metric} is at or below the threshold") : "{name}: {metric} recovered",
    body: triggered ? (above ? `The reading is {value}, at or above the {threshold} threshold${place}.` : `The reading is {value}, at or below the {threshold} threshold${place}.`)
      : (above ? `The reading is back to {value}, below the {threshold} threshold${place}.` : `The reading is back to {value}, above the {threshold} threshold${place}.`),
    vars: { name: event.monitor.name, metric: event.metric.name, value: reading(event), threshold: threshold(event), region: event.region },
    badge: triggered ? { label: "Metric threshold", tone: "warn" } : { label: "Recovered", tone: "up" },
    rows: [["Current", reading(event)], ["Threshold", threshold(event)], ...(place ? [["Region", event.region] as [string, string]] : [])],
    cta: "View monitor",
    url: `${appUrl().replace(/\/+$/, "")}/app/monitors/${event.monitor.id}`,
    data: { metric: event.metric, region: event.region, direction: event.direction, value: event.value, threshold: event.threshold, consecutive: event.consecutive, recovery: event.recovery, active: triggered },
    deliveryId,
    dedup: `monitor-metric:${event.monitor.id}:${dedupHash(`${event.metric.path}\u0000${event.region}`)}:${event.direction}`,
    resolves: !triggered,
  };
}
