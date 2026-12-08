import type { FieldAlertEvent, FieldValue, Monitor, Repo } from "@openuptime/repo";
import { appUrl } from "./email";
import { tr, type Lang } from "./mail-i18n";
import type { Notice } from "./alerts";
import { canonicalValue, changedFields, fieldValuesSchema } from "./field-changes";

/** Called under the monitor row lock; baseline and all recipient tasks commit together. */
export async function acceptFieldValues(repo: Repo, m: Monitor, values: Record<string, FieldValue>, suppressed: boolean) {
  const paths = Object.keys(values);
  if (!paths.length || !fieldValuesSchema.safeParse(values).success || paths.some(path => !m.changePaths?.includes(path))) return;
  // A text response can update $ independently; JSON subfields keep their last valid observations.
  const baseline = { ...m.changeBaseline, ...values };
  if (!fieldValuesSchema.safeParse(baseline).success) return;
  const changes = changedFields(m.changeBaseline, values);
  await repo.setFieldBaseline(m.id, baseline, m.changeGeneration ?? 0);
  if (!changes.length || suppressed) return;
  const event: FieldAlertEvent = { kind: "monitor.changed", changes,
    monitor: { id: m.id, projectId: m.projectId, name: m.name, target: m.target, type: "http" } };
  const eventKey = `${m.id}:field:${(m.changeGeneration ?? 0) + 1}`;
  const channels = await repo.channelsToAlert(m.organizationId, { channelIds: m.channelIds, projectId: m.projectId, withDisabled: true });
  await repo.enqueueFieldAlerts(channels.map(channel => ({ eventKey, organizationId: m.organizationId, monitorId: m.id,
    recipient: `channel:${channel.id}`, channelId: channel.id, event })));
}

const display = (value: FieldValue, lang: Lang) => {
  const text = value.found ? canonicalValue(value.value) : tr(lang, "Missing");
  return text.length > 160 ? text.slice(0, 157) + "…" : text;
};
export function fieldChangeNotice(event: FieldAlertEvent, deliveryId: string, lang: Lang = "en"): Notice {
  const description = event.changes.map(change => `${change.path}: ${display(change.previous, lang)} → ${display(change.current, lang)}`).join("\n").slice(0, 2800);
  return { kind: event.kind, monitor: event.monitor, emoji: "🔔", title: "{name}: fields changed", body: "{changes}",
    vars: { name: event.monitor.name, changes: description }, badge: { label: "Fields changed", tone: "neutral" },
    cta: "View monitor", url: `${appUrl()}/app/monitors/${event.monitor.id}`, data: { changes: event.changes }, deliveryId,
    dedup: deliveryId };
}
