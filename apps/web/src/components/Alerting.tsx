import { t } from "../lib/i18n";
import { useEffect, useState } from "react";
import { useBusy } from "@openuptime/ui/use-busy";
import { BrowserHelp, useBrowserPush } from "./BrowserPush";
import { api, ago, ApiError, type AlertDelivery, type Channel, type ChatTemplates, type ChannelMessagePreview, type InboundIntegration, type InboundIntegrationDetail, type InboundSource, type ProjectAlerting } from "../lib/api";
import { deliveryReason, deliveryState, stateClass } from "../lib/delivery";
import Modal from "@openuptime/ui/modal";
import Toggle from "@openuptime/ui/toggle";
import { useConfirm } from "@openuptime/ui/confirm";
import EmptyState from "@openuptime/ui/empty-state";
import PageHeader from "@openuptime/ui/page-header";
import { SkeletonLines } from "./Skeleton";
import { SkeletonRows } from "@openuptime/ui/skeleton";
import { isAllProjects } from "../lib/scope";
import { ProjectBadge, ScopeChip, useProjects } from "./AllProjects";
import ActionMenu from "./ActionMenu";
import { CHANNEL_TYPES, channelTypeLabel } from "../lib/channel-types";
import { copyText } from "../lib/copy";

const svg = (d: React.ReactNode) => (
  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
);
/** Generic glyphs per channel type (not brand logos). */
const ICONS: Record<Channel["type"], React.ReactNode> = {
  discord: svg(<><rect x="3" y="5" width="18" height="14" rx="5" /><path d="M8 11h.01M16 11h.01M8 15c2 1 6 1 8 0" /></>),
  teams: svg(<><rect x="3" y="5" width="18" height="14" rx="3" /><path d="M8 9h8M12 9v6" /></>),
  ntfy: svg(<><path d="M6 16V9a6 6 0 0 1 12 0v7l2 2H4l2-2M10 21h4" /></>),
  bark: svg(<><rect x="7" y="3" width="10" height="18" rx="2" /><path d="M11 18h2" /></>),
  apprise: svg(<><circle cx="12" cy="12" r="2" /><path d="M12 4v3M12 17v3M4 12h3M17 12h3M6.3 6.3l2.1 2.1M15.6 15.6l2.1 2.1M17.7 6.3l-2.1 2.1M8.4 15.6l-2.1 2.1" /></>),
  slack: svg(<path d="M9 4L7 20M17 4l-2 16M4 9h16M3.5 15h16" />),
  lark: svg(<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />),
  email: svg(<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 7l9 6 9-6" /></>),
  telegram: svg(<path d="M21 4L3 11l6 2.2L11 20l3-4.5 4.5 3.3L21 4zM9 13.2L21 4" />),
  pagerduty: svg(<><path d="M6 17V11a6 6 0 0 1 12 0v6" /><path d="M4 17h16M10 21h4" /></>),
  push: svg(<><rect x="7" y="3" width="10" height="18" rx="2" /><path d="M11 18h2" /></>),
  browser: svg(<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 9h18M7 7h.01" /></>),
  webhook: svg(<><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1" /></>),
};
const REPEATS = [5, 10, 15, 30, 60];
const VIRTUAL = "browser-here";
/** The channels a workspace gets by default carry English names; show them in the reader's language. */
const shownName = (c: Channel) => c.name === "Browser notifications" || c.name === "Mobile app" || c.name === "Email" ? t(c.name) : c.name;
/** The alerts a webhook can take; none chosen means all of them. */
const HOOK_EVENTS = [{ id: "incident.opened", label: "Down" }, { id: "incident.resolved", label: "Recovered" }, { id: "incident.escalated", label: "Escalated" }, { id: "monitor.changed", label: "Field change alerts" }, { id: "monitor.metric", label: "Metric threshold" }, { id: "monitor.metric.recovered", label: "Metric recovered" }, { id: "server.resource", label: "Server usage high" }, { id: "server.resource.recovered", label: "Server usage recovered" }];
const dest = (c: Channel) => c.type === "push" ? t("App on members' phones") : c.type === "browser" ? t("Members' browsers") : c.type === "bark" ? (c.config.url ?? "api.day.app").replace(/^https?:\/\//, "") : c.type === "ntfy" ? `${(c.config.url ?? "").replace(/^https?:\/\//, "").split("/")[0]}/${c.config.topic ?? ""}` : c.config.url?.replace(/^https?:\/\//, "") ?? c.config.to ?? (c.config.chatId ? `chat ${c.config.chatId}` : c.config.routingKey ? "routing key ••••" : "");

export default function Alerting() {
  const [items, setItems] = useState<Channel[] | null>(null);
  const [f, setF] = useState({ type: "slack" as Channel["type"], name: "", url: "", to: "", botToken: "", chatId: "", routingKey: "", secret: "", topic: "", token: "", priority: "3", deviceKey: "", tag: "", auto: false });
  const [err, setErr] = useState("");
  const [busy, run] = useBusy();
  const [removing, setRemoving] = useState("");
  const [adding, setAdding] = useState(false);
  const [editId, setEditId] = useState("");
  const [testing, setTesting] = useState("");
  const [note, setNote] = useState("");
  const [secretNote, setSecretNote] = useState("");
  const [tpl, setTpl] = useState({ opened: "", resolved: "" });
  const [tplOpen, setTplOpen] = useState(false);
  const [preview, setPreview] = useState<ChannelMessagePreview | null>(null);
  const [previewErr, setPreviewErr] = useState("");
  const [previewBusy, setPreviewBusy] = useState(false);
  const [testNote, setTestNote] = useState("");
  // message templates belong to managers: once the API refuses a preview, this person is not offered the fields
  const [tplDenied, setTplDenied] = useState(false);
  const hookBlank = { method: "POST", headers: [] as { k: string; v: string }[], events: [] as string[], template: "", contentType: "" };
  const [hook, setHook] = useState(hookBlank);
  const [log, setLog] = useState<AlertDelivery[] | null>(null);
  const [days, setDays] = useState(30);
  const [push, setPush] = useState(false);
  const [webKey, setWebKey] = useState("");
  // "All projects": every channel and delivery of the workspace, and the repeat and escalate rules every project without its own follows
  const everything = isAllProjects();
  const projects = useProjects();
  const [rules, setRules] = useState<ProjectAlerting | null>(null);
  // the workspace default, shown in a project that follows it and restored when the project switches back to it
  const [defaults, setDefaults] = useState<ProjectAlerting | null>(null);
  const [projectId, setProjectId] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [rulesErr, setRulesErr] = useState("");
  const [rulesNote, setRulesNote] = useState("");
  const [confirmUi, askConfirm] = useConfirm();
  const [inbound, setInbound] = useState<InboundIntegration[] | null>(null);
  const [inboundAdd, setInboundAdd] = useState(false);
  const [inboundForm, setInboundForm] = useState({ source: "alertmanager" as InboundSource, name: "", channelIds: [] as string[] });
  const [inboundErr, setInboundErr] = useState("");
  const [inboundIssued, setInboundIssued] = useState<{ source: InboundSource; token: string } | null>(null);
  const [inboundDetail, setInboundDetail] = useState<InboundIntegrationDetail | null>(null);
  const [inboundNote, setInboundNote] = useState("");
  const [inboundBusy, runInbound] = useBusy();
  const [savingRules, saveRulesBusy] = useBusy();
  const saveRules = () => saveRulesBusy(async () => {
    setRulesErr(""); setRulesNote("");
    if (!rules) return;
    if (rules.custom !== false && rules.escalation.some((x) => !x.channelIds.length)) { setRulesErr(t("Pick at least one channel for each level.")); return; }
    if (rules.custom !== false && rules.groupingMode === "tag" && !rules.groupingTag?.trim()) { setRulesErr(t("Pick a monitor tag to group alerts by.")); return; }
    try {
      if (everything) setRules(await api.saveDefaultAlerting(rules));
      else { const r = await api.saveProjectAlerting(projectId, rules); setRules(r); if (!r.custom) setDefaults(r); }
      setRulesNote(t("Saved"));
    } catch (e) { setRulesErr((e as Error).message); }
  });
  const [browserHelp, setBrowserHelp] = useState(false);
  const loadLog = () => api.alertLog(30).then(setLog).catch(() => setLog([]));
  const load = () => api.channels().then(setItems);
  const loadInbound = () => api.inboundIntegrations().then(setInbound).catch(() => setInbound([]));
  const bp = useBrowserPush(webKey, items, load);
  const turnOnHere = async () => { const next = await bp.turnOn(); if (next === "blocked" || next === "unsupported") setBrowserHelp(true); };
  useEffect(() => { load(); loadLog(); loadInbound(); api.config().then((c) => { setPush(!!c.push?.apns); setWebKey(c.push?.web && c.push.webKey ? c.push.webKey : ""); }).catch(() => {}); api.settings().then((s) => setDays(s.alertLogRetentionDays)).catch(() => {}); api.monitors().then((ms) => setTags([...new Set(ms.flatMap((m) => m.tags ?? []))].sort())).catch(() => {}); if (everything) api.defaultAlerting().then(setRules).catch(() => {}); else { api.defaultAlerting().then(setDefaults).catch(() => {}); api.me().then((m) => { setProjectId(m.projectId); return api.projectAlerting(m.projectId).then(setRules); }).catch(() => {}); } }, []);

  const blank = { type: "slack" as Channel["type"], name: "", url: "", to: "", botToken: "", chatId: "", routingKey: "", secret: "", topic: "", token: "", priority: "3", deviceKey: "", tag: "", auto: false };
  const openAdd = () => { setErr(""); setSecretNote(""); setEditId(""); setF(blank); setHook(hookBlank); setTpl({ opened: "", resolved: "" }); setTplOpen(false); setPreview(null); setPreviewErr(""); setTestNote(""); setAdding(true); };
  const openEdit = (c: Channel) => {
    setErr("");
    setSecretNote("");
    setEditId(c.id);
    setTpl({ opened: c.config.templates?.opened ?? "", resolved: c.config.templates?.resolved ?? "" });
    setTplOpen(!!(c.config.templates?.opened || c.config.templates?.resolved));
    setPreview(null);
    setPreviewErr("");
    setTestNote("");
    setHook({ method: c.config.method ?? "POST", headers: Object.entries(c.config.headers ?? {}).map(([k, v]) => ({ k, v })), events: c.config.events ?? [], template: c.config.template ?? "", contentType: c.config.contentType ?? "" });
    setF({ ...blank, type: c.type, name: c.name, url: c.config.url ?? "", to: c.config.to ?? "", botToken: c.config.botToken ?? "", chatId: c.config.chatId ?? "", routingKey: c.config.routingKey ?? "", secret: c.config.secret ?? "", topic: c.config.topic ?? "", token: c.config.token ?? "", priority: c.config.priority ?? "3", deviceKey: c.config.deviceKey ?? "", tag: c.config.tag ?? "", auto: !!c.autoEnable });
    setAdding(true);
  };
  const chatTemplates = (): ChatTemplates => {
    const out: ChatTemplates = {};
    if (tpl.opened.trim()) out.opened = tpl.opened;
    if (tpl.resolved.trim()) out.resolved = tpl.resolved;
    return out;
  };
  // live sample preview while editing a chat channel; it neither sends nor saves anything
  useEffect(() => {
    if (!adding || tplDenied || (f.type !== "slack" && f.type !== "lark")) { setPreview(null); setPreviewErr(""); setPreviewBusy(false); return; }
    let cancelled = false;
    setPreviewBusy(true);
    const timer = setTimeout(() => {
      api.previewChannel({ type: f.type as "slack" | "lark", templates: chatTemplates() })
        .then((p) => { if (!cancelled) { setPreview(p); setPreviewErr(""); } })
        .catch((e) => {
          if (cancelled) return;
          if (e instanceof ApiError && e.status === 403) { setTplDenied(true); return; }
          setPreview(null); setPreviewErr((e as Error).message);
        })
        .finally(() => { if (!cancelled) setPreviewBusy(false); });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [adding, editId, f.type, tpl.opened, tpl.resolved, tplDenied]);
  const sendTestFromModal = async () => {
    if (!editId) return;
    setTesting(editId);
    setTestNote("");
    setErr("");
    try { await api.testChannel(editId); setTestNote(t("Test message sent")); } catch (e) { setErr((e as Error).message); }
    setTesting("");
    loadLog();
  };
  async function add(e: React.SyntheticEvent) {
    e.preventDefault();
    setErr("");
    await run(async () => { try {
      const templates = chatTemplates();
      const chatCfg = f.type === "slack" || f.type === "lark"
        ? (templates.opened || templates.resolved ? { templates } : {})
        : {};
      const config: Record<string, unknown> =
        f.type === "email" ? { to: f.to }
        : f.type === "telegram" ? { botToken: f.botToken, chatId: f.chatId }
        : f.type === "pagerduty" ? { routingKey: f.routingKey }
        : f.type === "bark" ? { deviceKey: f.deviceKey, ...(f.url ? { url: f.url } : {}) }
        : f.type === "apprise" ? { url: f.url, tag: f.tag, token: f.token }
        : f.type === "ntfy" ? { url: f.url || "https://ntfy.sh", topic: f.topic, token: f.token, priority: f.priority }
        : f.type === "push" || f.type === "browser" ? {}
        : f.type === "webhook" ? {
          // an existing webhook's secret changes only through rotation, so a stale form cannot undo a rotation made elsewhere
          url: f.url, ...(f.secret && !editId ? { secret: f.secret } : {}),
          ...(hook.method !== "POST" ? { method: hook.method } : {}),
          ...(hook.headers.some((h) => h.k.trim()) ? { headers: Object.fromEntries(hook.headers.filter((h) => h.k.trim()).map((h) => [h.k.trim(), h.v])) } : {}),
          ...(hook.events.length && hook.events.length < HOOK_EVENTS.length ? { events: hook.events } : {}),
          ...(hook.template.trim() ? { template: hook.template, ...(hook.contentType.trim() ? { contentType: hook.contentType.trim() } : {}) } : {}),
        }
        : f.type === "lark" ? { url: f.url, ...(f.secret ? { secret: f.secret } : {}), ...chatCfg }
        : f.type === "slack" ? { url: f.url, ...chatCfg }
        : { url: f.url };
      if (editId) await api.updateChannel(editId, { name: f.name, config, autoEnable: f.auto });
      else {
        const created = await api.createChannel({ type: f.type, name: f.name, config, autoEnable: f.auto });
        // the receiver needs the generated secret to verify requests, so it is shown before the dialog closes
        if (created.type === "webhook" && created.config.secret) {
          await load();
          openEdit(created);
          setSecretNote(t("Channel added. Copy the signing secret to your receiver to verify requests."));
          return;
        }
      }
      setF(blank);
      await load();
      setAdding(false);
    } catch (e) { setErr((e as Error).message); } });
  }
  const test = async (c: Channel) => {
    setTesting(c.id);
    setNote("");
    setErr("");
    try { await api.testChannel(c.id); setNote(`${t("Test sent to")} ${c.name}`); } catch (e) { setErr(`${c.name}: ${(e as Error).message}`); }
    setTesting("");
    loadLog();
  };
  async function createInbound(e: React.SyntheticEvent) {
    e.preventDefault();
    setInboundErr("");
    await runInbound(async () => {
      try {
        const created = await api.createInboundIntegration(inboundForm);
        setInboundAdd(false);
        setInboundNote("");
        setInboundIssued({ source: created.source, token: created.token });
        setInboundForm({ source: "alertmanager", name: "", channelIds: [] });
        await loadInbound();
      } catch (e) { setInboundErr((e as Error).message); }
    });
  }
  const inspectInbound = async (id: string) => {
    setInboundErr("");
    setInboundNote("");
    try { setInboundDetail(await api.inboundIntegration(id)); } catch (e) { setInboundErr((e as Error).message); }
  };
  const toggleInbound = async (row: InboundIntegration) => {
    setInboundErr("");
    try { await api.updateInboundIntegration(row.id, { enabled: !row.enabled }); await loadInbound(); if (inboundDetail?.integration.id === row.id) await inspectInbound(row.id); } catch (e) { setInboundErr((e as Error).message); }
  };
  const rotateInbound = (row: InboundIntegration) => askConfirm({
    title: t("Create a new webhook URL"),
    message: t("The current URL stops working immediately. Whatever sends alerts here needs the new one."),
    confirmLabel: t("Rotate"),
    busyLabel: t("Rotating…"),
    cancelLabel: t("Cancel"),
    onConfirm: async () => {
      setInboundErr("");
      try {
        const rotated = await api.rotateInboundToken(row.id);
        setInboundNote("");
        setInboundIssued({ source: rotated.source, token: rotated.token });
        await loadInbound();
      } catch (e) { setInboundErr((e as Error).message); }
    },
  });
  const revokeInbound = (row: InboundIntegration) => askConfirm({
    title: t("Revoke this source"),
    message: t("Alerts sent to its webhook URL will be refused, and its open alerts are closed without a notification. This cannot be undone."),
    confirmLabel: t("Revoke"),
    busyLabel: t("Revoking…"),
    cancelLabel: t("Cancel"),
    onConfirm: async () => {
      setInboundErr("");
      try {
        await api.revokeInboundIntegration(row.id);
        await loadInbound();
        if (inboundDetail?.integration.id === row.id) setInboundDetail(null);
      } catch (e) { setInboundErr((e as Error).message); }
    },
  });
  const deleteInbound = (row: InboundIntegration) => askConfirm({
    title: t("Delete inbound source"),
    message: t("Delete this inbound integration and its alert state? Its open alerts are closed without a notification."),
    confirmLabel: t("Delete"),
    busyLabel: t("Deleting…"),
    cancelLabel: t("Cancel"),
    onConfirm: async () => {
      setInboundErr("");
      try {
        await api.deleteInboundIntegration(row.id);
        await loadInbound();
        if (inboundDetail?.integration.id === row.id) setInboundDetail(null);
      } catch (e) { setInboundErr((e as Error).message); }
    },
  });
  const sourceName = (source: InboundSource) => source === "alertmanager" ? "Alertmanager" : source === "grafana" ? "Grafana" : t("Generic JSON");
  const inboundUrl = (source: InboundSource, token: string) => `${location.origin}/api/inbound/webhook/${source}/${token}`;
  // browser notifications always have a row once the server can send them, so turning them on is where the alerts are listed
  const showBrowserRow = !!webKey && items !== null && !items.some((c) => c.type === "browser") && (bp.phase === "off" || bp.phase === "blocked");
  const rows: Channel[] = items ? (showBrowserRow ? [...items, { id: VIRTUAL, type: "browser", name: "Browser notifications", enabled: true, autoEnable: false, projectId: null, config: {} } as unknown as Channel] : items) : [];
  const enabledN = items?.filter((c) => c.enabled).length ?? 0;
  // channels an escalation level may name: the workspace default reaches every project, so only workspace-wide ones
  const targets = (items ?? []).filter((c) => !everything || c.projectId === null);
  const askRemove = (c: Channel) => askConfirm({
    title: t("Remove channel"),
    message: t("Remove this channel?"),
    confirmLabel: t("Remove"),
    busyLabel: t("Removing…"),
    cancelLabel: t("Cancel"),
    onConfirm: async () => {
      setRemoving(c.id);
      try { await api.deleteChannel(c.id); await load(); } catch (e) { setErr((e as Error).message); } finally { setRemoving(""); }
    },
  });

  return (
    <>
      <PageHeader title={<>{t("Alerting")}{everything && <ScopeChip />}</>} description={t("Where we tell you when something breaks, and when it’s back.")}
        actions={<button className="btn primary" onClick={openAdd}>{t("+ Add channel")}</button>} />
      {err && !adding && <p className="err" role="alert">{err}</p>}
      {note && <p className="ok-note">{note}</p>}
      <div className="cols">
        <div className="col">
          {bp.err && <p className="err" role="alert">{bp.err}</p>}
          {items === null && <div className="card tbl"><SkeletonRows cols={4} rows={3} /></div>}
          {items?.length === 0 && !showBrowserRow ? (
            <EmptyState title={t("No channels yet")} description={t("Add one so you hear about problems first.")}
              action={<button className="btn primary" onClick={openAdd}>{t("+ Add channel")}</button>} />
          ) : items && (
            <div className="card tbl">
              <div className="tr th ch-tr"><span>{t("Channel")}</span><span>{t("Status")}</span><span /></div>
              {rows.map((c) => {
                const virtual = c.id === VIRTUAL;
                const isBrowser = c.type === "browser";
                const device = isBrowser && !!webKey && bp.phase !== "checking" && bp.phase !== "unsupported";
                const deviceOn = device && bp.phase === "on";
                const off = device && !deviceOn;
                const statusTitle = off ? t("Turn on in this browser") : deviceOn && c.enabled ? t("Turn off in this browser") : c.enabled ? t("Pause") : t("Resume");
                const statusClick = async () => {
                  if (off) return turnOnHere();
                  if (deviceOn && c.enabled) return bp.turnOff();
                  try { await api.updateChannel(c.id, { enabled: !c.enabled }); await load(); } catch (e) { setErr((e as Error).message); }
                };
                return (
                <div className="tr ch-tr" key={c.id}>
                  <div className="nm"><span className="ri ch-ic">{ICONS[c.type] ?? c.type.slice(0, 2).toUpperCase()}</span><div><b style={{ fontWeight: 600 }} title={shownName(c)}>{shownName(c)}</b><small>{everything && !virtual && <ProjectBadge id={c.projectId} projects={projects} />}{t(channelTypeLabel(c.type))}{c.projectId && !everything ? ` · ${t("this project only")}` : ""}{c.autoEnable ? ` · ${t("on for new monitors")}` : ""}</small><small className="mono ch-dest" title={dest(c)}>{dest(c)}</small></div></div>
                  <span>
                    <button className="pill-btn" title={statusTitle} onClick={statusClick}>
                      <span className={`pill ${off ? "pending" : c.enabled ? "up" : "pending"}`}>{off ? t("Not enabled") : c.enabled ? t("Active") : t("Paused")}</span>
                    </button>
                  </span>
                  <span className="ch-a">
                    {off
                      ? <button className="btn sm primary" disabled={bp.busy} onClick={turnOnHere}>{bp.busy ? t("Turning on…") : t("Turn on")}</button>
                      : <button className="btn sm" disabled={virtual || testing === c.id} onClick={() => test(c)}>{testing === c.id ? t("Sending…") : t("Test")}</button>}
                    {!virtual && <ActionMenu busy={removing === c.id || (device && bp.busy)} items={[
                      { label: t("Edit"), run: () => openEdit(c) },
                      ...(off ? [{ label: t("Test"), run: () => test(c) }] : []),
                      ...(device ? (deviceOn ? [{ label: t("Turn off in this browser"), run: () => bp.turnOff() }] : []) : [{ label: t("Remove"), danger: true, run: () => askRemove(c) }]),
                    ]} />}
                  </span>
                </div>
                );
              })}
            </div>
          )}
        {rules && items && (
          <div className="card cc">
            <div className="cc-h"><h3>{everything ? t("Default repeat and escalate") : t("Repeat and escalate")}</h3><span className="faint" style={{ fontSize: 13 }}>{t("Until the incident is acknowledged or resolved")}</span></div>
            {everything && <p className="muted" style={{ margin: "0 0 10px" }}>{t("Every project without its own settings uses these.")}</p>}
            {!everything && (
              <Toggle style={{ marginBottom: 10 }} checked={!rules.custom} onChange={(useDefault) => setRules(useDefault ? { ...(defaults ?? rules), custom: false } : { ...rules, custom: true })} label={t("Use the workspace default")} description={t("Turn off to give this project its own settings.")} />
            )}
            <fieldset disabled={!everything && !rules.custom} style={{ border: 0, padding: 0, margin: 0, opacity: !everything && !rules.custom ? 0.6 : 1 }}>
            <label className="fld">{t("Repeat the alert")}
              <select className="in" value={rules.reminderIntervalMin ?? ""} onChange={(e) => setRules({ ...rules, reminderIntervalMin: e.target.value ? Number(e.target.value) : null })}>
                <option value="">{t("Off")}</option>
                {REPEATS.map((n) => <option key={n} value={n}>{t("Every")} {n} {t("min")}</option>)}
              </select>
            </label>
            <p className="muted" style={{ margin: "0 0 10px" }}>{t("Repeats go to mobile app channels, at most 10 times.")}</p>
            <Toggle checked={!!rules.reminderEmail} onChange={(reminderEmail) => setRules({ ...rules, reminderEmail })} label={t("Repeat by email too")} description={t("Email channels get the repeats as well.")} />
            <h4 style={{ margin: "18px 0 6px" }}>{t("Group alerts")}</h4>
            <p className="muted" style={{ margin: "0 0 10px" }}>{t("When several monitors fail together, send the first alert immediately and summarize the rest in chat channels. Webhooks, PagerDuty, email, push and MCP monitors stay per incident.")}</p>
            <label className="fld">{t("Group alerts by")}
              <select className="in" value={rules.groupingMode ?? "off"} onChange={(e) => {
                const groupingMode = e.target.value as "off" | "project" | "tag";
                setRules({ ...rules, groupingMode, ...(groupingMode === "tag" ? {} : { groupingTag: null }) });
              }}>
                <option value="off">{t("Off")}</option>
                <option value="project">{t("Project")}</option>
                <option value="tag">{t("Monitor tag")}</option>
              </select>
            </label>
            {rules.groupingMode === "tag" && (
              <label className="fld">{t("Monitor tag")}
                <input className="in" list="alert-group-tags" value={rules.groupingTag ?? ""} onChange={(e) => setRules({ ...rules, groupingTag: e.target.value })} placeholder="checkout" />
                <datalist id="alert-group-tags">{tags.map((tag) => <option key={tag} value={tag} />)}</datalist>
              </label>
            )}
            {rules.groupingMode && rules.groupingMode !== "off" && <>
              <label className="fld">{t("Update summary every")}
                <select className="in" value={rules.groupingUpdateMin ?? 5} onChange={(e) => setRules({ ...rules, groupingUpdateMin: Number(e.target.value) })}>
                  {[1, 2, 5, 10, 15, 30, 60].map((n) => <option key={n} value={n}>{n} {t("min")}</option>)}
                </select>
              </label>
              <label className="fld">{t("Repeat while still failing")}
                <select className="in" value={rules.groupingRepeatMin ?? ""} onChange={(e) => setRules({ ...rules, groupingRepeatMin: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">{t("Off")}</option>
                  {[5, 10, 15, 30, 60].map((n) => <option key={n} value={n}>{t("Every")} {n} {t("min")}</option>)}
                </select>
              </label>
              <p className="muted" style={{ margin: "0 0 10px" }}>{t("Repeats only repeat an unchanged group; a new failure or recovery is summarized at the next update.")}</p>
            </>}
            <h4 style={{ margin: "18px 0 6px" }}>{t("Escalation")}</h4>
            <p className="muted" style={{ margin: "0 0 10px" }}>{t("If nobody has acknowledged the incident after the delay, also notify these channels. Up to 3 levels.")}</p>
            {rules.escalation.map((st, i) => (
              <div className="route" key={i} style={{ alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <span>{t("After")}</span>
                <input className="in" type="number" min={1} max={1440} style={{ width: 90 }} value={st.escalateAfterMin} onChange={(e) => setRules({ ...rules, escalation: rules.escalation.map((x, j) => j === i ? { ...x, escalateAfterMin: Number(e.target.value) } : x) })} />
                <span>{t("min, notify")}</span>
                <span style={{ display: "flex", gap: 6, flexWrap: "wrap", flex: 1 }}>
                  {targets.map((c) => (
                    <button type="button" key={c.id} className={`btn sm ${st.channelIds.includes(c.id) ? "primary" : ""}`} onClick={() => setRules({ ...rules, escalation: rules.escalation.map((x, j) => j === i ? { ...x, channelIds: x.channelIds.includes(c.id) ? x.channelIds.filter((id) => id !== c.id) : [...x.channelIds, c.id] } : x) })}>{c.name}</button>
                  ))}
                </span>
                <button type="button" className="btn sm" onClick={() => setRules({ ...rules, escalation: rules.escalation.filter((_, j) => j !== i) })}>{t("Remove")}</button>
              </div>
            ))}
            {rules.escalation.length < 3 && targets.length > 0 && (
              <button type="button" className="btn sm" onClick={() => setRules({ ...rules, escalation: [...rules.escalation, { escalateAfterMin: (rules.escalation.at(-1)?.escalateAfterMin ?? 0) + 15, channelIds: [targets[0].id] }] })}>{t("+ Add level")}</button>
            )}
            </fieldset>
            {rulesErr && <p className="err" role="alert">{rulesErr}</p>}
            {rulesNote && <p className="ok-note">{rulesNote}</p>}
            <div className="formact"><button type="button" className="btn primary sm" disabled={savingRules} onClick={saveRules}>{savingRules ? t("Saving…") : t("Save changes")}</button></div>
          </div>
          )}
        <div className="card cc">
          <div className="cc-h">
            <h3>{t("Inbound alert sources")}</h3>
            {!everything && <button className="btn sm" onClick={() => { setInboundErr(""); setInboundNote(""); setInboundForm({ source: "alertmanager", name: "", channelIds: [] }); setInboundAdd(true); }}>{t("+ Add source")}</button>}
          </div>
          {inboundNote && <p className="ok-note">{inboundNote}</p>}
          {inboundErr && !inboundAdd && !inboundIssued && <p className="err" role="alert">{inboundErr}</p>}
          {inbound === null && <SkeletonLines widths={["78%", "56%"]} />}
          {(inbound?.length === 0 || everything) && <p className="muted">{t("Connect Alertmanager, Grafana or a generic JSON webhook to route external alerts to channels.")} <a href="/docs/inbound-alerts">{t("Setup guide")}</a></p>}
          {everything && <p className="muted">{t("Open a project to add a source: each source belongs to one project.")}</p>}
          {!!inbound?.length && <div className="dlog">
            {inbound.map((row) => (
              <div className="route src-row" key={row.id}>
                <div className="src-main">
                  <b style={{ fontWeight: 500 }}>{row.name}</b>
                  <small>
                    {everything && <ProjectBadge id={row.projectId} projects={projects} />}
                    {sourceName(row.source)} · {row.tokenHint} · {t("Channels")}: {row.channelIds.map((id) => (items ?? []).find((c) => c.id === id)?.name ?? id.slice(0, 8)).join(", ")}
                  </small>
                  {row.lastEventAt && <small className="faint">{t("Last event")} {ago(row.lastEventAt)}</small>}
                </div>
                <span className={`pill ${row.revokedAt ? "down" : row.enabled ? "up" : "pending"}`}>{row.revokedAt ? t("Revoked") : row.enabled ? t("Active") : t("Paused")}</span>
                <span className="ch-a">
                  <button className="btn sm" onClick={() => inspectInbound(row.id)}>{t("View alerts")}</button>
                  <ActionMenu items={row.revokedAt
                    ? [{ label: t("Delete"), danger: true, run: () => deleteInbound(row) }]
                    : [
                      { label: row.enabled ? t("Pause") : t("Resume"), run: () => toggleInbound(row) },
                      { label: t("Create a new URL"), run: () => rotateInbound(row) },
                      { label: t("Revoke"), danger: true, run: () => revokeInbound(row) },
                    ]} />
                </span>
              </div>
            ))}
          </div>}
        </div>
        <div className="card cc">
          <div className="cc-h">
            <h3>{t("Delivery log")}</h3>
            <span className="faint" style={{ fontSize: 13 }}>{t("Kept for")} {days} {t("days")} · <a href="/app/settings">{t("Change")}</a></span>
          </div>
          {log === null && <SkeletonLines widths={["82%", "64%", "74%"]} />}
          {log?.length === 0 && <p className="muted">{t("No alerts sent yet.")}</p>}
          {!!log?.length && <div className="dlog">
          {log.map((d) => {
            const state = deliveryState(d);
            const reason = deliveryReason(d);
            return (
              <div className="route" key={d.id} style={{ alignItems: "flex-start" }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <b style={{ fontWeight: 500 }}>{d.channelName}</b>
                  <small>
                    {everything && <ProjectBadge id={d.projectId} projects={projects} />}
                    {d.kind === "test" ? t("Test alert") : d.kind === "incident.opened" ? t("Down alert") : d.kind === "incident.resolved" ? t("Recovery alert") : d.kind === "incident.reminder" ? t("Reminder") : d.kind === "incident.escalated" ? t("Escalation") : d.kind === "incident.group" ? t("Group update") : d.kind === "incident.group.recovered" ? t("Group recovery") : d.kind === "monitor.changed" ? t("Field change alerts") : d.kind === "monitor.metric" ? t("Metric threshold") : d.kind === "monitor.metric.recovered" ? t("Metric recovered") : d.kind === "server.resource" ? t("Server usage high") : d.kind === "server.resource.recovered" ? t("Server usage recovered") : d.kind === "incident.muted" ? t("Down alert muted") : d.kind}
                    {d.monitorName && d.kind !== "test" ? ` · ${d.monitorName}` : ""} · {ago(d.createdAt)}
                  </small>
                  {reason && d.kind !== "incident.muted" && <small className="mono" style={{ color: state === "failed" ? "var(--down)" : "var(--muted)", wordBreak: "break-word" }}>{reason.startsWith("skipped: email allowance") ? t("Skipped: email allowance used up for this period") : reason}</small>}
                  {!!d.groupedIncidents?.length && <small className="faint" style={{ display: "block", wordBreak: "break-word" }}>
                    {t("Covered incidents")}: {d.groupedIncidents.map((inc, i) => <span key={inc.id}>{i > 0 ? ", " : ""}<a href={`/app/incidents/${inc.id}`}>{inc.monitorName}</a></span>)}
                  </small>}
                </div>
                <span className={`pill ${stateClass(state)}`}>{t(state === "sent" ? "Sent" : state === "failed" ? "Failed" : state === "skipped" ? "Skipped" : state === "muted" ? "Muted" : state === "pending" ? "Pending" : "Sending")}</span>
              </div>
            );
          })}
          </div>}
        </div>
        </div>
        <div className="col">
          <div className="card cc">
            <div className="cc-h"><h3>{t("How alerts are sent")}</h3></div>
            <div className="step"><div className="sn">1</div><div><b>{t("A monitor fails")}</b><small className="faint">{t("After the configured number of consecutive failures.")}</small></div></div>
            <div className="step"><div className="sn">2</div><div><b>{t("We notify your channels")}</b><small className="faint">{enabledN} {t("active channels receive it, unless a monitor routes to specific ones.")}</small></div></div>
            <div className="step"><div className="sn">3</div><div><b>{t("We tell you when it’s back")}</b><small className="faint">{t("A recovery message is sent when checks pass again.")}</small></div></div>
          </div>
        </div>
      </div>

      {confirmUi}
      {browserHelp && (
        <Modal onClose={() => setBrowserHelp(false)} title={t("Turn on browser notifications")}>
          <BrowserHelp phase={bp.phase} />
          <div className="formact"><button type="button" className="btn" onClick={() => setBrowserHelp(false)}>{t("Close")}</button></div>
        </Modal>
      )}

      {inboundAdd && (
        <Modal as="form" onClose={() => setInboundAdd(false)} onSubmit={createInbound} title={t("Add inbound source")}>
          {inboundErr && <p className="err" role="alert">{inboundErr}</p>}
          <label className="fld">{t("Source")}<select className="in" value={inboundForm.source} onChange={(e) => setInboundForm({ ...inboundForm, source: e.target.value as InboundSource })}>
            <option value="alertmanager">Alertmanager</option>
            <option value="grafana">Grafana</option>
            <option value="generic">{t("Generic JSON")}</option>
          </select></label>
          <label className="fld">{t("Name")}<input className="in" required maxLength={80} value={inboundForm.name} onChange={(e) => setInboundForm({ ...inboundForm, name: e.target.value })} placeholder={inboundForm.source === "alertmanager" ? "Prometheus production" : inboundForm.source === "grafana" ? "Grafana production" : t("Billing system")} /></label>
          <div className="fld">{t("Channels")}
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
              {(items ?? []).map((c) => (
                <label key={c.id} style={{ display: "flex", gap: 8, alignItems: "center", fontWeight: 400 }}>
                  <input type="checkbox" checked={inboundForm.channelIds.includes(c.id)} onChange={() => setInboundForm({ ...inboundForm, channelIds: inboundForm.channelIds.includes(c.id) ? inboundForm.channelIds.filter((id) => id !== c.id) : [...inboundForm.channelIds, c.id] })} />
                  {shownName(c)}{!c.enabled ? ` (${t("Paused")})` : ""}
                </label>
              ))}
            </div>
            {(items ?? []).length === 0
              ? <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}><small className="faint">{t("There is no channel to send these alerts to yet.")}</small><button type="button" className="btn sm" onClick={() => { setInboundAdd(false); openAdd(); }}>{t("Add a channel")}</button></div>
              : !inboundForm.channelIds.length && <small className="faint">{t("Pick at least one channel.")}</small>}
          </div>
          <p className="muted" style={{ margin: 0 }}>{t("Alerts always go to the channels picked here. The webhook URL is shown once, after you add the source.")}</p>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button type="button" className="btn" onClick={() => setInboundAdd(false)}>{t("Cancel")}</button>
            <button className="btn primary" disabled={inboundBusy || !inboundForm.name.trim() || !inboundForm.channelIds.length}>{inboundBusy ? t("Creating…") : t("Add source")}</button>
          </div>
        </Modal>
      )}

      {inboundIssued && (
        <Modal onClose={() => { setInboundIssued(null); setInboundNote(""); }} title={t("Webhook URL")}>
          <p>{t("Copy this webhook URL now. It is shown only once.")}</p>
          <pre className="show-code mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{inboundUrl(inboundIssued.source, inboundIssued.token)}</pre>
          <p className="muted">{t(inboundIssued.source === "alertmanager" ? "Add it to a receiver under webhook_configs, with send_resolved turned on." : inboundIssued.source === "grafana" ? "Create a contact point of type Webhook in Grafana and paste it as the URL." : "Send a POST request with a JSON body to this URL when an alert starts and when it ends.")} <a href={`/docs/inbound-alerts#${inboundIssued.source}`} target="_blank" rel="noopener">{t("See an example")}</a></p>
          {inboundNote && <p className="ok-note">{inboundNote}</p>}
          <div className="formact">
            <button type="button" className="btn" onClick={async () => { if (await copyText(inboundUrl(inboundIssued.source, inboundIssued.token))) setInboundNote(t("Copied")); }}>{t("Copy")}</button>
            <button type="button" className="btn primary" onClick={() => { setInboundIssued(null); setInboundNote(""); }}>{t("Done")}</button>
          </div>
        </Modal>
      )}

      {inboundDetail && (
        <Modal onClose={() => setInboundDetail(null)} title={inboundDetail.integration.name}>
          <p className="muted" style={{ marginTop: 0 }}>
            {sourceName(inboundDetail.integration.source)} · {inboundDetail.integration.tokenHint} · {inboundDetail.integration.revokedAt ? t("Revoked") : inboundDetail.integration.enabled ? t("Active") : t("Paused")}
          </p>
          <h4 className="dlg-h">{t("Current state")}</h4>
          {inboundDetail.alerts.length === 0 && <p className="muted">{t("No external alerts received yet.")}</p>}
          {inboundDetail.alerts.map((a) => (
            <div className="route" key={a.id} style={{ alignItems: "flex-start" }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <b style={{ fontWeight: 500 }}>{a.summary || a.identity}</b>
                <small>{a.identity} · {ago(a.startsAt)}</small>
                {Object.keys(a.labels).length > 0 && <small className="mono" style={{ wordBreak: "break-word" }}>{Object.entries(a.labels).map(([k, v]) => `${k}=${v}`).join(" · ")}</small>}
              </div>
              <span className={`pill ${a.state === "firing" ? "down" : "up"}`}>{a.state === "firing" ? t("Firing") : t("Resolved")}</span>
            </div>
          ))}
          <h4 className="dlg-h">{t("Deliveries")}</h4>
          {inboundDetail.deliveries.length === 0 && <p className="muted">{t("No deliveries yet.")}</p>}
          {inboundDetail.deliveries.map((d) => {
            const state = deliveryState(d);
            const reason = deliveryReason(d);
            return (
              <div className="route" key={d.id} style={{ alignItems: "flex-start" }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <b style={{ fontWeight: 500 }}>{d.channelName}</b>
                  <small>{d.kind === "incident.opened" ? t("Down alert") : d.kind === "incident.resolved" ? t("Recovery alert") : d.kind} · {ago(d.createdAt)}</small>
                  {reason && <small className="mono" style={{ color: state === "failed" ? "var(--down)" : "var(--muted)", wordBreak: "break-word" }}>{reason}</small>}
                </div>
                <span className={`pill ${stateClass(state)}`}>{t(state === "sent" ? "Sent" : state === "failed" ? "Failed" : state === "skipped" ? "Skipped" : state === "muted" ? "Muted" : state === "pending" ? "Pending" : "Sending")}</span>
              </div>
            );
          })}
          <div className="formact"><button type="button" className="btn" onClick={() => setInboundDetail(null)}>{t("Close")}</button></div>
        </Modal>
      )}

      {adding && (
        <Modal as="form" onClose={() => setAdding(false)} onSubmit={add} title={editId ? t("Edit channel") : t("Add a channel")}>
          {!editId && <div className="type-grid">
            {CHANNEL_TYPES.filter((x) => (x.id !== "push" || push) && (x.id !== "browser" || webKey)).map((x) => (
              <button type="button" key={x.id} className={`type-c ${f.type === x.id ? "on" : ""}`} onClick={() => setF({ ...f, type: x.id })}>
                <b>{x.label}</b><small>{t(x.desc)}</small>
              </button>
            ))}
          </div>}
          <label className="fld">{t("Name")}<input className="in" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={f.type === "push" ? t("Mobile app") : f.type === "browser" ? t("Browser notifications") : "#ops-alerts"} /></label>
          {(f.type === "slack" || f.type === "webhook" || f.type === "lark" || f.type === "discord" || f.type === "teams") && (
            <label className="fld">{t("Webhook URL")}<input className="in mono" type="url" required value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} placeholder={f.type === "discord" ? "https://discord.com/api/webhooks/…" : f.type === "teams" ? "https://…/workflows/…" : f.type === "lark" ? "https://open.larksuite.com/open-apis/bot/v2/hook/…" : "https://hooks.slack.com/services/…"} /></label>
          )}
          {f.type === "bark" && <>
            <label className="fld">{t("Device key")}<input className="in mono" required value={f.deviceKey} onChange={(e) => setF({ ...f, deviceKey: e.target.value })} /></label>
            <label className="fld">{t("Bark server URL (optional)")}<input className="in" type="url" value={f.url} placeholder="https://api.day.app" onChange={(e) => setF({ ...f, url: e.target.value })} /></label>
          </>}
          {f.type === "apprise" && <>
            <label className="fld">{t("Apprise API URL")}<input className="in mono" type="url" required value={f.url} placeholder="https://apprise.example.com/notify/ops" onChange={(e) => setF({ ...f, url: e.target.value })} /></label>
            <label className="fld">{t("Tags (optional)")}<input className="in" value={f.tag} onChange={(e) => setF({ ...f, tag: e.target.value })} /></label>
            <label className="fld">{t("Access token (optional)")}<input className="in" type="password" value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} /></label>
          </>}
          {f.type === "ntfy" && <>
            <label className="fld">{t("ntfy server URL")}<input className="in" type="url" value={f.url} placeholder="https://ntfy.sh" onChange={(e) => setF({ ...f, url: e.target.value })} /></label>
            <label className="fld">{t("Topic")}<input className="in" required pattern="[A-Za-z0-9_-]{1,64}" value={f.topic} onChange={(e) => setF({ ...f, topic: e.target.value })} /></label>
            <label className="fld">{t("Access token (optional)")}<input className="in" type="password" value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} /></label>
            <label className="fld">{t("Notification priority")}<select className="in" value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })}>{["1", "2", "3", "4", "5"].map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
          </>}
          {f.type === "webhook" && (editId ? (
            <div className="fld">{t("Signing secret")}
              <div style={{ display: "flex", gap: 8 }}>
                <input className="in mono" readOnly value={f.secret || t("Not set: requests are not signed")} onFocus={(e) => e.target.select()} style={{ flex: 1 }} />
                {f.secret && f.secret.startsWith("whsec_") && <button type="button" className="btn sm" onClick={() => copyText(f.secret).then((ok) => { if (ok) setSecretNote(t("Copied")); })}>{t("Copy")}</button>}
                <button type="button" className="btn sm" onClick={() => {
                  const rotate = async () => {
                    try { const ch = await api.rotateChannelSecret(editId); setF({ ...f, secret: ch.config.secret ?? "" }); setSecretNote(t("New secret created. Update your receiver.")); await load(); } catch (e) { setErr((e as Error).message); }
                  };
                  if (!f.secret) return void rotate();
                  askConfirm({
                    title: t("Rotate signing secret"),
                    message: t("Requests signed with the current secret will stop verifying. Rotate it?"),
                    confirmLabel: t("Rotate"),
                    busyLabel: t("Rotating…"),
                    cancelLabel: t("Cancel"),
                    onConfirm: rotate,
                  });
                }}>{f.secret ? t("Rotate") : t("Generate")}</button>
              </div>
              <small className="faint">{t("Each request carries webhook-id, webhook-timestamp and webhook-signature headers in the Standard Webhooks format.")}</small>
              {secretNote && <small className="ok-note">{secretNote}</small>}
            </div>
          ) : <p className="muted" style={{ margin: 0 }}>{t("A signing secret is created with the channel, so your receiver can verify each request.")}</p>)}
          {f.type === "webhook" && <>
            <div className="fld">{t("Send these alerts")}
              <div style={{ display: "flex", gap: 14, flexWrap: "wrap", marginTop: 4 }}>
                {HOOK_EVENTS.map((x) => {
                  const on = !hook.events.length || hook.events.includes(x.id);
                  return <label key={x.id} style={{ display: "flex", gap: 6, alignItems: "center", fontWeight: 400 }}><input type="checkbox" checked={on} disabled={on && hook.events.length === 1} onChange={() => {
                    const cur = hook.events.length ? hook.events : HOOK_EVENTS.map((e) => e.id);
                    const next = on ? cur.filter((e) => e !== x.id) : [...cur, x.id];
                    if (next.length) setHook({ ...hook, events: next.length === HOOK_EVENTS.length ? [] : next });
                  }} />{t(x.label)}</label>;
                })}
              </div>
              {hook.events.length === 1 && <small className="faint">{t("Keep at least one. To stop all alerts, pause the channel instead.")}</small>}
            </div>
            <details>
              <summary>{t("Request options")}</summary>
              <div style={{ display: "grid", gap: 12, marginTop: 10 }}>
                <label className="fld">{t("Method")}<select className="in" value={hook.method} onChange={(e) => setHook({ ...hook, method: e.target.value })}>{["POST", "PUT", "PATCH"].map((m) => <option key={m} value={m}>{m}</option>)}</select></label>
                <div className="fld">{t("Request headers")}
                  {hook.headers.map((r, i) => (
                    <div key={i} style={{ display: "flex", gap: 8, marginTop: 6 }}>
                      <input className="in mono" style={{ flex: 1, minWidth: 0 }} value={r.k} placeholder="Authorization" aria-label={t("Header name")} onChange={(e) => setHook({ ...hook, headers: hook.headers.map((h, j) => (j === i ? { ...h, k: e.target.value } : h)) })} />
                      <input className="in mono" style={{ flex: 2, minWidth: 0 }} value={r.v} placeholder="Bearer …" aria-label={t("Header value")} onChange={(e) => setHook({ ...hook, headers: hook.headers.map((h, j) => (j === i ? { ...h, v: e.target.value } : h)) })} />
                      <button type="button" className="btn" onClick={() => setHook({ ...hook, headers: hook.headers.filter((_, j) => j !== i) })}>{t("Remove")}</button>
                    </div>
                  ))}
                  {hook.headers.length < 10 && <div><button type="button" className="btn" style={{ marginTop: 8 }} onClick={() => setHook({ ...hook, headers: [...hook.headers, { k: "", v: "" }] })}>{t("Add header")}</button></div>}
                  <small className="faint">{t("Header values are hidden from members who are not owners or admins. Put tokens here, not in the body template.")}</small>
                </div>
                <label className="fld">{t("Body template (optional)")}
                  <textarea className="in mono" rows={6} maxLength={8000} value={hook.template} onChange={(e) => setHook({ ...hook, template: e.target.value })} placeholder={'{"text": "{{message}}", "link": "{{incident.url}}"}'} />
                  <small className="faint">{t("Leave empty to send the standard JSON payload. Placeholders: {{event}}, {{status}}, {{message}}, {{monitor.name}}, {{monitor.target}}, {{incident.title}}, {{incident.url}}, {{project.name}}, {{id}}, {{timestamp}} and {{payload}} for the whole standard payload.")}</small>
                </label>
                {hook.template.trim() && <label className="fld">{t("Content type")}<input className="in mono" value={hook.contentType} placeholder="application/json" onChange={(e) => setHook({ ...hook, contentType: e.target.value })} /></label>}
              </div>
            </details>
          </>}
          {f.type === "lark" && (
            <label className="fld">{t("Signing secret (optional)")}<input className="in mono" value={f.secret} onChange={(e) => setF({ ...f, secret: e.target.value })} /></label>
          )}
          {!tplDenied && (f.type === "slack" || f.type === "lark") && (
            <details className="tpl-sec" key={editId || "new"} open={tplOpen} onToggle={(e) => setTplOpen(e.currentTarget.open)}>
              <summary>{t("Customize incident messages")}</summary>
              <p className="muted" style={{ margin: "8px 0" }}>{t("Write your own opening and recovery messages. Leave a field empty to use the default.")}</p>
              <label className="fld">{t("Opening message")}
                <textarea className="in mono" rows={3} maxLength={4000} value={tpl.opened} onChange={(e) => setTpl({ ...tpl, opened: e.target.value })} placeholder={t("Leave empty for the default opening message")} />
              </label>
              <label className="fld">{t("Recovery message")}
                <textarea className="in mono" rows={3} maxLength={4000} value={tpl.resolved} onChange={(e) => setTpl({ ...tpl, resolved: e.target.value })} placeholder={t("Leave empty for the default recovery message")} />
              </label>
              <small className="faint">{t("Placeholders: {{project}}, {{monitor}}, {{state}}, {{time}}, {{duration}} and {{incident.url}}. The incident link is added if you leave it out.")}</small>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                {(tpl.opened || tpl.resolved) && <button type="button" className="btn sm" onClick={() => setTpl({ opened: "", resolved: "" })}>{t("Reset to default")}</button>}
                {editId && <button type="button" className="btn sm" disabled={testing === editId} onClick={sendTestFromModal}>{testing === editId ? t("Sending…") : t("Send test message")}</button>}
              </div>
              {editId && <small className="faint">{t("The test uses the saved channel. Save your changes first to test them.")}</small>}
              {testNote && <small className="ok-note">{testNote}</small>}
              <div style={{ marginTop: 10 }}>
                <b style={{ fontWeight: 600 }}>{t("Sample preview")}</b>
                <span className="faint" style={{ marginLeft: 6, fontSize: 12 }}>{previewBusy ? t("Rendering…") : t("Nothing is sent")}</span>
                {previewErr && <p className="err" role="alert">{previewErr}</p>}
                {preview && <>
                  <small className="faint" style={{ display: "block", marginTop: 6 }}>{t("Opening")}</small>
                  <pre className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", margin: "4px 0 8px", padding: 8, background: "rgba(127, 127, 127, .08)", borderRadius: 8, fontSize: 12 }}>{preview.opened}</pre>
                  <small className="faint" style={{ display: "block" }}>{t("Recovery")}</small>
                  <pre className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", margin: "4px 0 0", padding: 8, background: "rgba(127, 127, 127, .08)", borderRadius: 8, fontSize: 12 }}>{preview.resolved}</pre>
                </>}
              </div>
            </details>
          )}
          {f.type === "email" && (
            <label className="fld">{t("Email address")}<input className="in" type="email" required value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} placeholder="oncall@example.com" /></label>
          )}
          {f.type === "telegram" && (
            <>
              <label className="fld">{t("Bot token")}<input className="in mono" required value={f.botToken} onChange={(e) => setF({ ...f, botToken: e.target.value })} placeholder="123456:ABC…" /></label>
              <label className="fld">{t("Chat ID")}<input className="in mono" required value={f.chatId} onChange={(e) => setF({ ...f, chatId: e.target.value })} placeholder="-1001234567890" /></label>
            </>
          )}
          {f.type === "pagerduty" && (
            <label className="fld">{t("Routing key")}<input className="in mono" required value={f.routingKey} onChange={(e) => setF({ ...f, routingKey: e.target.value })} /></label>
          )}
          {f.type === "push" && <p className="muted" style={{ margin: 0 }}>{t("Sent to the OpenUptime app of every member of this workspace")}</p>}
          {f.type === "browser" && <p className="muted" style={{ margin: 0 }}>{t("Sent to every browser in which a member of this workspace has turned on notifications")}</p>}
          <Toggle checked={f.auto} onChange={(auto) => setF({ ...f, auto })} label={t("Turn on for new monitors")} description={t("Every monitor you create alerts this channel from the start.")} />
          {err && <p className="err" role="alert">{err}</p>}
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button type="button" className="btn" onClick={() => setAdding(false)}>{t("Cancel")}</button>
            <button className="btn primary" disabled={busy}>{busy ? (editId ? t("Saving…") : t("Adding…")) : editId ? t("Save changes") : t("Add channel")}</button>
          </div>
        </Modal>
      )}
    </>
  );
}
