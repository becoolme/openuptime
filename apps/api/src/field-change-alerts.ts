import type { FieldAlertEvent, FieldValue, Monitor, Repo } from "@openuptime/repo";
import { appUrl } from "./email";
import { tr, type Lang } from "./mail-i18n";
import { cutText, type Notice } from "./alerts";
import { canonicalValue, changedFields, fieldValuesSchema } from "./field-changes";

/**
 * Called under the monitor row lock; baseline and all recipient tasks commit together. Returns whether delivery tasks
 * were queued. An unchanged response writes nothing.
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
  await repo.setFieldBaseline(m.id, baseline, m.changeGeneration ?? 0);
  if (!changes.length || suppressed) return false;
  const event: FieldAlertEvent = { kind: "monitor.changed", changes,
    monitor: { id: m.id, projectId: m.projectId, name: m.name, target: m.target, type: "http" } };
  const eventKey = `${m.id}:field:${(m.changeGeneration ?? 0) + 1}`;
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
