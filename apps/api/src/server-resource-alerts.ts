import { log } from "@openuptime/kit/logger";
import type { NewDelivery, Repo, ServerAlertMetric, ServerAlertRule, ServerAlertTransition } from "@openuptime/repo";
import { deliverNotice, Skipped, type Notice, type PushedDevices } from "./alerts";
import { appUrl } from "./email";
import { unmetered, type Entitlements } from "./entitlements";
import { orgLang, userLang, type Lang } from "./mail-i18n";

/** Delivery kinds logged for server usage rules; both are routed through the workspace's alert channel policy. */
export type ServerResourceKind = "server.resource" | "server.resource.recovered";
export const SERVER_RESOURCE_KINDS: readonly ServerResourceKind[] = ["server.resource", "server.resource.recovered"];

type Target = { id: string; projectId: string; monitorId: string | null; name: string; hostname: string };

const pct = (value: number) => `${value.toFixed(1)}%`;
const reason = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 500);

const titleKey = (kind: ServerAlertTransition["kind"], metric: ServerAlertMetric) =>
  metric === "cpu"
    ? kind === "triggered" ? "{name}: CPU usage is high" : "{name}: CPU usage recovered"
    : metric === "memory"
      ? kind === "triggered" ? "{name}: memory usage is high" : "{name}: memory usage recovered"
      : kind === "triggered" ? "{name}: disk usage is high on {mount}" : "{name}: disk usage recovered on {mount}";

const bodyKey = (kind: ServerAlertTransition["kind"], metric: ServerAlertMetric) =>
  metric === "cpu"
    ? kind === "triggered" ? "{value}% is above the {threshold}% threshold." : "CPU usage is back to {value}%, below the {threshold}% threshold."
    : metric === "memory"
      ? kind === "triggered" ? "Memory usage is {value}%, above the {threshold}% threshold." : "Memory usage is back to {value}%, below the {threshold}% threshold."
      : kind === "triggered" ? "Disk {mount} is {value}% full, above the {threshold}% threshold." : "Disk {mount} is back to {value}% full, below the {threshold}% threshold.";

/** The notice a resource warning or recovery sends to each configured channel. */
export function serverResourceNotice(server: Pick<Target, "id" | "projectId" | "monitorId" | "name" | "hostname">, transition: ServerAlertTransition): Notice {
  const { rule, kind, value } = transition;
  const resourceKind: ServerResourceKind = kind === "triggered" ? "server.resource" : "server.resource.recovered";
  const vars = { name: server.name, mount: rule.mount, value: pct(value), threshold: `${rule.threshold}%` };
  const rows: [string, string][] = [["Current", pct(value)], ["Threshold", `${rule.threshold}%`]];
  if (rule.metric === "disk") rows.push(["Mount", rule.mount]);
  return {
    kind: resourceKind,
    monitor: { id: server.monitorId ?? undefined, projectId: server.projectId, name: server.name, target: server.hostname || server.name },
    emoji: kind === "triggered" ? "⚠️" : "🟢",
    title: titleKey(kind, rule.metric),
    body: bodyKey(kind, rule.metric),
    vars,
    badge: kind === "triggered" ? { label: "Usage high", tone: "warn" } : { label: "Recovered", tone: "up" },
    rows,
    cta: "Open server",
    url: `${appUrl().replace(/\/+$/, "")}/app/servers/${server.id}`,
    data: {
      server: { id: server.id, name: server.name, hostname: server.hostname },
      resource: { metric: rule.metric, mount: rule.mount, value, threshold: rule.threshold, consecutiveReports: rule.consecutiveReports, recoveryReports: rule.recoveryReports },
      active: kind === "triggered",
    },
    dedup: `server-resource:${server.id}:${rule.id}`,
    resolves: kind === "recovered",
  };
}

type Outcome = { channel: Awaited<ReturnType<Repo["channelsToAlert"]>>[number]; status: "sent" | "failed" | "skipped"; why: string | null };

async function sendRuleNotice(repo: Repo, orgId: string, server: Target, rule: ServerAlertRule, transition: ServerAlertTransition, entitlements: Entitlements) {
  const notice = serverResourceNotice(server, transition);
  const kind = notice.kind as ServerResourceKind;
  const channels = await repo.channelsToAlert(orgId, { channelIds: rule.channelIds, projectId: server.projectId, withDisabled: true })
    .catch((e) => { log.error("server alert channels could not be loaded", e); return []; });
  if (!channels.length) return;
  const fallback: Lang = channels.some((c) => c.type === "email")
    ? await orgLang(repo, orgId).catch((e) => { log.error("alert language lookup failed; using English", e); return "en" as const; })
    : "en";
  const pushed: PushedDevices = new Map();
  const results = await Promise.all(channels.map(async (channel): Promise<Outcome> => {
    if (!channel.enabled) return { channel, status: "skipped", why: "skipped: channel disabled" };
    if (entitlements.allowAlertChannel) {
      let allowed = false;
      try {
        allowed = (await entitlements.allowAlertChannel(orgId, {
          projectId: server.projectId, monitorId: server.monitorId, incidentId: null,
          kind, at: transition.at, channelId: channel.id,
        })) === true;
      } catch (e) {
        log.error("server alert routing policy failed", { err: e, channelId: channel.id });
        return { channel, status: "skipped", why: "skipped: alert routing policy unavailable" };
      }
      if (!allowed) return { channel, status: "skipped", why: "skipped: not selected by alert routing policy" };
    }
    if (channel.type === "email") {
      const granted = await entitlements.spendEmails(orgId, 1).catch((e) => { log.error("email allowance unavailable", e); return 1; });
      if (granted < 1) return { channel, status: "skipped", why: "skipped: email allowance used up for this period" };
    }
    const to = (channel.config as { to?: string }).to;
    const lang = channel.type === "email" && to
      ? await userLang(repo, to, fallback).catch((e) => { log.error("alert language lookup failed; using fallback", e); return fallback; })
      : fallback;
    try {
      await deliverNotice(channel, notice, lang, repo, pushed);
      return { channel, status: "sent", why: null };
    } catch (e) {
      if (e instanceof Skipped) return { channel, status: "skipped", why: reason(e) };
      log.error("server usage alert delivery failed", { err: e, channelId: channel.id, channelName: channel.name, kind });
      return { channel, status: "failed", why: reason(e) };
    }
  }));
  const base = { organizationId: orgId, projectId: server.projectId, kind, incidentId: null, monitorName: server.name };
  const rows: NewDelivery[] = results.map(({ channel, status, why }) => ({
    ...base, channelId: channel.id, channelName: channel.name, channelType: channel.type,
    ok: status === "sent", status, error: why, statusMessage: status === "failed" ? `failed: ${why}` : why,
  }));
  await repo.logDeliveries(rows).catch((e) => log.error("server usage alert log failed", e));
}

/** Send the notices for the warnings and recoveries one accepted server report produced. Never throws. */
export async function notifyServerAlertTransitions(repo: Repo, orgId: string, server: Target, transitions: ServerAlertTransition[], entitlements: Entitlements = unmetered) {
  for (const transition of transitions) {
    await sendRuleNotice(repo, orgId, server, transition.rule, transition, entitlements)
      .catch((e) => log.error("server usage alert failed", { err: e, serverId: server.id, ruleId: transition.rule.id }));
  }
}
