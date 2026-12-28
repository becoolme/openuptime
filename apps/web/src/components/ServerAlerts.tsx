import { useEffect, useState } from "react";
import { api, type Channel, type ServerAlerts, type ServerAlertMetric, type ServerResourceRule, type ServerResourceRuleInput } from "../lib/api";
import { t } from "../lib/i18n";
import { fmtDateTime } from "../lib/time";
import { toast } from "@openuptime/ui/toast";
import Toggle from "@openuptime/ui/toggle";
import { useHideIps } from "../lib/hide-ips";
import { SkeletonLines } from "./Skeleton";
import { channelTypeLabel } from "../lib/channel-types";

/** The eye switch that hides every address and tag on the servers pages, for screen shares and screenshots. */
export function HideIpsButton() {
  const [hidden, setHidden] = useHideIps();
  const label = hidden ? t("Show IPs and tags") : t("Hide IPs and tags");
  return (
    <button type="button" className={`icon-btn srv-eye${hidden ? " on" : ""}`} aria-pressed={hidden} aria-label={label} onClick={() => setHidden(!hidden)} title={label}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {hidden
          ? <><path d="M3 3l18 18" /><path d="M10.6 5.1A10.5 10.5 0 0 1 12 5c5 0 8.5 4.5 9.5 7a13 13 0 0 1-3 4.1M6.6 6.6C4.4 8 3 10.2 2.5 12c1 2.5 4.5 7 9.5 7 1.8 0 3.4-.6 4.8-1.4" /><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" /></>
          : <><path d="M2.5 12C3.5 9.5 7 5 12 5s8.5 4.5 9.5 7c-1 2.5-4.5 7-9.5 7s-8.5-4.5-9.5-7z" /><circle cx="12" cy="12" r="3" /></>}
      </svg>
    </button>
  );
}

let channelsOnce: Promise<Channel[]> | null = null;
const loadChannels = () => (channelsOnce ??= api.channels().catch((e) => { channelsOnce = null; throw e; }));

/**
 * Offline alerts of one server: on or off, which channels, and a one-hour mute.
 * They run on the server's heartbeat monitor, so switching off pauses it and the channels are its channels.
 */
export function OfflineAlerts({ serverId, monitorId, alerts, onChange, footerMute }: {
  serverId: string; monitorId: string | null; alerts: ServerAlerts | null; onChange: (a: ServerAlerts) => void;
  /** the mute button sits in the surrounding footer instead */
  footerMute?: boolean;
}) {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { loadChannels().then(setChannels).catch(() => setChannels([])); }, []);

  if (!monitorId || !alerts) return <p className="faint srv-al-note">{t("Offline alerts start after the server's first report.")}</p>;

  async function run(f: () => Promise<Partial<ServerAlerts>>) {
    if (busy) return;
    setBusy(true);
    try { onChange({ ...alerts!, ...(await f()) }); }
    catch (e) { toast((e as Error).message, "err"); }
    finally { setBusy(false); }
  }
  const setEnabled = (enabled: boolean) => run(async () => { await api.updateMonitor(monitorId, { paused: !enabled }); toast(enabled ? t("Offline alerts on") : t("Offline alerts off")); return { enabled }; });
  const setChannelIds = (channelIds: string[]) => run(async () => { await api.updateMonitor(monitorId, { channelIds }); return { channelIds }; });
  const mute = () => run(async () => { const r = await api.muteServer(serverId, 60); toast(t("Muted for 1 hour")); return r; });
  const unmute = () => run(async () => api.unmuteServer(serverId));

  const muted = alerts.mutedUntil && new Date(alerts.mutedUntil).getTime() > Date.now();
  const enabled = channels?.filter((c) => c.enabled) ?? [];

  return (
    <div className="srv-al">
      <Toggle checked={alerts.enabled} disabled={busy} onChange={setEnabled} label={t("Alert when the server goes offline")} description={alerts.enabled ? t("Sent after three report intervals without data.") : t("Off: the server can go offline without anyone being told.")} />

      {alerts.enabled && muted && (
        <div className="srv-al-mute">
          <span>{alerts.mutedByMaintenance
            ? t("A maintenance window holds back alerts until {t}.").replace("{t}", fmtDateTime(alerts.mutedUntil!))
            : t("Muted until {t}.").replace("{t}", fmtDateTime(alerts.mutedUntil!))}</span>
          {!alerts.mutedByMaintenance && !footerMute && <button type="button" className="btn sm" disabled={busy} onClick={unmute}>{t("Unmute")}</button>}
        </div>
      )}
      {alerts.enabled && !muted && !footerMute && (
        <div className="srv-al-mute">
          <span className="muted">{t("Going to restart or move it? Mute its alerts for an hour.")}</span>
          <button type="button" className="btn sm" disabled={busy} onClick={mute}>{t("Mute 1 hour")}</button>
        </div>
      )}

      {alerts.enabled && (
        <div className="fld srv-al-ch">
          <span>{t("Send to")} <span className="faint">({t("none selected = all channels")})</span></span>
          {channels === null && <SkeletonLines widths={[180]} height={12} />}
          {channels !== null && enabled.length === 0 && (
            <small className="faint">{t("This project has no alert channels yet.")} <a href="/app/alerting">{t("Add a channel")}</a></small>
          )}
          {enabled.map((c) => {
            const on = alerts.channelIds.includes(c.id);
            return (
              <Toggle key={c.id} checked={on} disabled={busy} label={c.name} description={t(channelTypeLabel(c.type))}
                onChange={() => setChannelIds(on ? alerts.channelIds.filter((x) => x !== c.id) : [...alerts.channelIds, c.id])} />
            );
          })}
        </div>
      )}
    </div>
  );
}

type DraftRule = ServerResourceRuleInput & { key: string };
const toDraft = (rules: ServerResourceRule[]): DraftRule[] => rules.map((r) => ({
  key: r.id, metric: r.metric, mount: r.mount, threshold: r.threshold, consecutiveReports: r.consecutiveReports, recoveryReports: r.recoveryReports, channelIds: [...r.channelIds],
}));
const draftValid = (rules: DraftRule[]) => rules.every((r) =>
  Number.isInteger(r.threshold) && r.threshold >= 1 && r.threshold <= 100
  && Number.isInteger(r.consecutiveReports) && r.consecutiveReports >= 1 && r.consecutiveReports <= 20
  && Number.isInteger(r.recoveryReports) && r.recoveryReports >= 1 && r.recoveryReports <= 20
  && (r.metric !== "disk" || r.mount.length > 0));

/**
 * Optional CPU, memory and per-mount disk rules of one server. Each rule warns after its threshold is reached for the
 * chosen number of consecutive reports, recovers after the configured low reports, and sends to its own channels.
 */
export function ResourceAlerts({ serverId, rules, disks, onChange }: {
  serverId: string; rules: ServerResourceRule[]; disks: { mount: string }[]; onChange: (rules: ServerResourceRule[]) => void;
}) {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [draft, setDraft] = useState<DraftRule[]>(() => toDraft(rules));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [metric, setMetric] = useState<ServerAlertMetric>("cpu");
  const [mount, setMount] = useState(disks[0]?.mount ?? "");
  useEffect(() => { loadChannels().then(setChannels).catch(() => setChannels([])); }, []);
  useEffect(() => { if (!dirty) setDraft(toDraft(rules)); }, [rules, dirty]);
  useEffect(() => { if (!disks.some((d) => d.mount === mount)) setMount(disks[0]?.mount ?? ""); }, [disks, mount]);

  const enabled = channels?.filter((c) => c.enabled) ?? [];
  const keyOf = (r: Pick<ServerResourceRuleInput, "metric" | "mount">) => `${r.metric}:${r.mount}`;
  const change = (next: DraftRule[]) => { setDraft(next); setDirty(true); };
  const update = (index: number, patch: Partial<DraftRule>) => change(draft.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const already = (m: string, target: string) => draft.some((r) => r.metric === m && r.mount === target);
  const canAdd = metric === "cpu" || metric === "memory" ? !already(metric, "") : !!mount && !already("disk", mount);
  const number = (value: string) => { return value.trim() === "" ? NaN : Number(value); };
  const add = () => {
    if (!canAdd) return;
    change([...draft, { key: `new-${crypto.randomUUID()}`, metric, mount: metric === "disk" ? mount : "", threshold: 90, consecutiveReports: 3, recoveryReports: 2, channelIds: [] }]);
  };
  const valid = draftValid(draft);
  async function save() {
    if (busy || !valid) return;
    setBusy(true);
    try {
      const r = await api.updateServerResourceRules(serverId, draft.map(({ key: _key, ...input }) => input));
      setDraft(toDraft(r.rules));
      setDirty(false);
      onChange(r.rules);
      toast(t("Saved"));
    } catch (e) { toast((e as Error).message, "err"); }
    finally { setBusy(false); }
  }
  const label = (r: Pick<ServerResourceRuleInput, "metric" | "mount">) =>
    r.metric === "cpu" ? t("CPU") : r.metric === "memory" ? t("Memory") : `${t("Disk")} ${r.mount}`;
  const reading = (r: DraftRule) => rules.find((saved) => keyOf(saved) === keyOf(r));

  return (
    <div className="srv-al srv-ra">
      {draft.length === 0 && <p className="faint srv-al-note">{t("No usage rules yet. Add a limit to get a warning when it stays high.")}</p>}
      {draft.map((r, i) => {
        const saved = reading(r);
        return (
          <div className="srv-rule" key={r.key}>
            <div className="srv-rule-h">
              <b>{label(r)}</b>
              {saved?.active && <span className="pill warn">{t("Warning active")}</span>}
              {saved?.current != null && <span className="faint mono">{t("Current reading")}: <b>{`${saved.current.toFixed(1)}%`}</b></span>}
              {!saved && <span className="faint">{t("Not saved yet")}</span>}
              <button type="button" className="btn sm srv-rule-rm" disabled={busy} onClick={() => change(draft.filter((_, j) => j !== i))}>{t("Remove rule")}</button>
            </div>
            <div className="srv-rule-grid">
              <label className="fld"><span>{t("Limit (%)")}</span>
                <input className="in" type="number" min={1} max={100} step={1} value={Number.isNaN(r.threshold) ? "" : r.threshold} onChange={(e) => update(i, { threshold: number(e.target.value) })} />
              </label>
              <label className="fld"><span>{t("Warn after (reports)")}</span>
                <input className="in" type="number" min={1} max={20} step={1} value={Number.isNaN(r.consecutiveReports) ? "" : r.consecutiveReports} onChange={(e) => update(i, { consecutiveReports: number(e.target.value) })} />
              </label>
              <label className="fld"><span>{t("Recover after (reports)")}</span>
                <input className="in" type="number" min={1} max={20} step={1} value={Number.isNaN(r.recoveryReports) ? "" : r.recoveryReports} onChange={(e) => update(i, { recoveryReports: number(e.target.value) })} />
              </label>
            </div>
            <small className="faint">{t("Warns when usage reaches the limit in that many reports in a row, and recovers after that many reports in a row below it.")}</small>
            <div className="fld srv-rule-ch">
              <span>{t("Send to")} <span className="faint">({t("none selected = all channels")})</span></span>
              {channels === null && <SkeletonLines widths={[180]} height={12} />}
              {channels !== null && enabled.length === 0 && (
                <small className="faint">{t("This project has no alert channels yet.")} <a href="/app/alerting">{t("Add a channel")}</a></small>
              )}
              {enabled.length > 0 && (
                <div className="srv-chks">
                  {enabled.map((c) => {
                    const on = r.channelIds.includes(c.id);
                    return (
                      <label key={c.id} className="srv-chk">
                        <input type="checkbox" checked={on} disabled={busy}
                          onChange={() => update(i, { channelIds: on ? r.channelIds.filter((x) => x !== c.id) : [...r.channelIds, c.id] })} />
                        <span>{c.name}</span><small>{t(channelTypeLabel(c.type))}</small>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        );
      })}
      <div className="srv-rule-add">
        <label className="fld"><span>{t("Resource")}</span>
          <select className="in" value={metric} onChange={(e) => setMetric(e.target.value as ServerAlertMetric)}>
            <option value="cpu">{t("CPU")}</option>
            <option value="memory">{t("Memory")}</option>
            <option value="disk" disabled={!disks.length}>{t("Disk")}</option>
          </select>
        </label>
        {metric === "disk" && (
          <label className="fld"><span>{t("Disk mount")}</span>
            <select className="in" value={mount} onChange={(e) => setMount(e.target.value)}>
              {disks.map((d) => <option key={d.mount} value={d.mount}>{d.mount}</option>)}
            </select>
          </label>
        )}
        <button type="button" className="btn" disabled={busy || !canAdd} onClick={add}>{t("Add rule")}</button>
        {!canAdd && <small className="faint">{metric === "disk" && !mount ? t("This server has not reported a disk yet.") : t("There is already a rule for this. Change it above.")}</small>}
      </div>
      {dirty && (
        <div className="srv-rule-actions">
          <small className={valid ? "faint" : "err"} role={valid ? undefined : "alert"}>{valid ? t("Your changes apply after you save.") : t("Use whole numbers: a limit from 1 to 100 and report counts from 1 to 20.")}</small>
          <button type="button" className="btn" disabled={busy} onClick={() => { setDraft(toDraft(rules)); setDirty(false); }}>{t("Discard changes")}</button>
          <button type="button" className="btn primary" disabled={busy || !valid} onClick={save}>{busy ? t("Saving…") : t("Save rules")}</button>
        </div>
      )}
    </div>
  );
}

/** Mute or unmute from the panel's footer. */
export function MuteButton({ serverId, alerts, onChange }: { serverId: string; alerts: ServerAlerts | null; onChange: (a: ServerAlerts) => void }) {
  const [busy, setBusy] = useState(false);
  if (!alerts || !alerts.enabled) return null;
  const muted = alerts.mutedUntil && new Date(alerts.mutedUntil).getTime() > Date.now();
  if (muted && alerts.mutedByMaintenance) return null;
  const go = async () => {
    setBusy(true);
    try {
      const r = muted ? await api.unmuteServer(serverId) : await api.muteServer(serverId, 60);
      if (!muted) toast(t("Muted for 1 hour"));
      onChange({ ...alerts, ...r });
    } catch (e) { toast((e as Error).message, "err"); }
    finally { setBusy(false); }
  };
  return <button type="button" className="btn" disabled={busy} onClick={go}>{muted ? t("Unmute") : t("Mute 1 hour")}</button>;
}
