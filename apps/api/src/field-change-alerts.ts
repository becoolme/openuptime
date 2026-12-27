import type { FieldAlertEvent, FieldChange, FieldValue, Monitor, RedactedFieldChange, Repo } from "@openuptime/repo";
import { appUrl } from "./email";
import { tr, type Lang } from "./mail-i18n";
import { cutText, type Notice } from "./alerts";
import { canonicalValue, changedFields, fieldValuesSchema } from "./field-changes";
import { isSecretFieldPath, redactFieldText, redactText, secretsOf } from "./diagnosis";

const REDACTED_VALUE_CHARS = 300;

/** The bound, redacted form kept in field-change history: no raw response values and no monitor credentials. */
export function redactedFieldChanges(changes: FieldChange[], secrets: string[]): RedactedFieldChange[] {
  return changes.slice(0, 10).map((c) => {
    const path = redactText(c.path, secrets).slice(0, 256);
    const hidden = isSecretFieldPath(c.path);
    const value = (v: FieldValue) => {
      if (!v.found) return { found: false };
      const text = hidden ? "[redacted]" : redactFieldText(canonicalValue(v.value), secrets).slice(0, REDACTED_VALUE_CHARS);
      return { found: true, text };
    };
    return { path, previous: value(c.previous), current: value(c.current) };
  });
}

/**
 * Called under the monitor row lock; baseline, change history and all recipient tasks commit together. Returns whether
 * delivery tasks were queued. An unchanged response writes nothing.
 */
export async function acceptFieldValues(repo: Repo, m: Monitor, values: Record<string, FieldValue>, suppressed: boolean): Promise<boolean> {
  const paths = Object.keys(values);
  if (!paths.length || !fieldValuesSchema.safeParse(values).success || paths.some(path => !m.changePaths?.includes(path))) return false;
  if (fieldValuesUnchanged(m, values)) return false;
  const previous = m.changeBaseline;
  // A text response can update $ independently; JSON subfields keep their last valid observations.
  const baseline = { ...previous, ...values };
  if (!fieldValuesSchema.safeParse(baseline).success) return false;
  const changes = changedFields(previous, values);
  const generation = (m.changeGeneration ?? 0) + 1;
  await repo.setFieldBaseline(m.id, baseline, m.changeGeneration ?? 0);
  // History is recorded whether or not a channel is configured, delivery is suppressed or the change is outside a window.
  if (changes.length) {
    await repo.recordFieldChange(m.organizationId, m.projectId, m.id, new Date(), generation,
      redactedFieldChanges(changes, secretsOf(m.target, m.headers)));
  }
  if (!changes.length || suppressed) return false;
  const event: FieldAlertEvent = { kind: "monitor.changed", changes,
    monitor: { id: m.id, projectId: m.projectId, name: m.name, target: m.target, type: "http" } };
  const eventKey = `${m.id}:field:${generation}`;
  // switched-off channels are left out rather than logged as skipped on every change, and a webhook gets field
  // changes only when it subscribes to them by name: one that takes "all events" was built for incidents
  const channels = (await repo.channelsToAlert(m.organizationId, { channelIds: m.channelIds, projectId: m.projectId }))
    .filter(channel => channel.type !== "webhook" || listsEvent(channel.config, event.kind));
  if (!channels.length) return false;
  await repo.enqueueFieldAlerts(channels.map(channel => ({ eventKey, organizationId: m.organizationId, monitorId: m.id,
    recipient: `channel:${channel.id}`, channelId: channel.id, event })));
  return true;
}

/** Whether every value read matches the stored baseline, in which case there is nothing to write or send. */
export const fieldValuesUnchanged = (m: Monitor, values: Record<string, FieldValue>) => {
  const previous = m.changeBaseline;
  return !!previous && Object.keys(values).every(path => Object.hasOwn(previous, path) && canonicalValue(previous[path]) === canonicalValue(values[path]));
};

const listsEvent = (config: unknown, kind: string) => {
  const events = (config as { events?: unknown } | null)?.events;
  return Array.isArray(events) && events.includes(kind);
};

const display = (value: FieldValue, lang: Lang) => {
  const text = value.found ? canonicalValue(value.value) : tr(lang, "Missing");
  return cutText(text, 160);
};
export function fieldChangeNotice(event: FieldAlertEvent, deliveryId: string, lang: Lang = "en"): Notice {
  const description = cutText(event.changes.map(change => `${change.path}: ${display(change.previous, lang)} → ${display(change.current, lang)}`).join("\n"), 2800);
  return { kind: event.kind, monitor: event.monitor, emoji: "🔔", title: "{name}: fields changed", body: "{changes}",
    vars: { name: event.monitor.name, changes: description }, badge: { label: "Fields changed", tone: "neutral" },
    cta: "View monitor", url: `${appUrl()}/app/monitors/${event.monitor.id}`, data: { changes: event.changes }, deliveryId };
}
