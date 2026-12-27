import { useEffect, useRef, useState } from "react";
import { api, ApiError, type ServerDetail as Detail, type ServerMetricPoint, type ServerRange } from "../lib/api";
import { useHideIps } from "../lib/hide-ips";
import { useConfirm } from "@openuptime/ui/confirm";
import { t } from "../lib/i18n";
import { navigate } from "../lib/nav";
import { pollWhileVisible } from "../lib/poll";
import { fmtDateTime, fmtTime } from "../lib/time";
import { toast } from "@openuptime/ui/toast";
import { diskUse, fmtBytes, fmtRate, fmtSpan, fullestDisk, hotReasons, ipRows, maskIp, memPct, pct, platformLabel, primaryIp, serverState, since, specLabel } from "../lib/servers";
import { HideIpsButton, OfflineAlerts, ResourceAlerts } from "./ServerAlerts";
import { CommandBox, Meter, SERVER_DOCS, ServerStatus, Tile, UNINSTALL_CMD } from "./Servers";
import Segmented from "@openuptime/ui/segmented";
import EmptyState from "@openuptime/ui/empty-state";

const RANGES: { k: ServerRange; sec: number }[] = [{ k: "1h", sec: 3600 }, { k: "6h", sec: 6 * 3600 }, { k: "24h", sec: 86400 }, { k: "7d", sec: 7 * 86400 }];

type Series = { label: string; cls: string; get: (p: ServerMetricPoint) => number };

/** A line chart over the selected range, with a gap where reports are missing and a readout on hover. */
function Chart({ title, points, series, from, to, stepSec, fmt, max, warnings = [], notes = [] }: {
  title: string; points: ServerMetricPoint[]; series: Series[]; from: number; to: number; stepSec: number; fmt: (v: number) => string; max?: number; warnings?: string[]; notes?: string[];
}) {
  const W = 600, H = 150;
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const ts = points.map((p) => new Date(p.t).getTime());
  const top = max ?? Math.max(1, ...points.flatMap((p) => series.map((s) => s.get(p)))) * 1.15;
  const x = (tm: number) => ((tm - from) / Math.max(1, to - from)) * W;
  const y = (v: number) => H - (Math.min(top, Math.max(0, v)) / top) * (H - 4) - 2;
  const path = (s: Series) => {
    let d = "";
    points.forEach((p, i) => {
      const gap = i === 0 || ts[i] - ts[i - 1] > stepSec * 2500;
      d += `${gap ? "M" : "L"}${x(ts[i]).toFixed(1)},${y(s.get(p)).toFixed(1)}`;
    });
    return d;
  };
  const onMove = (e: React.MouseEvent) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r || !points.length) return;
    const tm = from + ((e.clientX - r.left) / r.width) * (to - from);
    let best = 0;
    ts.forEach((v, i) => { if (Math.abs(v - tm) < Math.abs(ts[best] - tm)) best = i; });
    setHover(best);
  };
  const hp = hover !== null ? points[hover] : null;
  const last = points[points.length - 1];
  return (
    <div className="card cc srv-chart">
      <div className="srv-chart-h">
        <h4>{title}</h4>
        <div className="srv-legend">
          {series.map((s) => <span key={s.label}><i className={s.cls} />{s.label} <b className="mono">{(hp ?? last) ? fmt(s.get((hp ?? last)!)) : "—"}</b></span>)}
        </div>
      </div>
      {notes.length > 0 && <div className="srv-chart-notes">{notes.map((n) => <span key={n}>{n}</span>)}</div>}
      {warnings.length > 0 && <div className="srv-chart-warn" role="status">{warnings.map((w) => <span key={w}>{w}</span>)}</div>}
      {points.length === 0 ? <div className="srv-chart-empty faint">{t("No data in this range")}</div> : (
        <div className="srv-plot">
          <svg ref={ref} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
            {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={0} x2={W} y1={H * f} y2={H * f} className="grid" vectorEffect="non-scaling-stroke" />)}
            {series.map((s) => <path key={s.label} d={path(s)} className={`ln ${s.cls}`} vectorEffect="non-scaling-stroke" />)}
            {hp && <line x1={x(ts[hover!])} x2={x(ts[hover!])} y1={0} y2={H} className="cursor" vectorEffect="non-scaling-stroke" />}
          </svg>
          <span className="srv-top faint mono">{fmt(top)}</span>
          {hp && <span className="srv-at faint mono">{fmtDateTime(hp.t)}</span>}
        </div>
      )}
      <div className="ax"><span>{fmtTime(from)}</span><span>{fmtTime(to)}</span></div>
    </div>
  );
}

export default function ServerDetail({ id }: { id: string }) {
  const [range, setRange] = useState<ServerRange>("1h");
  const [s, setS] = useState<Detail | null>(null);
  const [err, setErr] = useState("");
  const [name, setName] = useState("");
  const [tags, setTags] = useState("");
  const [hide] = useHideIps();
  const [saving, setSaving] = useState(false);
  const [confirmUi, askConfirm] = useConfirm();
  const [upgrade, setUpgrade] = useState<string | null>(null);

  const load = () => api.server(id, range).then((d) => { setS(d); setErr(""); }).catch((e) => setErr((e as Error).message));
  useEffect(() => { load(); return pollWhileVisible(load, 30_000); }, [id, range]);
  useEffect(() => { if (s) setName(s.name); }, [s?.id, s?.name]);
  useEffect(() => { if (s) setTags(s.tags.join(", ")); }, [s?.id, s?.tags.join(",")]);
  // the side panel's Edit link lands on the settings card once it is rendered
  useEffect(() => { if (s && location.hash.length > 1) document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: "start" }); }, [!!s]);

  if (err && !s) return <><p className="crumb-back"><a href="/app/servers" className="muted">{t("← Servers")}</a></p><p className="err" role="alert">{err}</p></>;
  if (!s) return <DetailSkeleton />;

  const m = s.snapshot?.metrics;
  const disk = diskUse(s.snapshot?.disks ?? []);
  const fullest = fullestDisk(s.snapshot?.disks ?? []);
  const st = serverState(s);
  const ips = ipRows(s.snapshot);
  const ip = primaryIp(s);
  const usageNotes = (metric: "cpu" | "memory" | "disk") => s.resourceRules.filter((r) => r.metric === metric).map((r) => {
    const value = r.current == null ? "—" : `${r.current.toFixed(1)}%`;
    const threshold = `${r.threshold}%`;
    return r.metric === "disk"
      ? t("Disk {mount}: {value} (limit {threshold})").replace("{mount}", r.mount).replace("{value}", value).replace("{threshold}", threshold)
      : r.metric === "cpu"
        ? t("CPU: {value} (limit {threshold})").replace("{value}", value).replace("{threshold}", threshold)
        : t("Memory: {value} (limit {threshold})").replace("{value}", value).replace("{threshold}", threshold);
  });
  const usageWarnings = (metric: "cpu" | "memory" | "disk") => s.resourceRules.filter((r) => r.active && r.metric === metric).map((r) => {
    const value = r.current == null ? "—" : `${r.current.toFixed(1)}%`;
    const threshold = `${r.threshold}%`;
    return r.metric === "disk"
      ? t("Warning: disk {mount} {value} (threshold {threshold}%)").replace("{mount}", r.mount).replace("{value}", value).replace("{threshold}", threshold)
      : r.metric === "cpu"
        ? t("Warning: CPU {value} (threshold {threshold}%)").replace("{value}", value).replace("{threshold}", threshold)
        : t("Warning: memory {value} (threshold {threshold}%)").replace("{value}", value).replace("{threshold}", threshold);
  });
  const showIp = (v: string) => (hide ? maskIp(v) : v);
  const tagList = [...new Set(tags.split(",").map((x) => x.trim()).filter(Boolean))];
  const tagsChanged = tagList.join(",") !== s.tags.join(",");
  const head = [
    platformLabel(s), s.cpuModel, specLabel(s),
    ip && (ips.length > 1 ? t("{ip} and {n} more addresses").replace("{ip}", showIp(ip)).replace("{n}", String(ips.length - 1)) : showIp(ip)),
    s.lastSeenAt && t("last report {d}").replace("{d}", since(s.lastSeenAt)),
  ].filter(Boolean).join(" · ");
  const to = Date.now();
  const from = to - (RANGES.find((r) => r.k === range)?.sec ?? 3600) * 1000;
  const common = { points: s.points, from, to, stepSec: s.stepSec };

  async function save(patch: { name?: string; tags?: string[]; intervalSec?: number }) {
    setSaving(true);
    setUpgrade(null);
    try {
      await api.updateServer(id, patch);
      toast(t("Saved"));
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.code === "interval_not_allowed") setUpgrade(e.upgradeUrl ?? "");
      else toast((e as Error).message, "err");
    } finally { setSaving(false); }
  }
  async function remove() {
    try { await api.deleteServer(id); navigate("/app/servers"); }
    catch (e) { toast((e as Error).message, "err"); }
  }
  const askRemove = () => askConfirm({
    title: t("Delete server"),
    message: t("Delete this server and its history? If the agent is still installed, the server comes back at its next report."),
    confirmLabel: t("Delete"),
    busyLabel: t("Deleting…"),
    cancelLabel: t("Cancel"),
    onConfirm: remove,
  });

  return (
    <>
      <p className="crumb-back"><a href="/app/servers" className="muted">{t("← Servers")}</a></p>
      <div className="ph">
        <div>
          <div className="ph-title"><h1>{s.name}</h1><ServerStatus s={s} /></div>
          <p className="muted mono srv-head" style={{ marginTop: 6 }}>{head || s.hostname}</p>
        </div>
        <div className="ph-actions">
          <HideIpsButton />
          <Segmented className="srv-range" label={t("Time range")} value={range} onChange={setRange} options={RANGES.map((r) => ({ value: r.k, label: r.k }))} />
        </div>
      </div>

      {st === "offline" && (
        <div className="srv-banner bad" style={{ marginBottom: 18 }}>
          <b>{t("Offline for {d}").replace("{d}", fmtSpan((Date.now() - new Date(s.lastSeenAt!).getTime()) / 1000))}</b>
          {" "}{t("No report for three intervals in a row. The values below are from the last one.")}
        </div>
      )}
      {st === "hot" && <div className="srv-banner warn" style={{ marginBottom: 18 }}><b>{t("High usage")}</b> · {hotReasons(s).join(" · ")}</div>}
      {m ? (
        <div className="srv-tiles wide">
          <Tile k={t("CPU")} value={`${m.cpu.toFixed(1)}%`} bar={m.cpu} sub={`${t("{n} cores").replace("{n}", String(s.cores))} · ${t("load")} ${m.load1.toFixed(2)} · ${m.load5.toFixed(2)} · ${m.load15.toFixed(2)}`} />
          <Tile k={t("Memory")} value={`${Math.round(memPct(s))}%`} bar={memPct(s)} sub={`${fmtBytes(m.memUsed)} / ${fmtBytes(s.memTotal)} · ${fmtBytes(m.memCached)} ${t("cache")}`} />
          <Tile k={t("Disk")} value={fullest ? `${Math.round(fullest.pct)}%` : "—"} bar={fullest?.pct ?? 0} sub={fullest ? `${t("Fullest mount {m}").replace("{m}", fullest.mount)} · ${fmtBytes(fullest.total - fullest.used)} ${t("free")}` : t("No disks reported")} />
          <Tile k={t("Uptime")} value={fmtSpan(s.snapshot?.uptimeSec)} sub={`${t("agent")} ${s.agentVersion || "—"}`} />
        </div>
      ) : <EmptyState style={{ marginBottom: 24 }} description={t("Waiting for the first report.")} />}

      <div className="srv-charts">
        <Chart title={t("CPU")} {...common} max={100} fmt={(v) => `${v.toFixed(1)}%`} series={[{ label: t("CPU"), cls: "c1", get: (p) => p.cpu }]} warnings={usageWarnings("cpu")} notes={usageNotes("cpu")} />
        <Chart title={t("Memory")} {...common} max={Math.max(1, s.memTotal)} fmt={fmtBytes} series={[{ label: t("Used"), cls: "c1", get: (p) => p.memUsed }, ...(s.swapTotal ? [{ label: t("Swap"), cls: "c2", get: (p: ServerMetricPoint) => p.swapUsed }] : [])]} warnings={usageWarnings("memory")} notes={usageNotes("memory")} />
        <Chart title={t("Network")} {...common} fmt={fmtRate} series={[{ label: t("In"), cls: "c1", get: (p) => p.netRxBps }, { label: t("Out"), cls: "c2", get: (p) => p.netTxBps }]} />
        <Chart title={t("Disk I/O")} {...common} fmt={fmtRate} series={[{ label: t("Read"), cls: "c1", get: (p) => p.diskReadBps }, { label: t("Write"), cls: "c2", get: (p) => p.diskWriteBps }]} />
        <Chart title={t("Disk usage")} {...common} max={Math.max(1, disk.total)} fmt={fmtBytes} series={[{ label: t("Used"), cls: "c1", get: (p) => p.diskUsed }]} warnings={usageWarnings("disk")} notes={usageNotes("disk")} />
        <Chart title={t("Load")} {...common} fmt={(v) => v.toFixed(2)} series={[{ label: "1m", cls: "c1", get: (p) => p.load1 }]} />
      </div>

      <div className="cols srv-cols">
        <div className="card cc">
          <div className="cc-h"><h3>{t("Disks")}</h3><span className="faint">{s.snapshot?.disks.length ?? 0}</span></div>
          <div className="tbl srv-sub">
            {(s.snapshot?.disks ?? []).map((d) => (
              <div key={d.mount} className="tr" style={{ gridTemplateColumns: "minmax(0,1.4fr) minmax(0,1fr) minmax(0,1fr)" }}>
                <div><b className="mono">{d.mount}</b><small>{d.device} · {d.fs}</small></div>
                <Meter value={pct(d.used, d.total)} />
                <span className="mono muted">{fmtBytes(d.used)} / {fmtBytes(d.total)}</span>
              </div>
            ))}
          </div>
        </div>
        <div className="card cc">
          <div className="cc-h"><h3>{t("Network interfaces")}</h3><span className="faint">{s.snapshot?.interfaces.length ?? 0}</span></div>
          <div className="tbl srv-sub">
            {(s.snapshot?.interfaces ?? []).map((i) => (
              <div key={i.name} className="tr" style={{ gridTemplateColumns: "minmax(0,1fr) minmax(0,1.6fr)" }}>
                <div><b className="mono">{i.name}</b><small>{i.mac || "—"}</small><small>↓ {fmtRate(i.rxBps)} ↑ {fmtRate(i.txBps)}</small></div>
                <div className="srv-ips">
                  {i.ipv4.map((ip) => <div key={ip} className="srv-ip"><span className="faint">IPv4</span><span className="mono">{showIp(ip)}</span></div>)}
                  {i.ipv6.map((ip) => <div key={ip} className="srv-ip"><span className="faint">IPv6</span><span className="mono">{showIp(ip)}</span></div>)}
                  {!i.ipv4.length && !i.ipv6.length && <span className="faint">{t("No addresses")}</span>}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="cols srv-cols">
        <div className="card cc">
          <div className="cc-h"><h3>{t("System")}</h3></div>
          <div className="kv">
            <div><span>{t("Host name")}</span><b className="mono">{s.hostname || "—"}</b></div>
            <div><span>{t("Platform")}</span><b>{platformLabel(s) || "—"}</b></div>
            <div><span>{t("Kernel")}</span><b className="mono">{s.kernel || "—"}</b></div>
            <div><span>{t("Architecture")}</span><b className="mono">{s.arch || "—"}</b></div>
            <div><span>{t("CPU")}</span><b>{s.cpuModel || "—"} · {t("{n} cores").replace("{n}", String(s.cores))}</b></div>
            <div><span>{t("Memory")}</span><b>{fmtBytes(s.memTotal)}{s.swapTotal ? ` + ${fmtBytes(s.swapTotal)} ${t("swap")}` : ""}</b></div>
            <div><span>{t("Booted")}</span><b>{s.bootTime ? fmtDateTime(s.bootTime) : "—"}</b></div>
            <div><span>{t("Agent")}</span><b className="mono">{s.agentVersion || "—"}</b></div>
            <div title={t("Servers are told apart by this ID. Cloned machines that share it report as one server.")}><span>{t("Machine ID")}</span><b className="mono">{s.machineId}</b></div>
            <div><span>{t("Added")}</span><b>{fmtDateTime(s.createdAt)}</b></div>
          </div>
        </div>
        <div className="srv-stack">
        <div className="card cc" id="usage-alerts">
          <div className="cc-h"><h3>{t("Usage alerts")}</h3></div>
          <ResourceAlerts serverId={s.id} rules={s.resourceRules} disks={s.snapshot?.disks ?? []} onChange={(resourceRules) => setS((d) => (d ? { ...d, resourceRules } : d))} />
        </div>
        <div className="card cc" id="alerts">
          <div className="cc-h"><h3>{t("Offline alerts")}</h3></div>
          <OfflineAlerts serverId={s.id} monitorId={s.monitorId} alerts={s.alerts} onChange={(alerts) => setS((d) => (d ? { ...d, alerts } : d))} />
        </div>
        <div className="card cc" id="settings">
          <div className="cc-h"><h3>{t("Settings")}</h3></div>
          <form className="srv-form" onSubmit={(e) => { e.preventDefault(); if (name.trim() && name !== s.name) save({ name: name.trim() }); }}>
            <label className="fld"><span>{t("Name")}</span>
              <div style={{ display: "flex", gap: 8 }}><input className="in" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /><button className="btn" disabled={saving || !name.trim() || name === s.name}>{t("Save")}</button></div>
            </label>
          </form>
          <form className="srv-form" onSubmit={(e) => { e.preventDefault(); if (tagsChanged) save({ tags: tagList }); }}>
            <label className="fld"><span>{t("Tags")}</span>
              <div style={{ display: "flex", gap: 8 }}><input className="in" value={tags} placeholder="prod, eu-west" onChange={(e) => setTags(e.target.value)} /><button className="btn" disabled={saving || !tagsChanged}>{t("Save")}</button></div>
            </label>
            <small className="faint">{t("Separate tags with commas. Tags show up as filters on the servers list.")}</small>
          </form>
          <div className="fld">
            <span>{t("Report every")}</span>
            <Segmented label={t("Report every")} value={s.intervalSec} onChange={(sec) => { if (!saving) save({ intervalSec: sec }); }}
              options={s.intervals.map((sec) => ({ value: sec, label: sec < 60 ? `${sec}s` : `${sec / 60}m`, dim: sec < s.minIntervalSec, title: sec < s.minIntervalSec ? t("Needs a paid plan") : undefined }))} />
            <p className="faint" style={{ fontSize: 13, marginTop: 6 }}>
              {s.minIntervalSec > 30 ? t("Reporting every 30 seconds needs a paid plan.") : t("The agent picks up a new interval at its next report.")}
              {upgrade !== null && <> <span className="err" role="alert">{t("Your plan does not allow this interval.")}</span>{upgrade && <> <a href={upgrade}>{t("Upgrade")}</a></>}</>}
            </p>
          </div>
          <div className="fld" style={{ borderTop: "1px solid var(--line)", paddingTop: 16, marginTop: 8 }}>
            <span>{t("Remove this server")}</span>
            <p className="faint" style={{ fontSize: 13, margin: "0 0 8px" }}>
              {t("First uninstall the agent on the server, then delete the server here. Deleted while the agent still runs, the server comes back at its next report.")}{" "}
              <a href={`${SERVER_DOCS}#uninstall`} target="_blank" rel="noopener">{t("Guide")}</a>
            </p>
            <CommandBox cmd={UNINSTALL_CMD} label={t("Copy uninstall command")} />
            <div style={{ marginTop: 12 }}><button className="btn" style={{ color: "var(--down)" }} onClick={askRemove}>{t("Delete server")}</button></div>
          </div>
        </div>
        </div>
      </div>
      {confirmUi}
    </>
  );
}

/** The page's shape in grey while the server loads. */
function DetailSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label={t("Loading…")}>
      <p className="crumb-back"><a href="/app/servers" className="muted">{t("← Servers")}</a></p>
      <div className="ph" aria-hidden="true">
        <div style={{ flex: 1 }}><i className="sk" style={{ width: 220, height: 34 }} /><i className="sk" style={{ width: "min(520px, 90%)", height: 13, marginTop: 12 }} /></div>
      </div>
      <div className="srv-tiles wide" aria-hidden="true">
        {[0, 1, 2, 3].map((i) => <div className="srv-tile" key={i}><i className="sk" style={{ width: 60, height: 11 }} /><i className="sk" style={{ width: 90, height: 26 }} /><i className="sk" style={{ height: 6 }} /></div>)}
      </div>
      <div className="srv-charts" aria-hidden="true">
        {[0, 1, 2, 3].map((i) => <div className="card cc srv-chart" key={i}><i className="sk" style={{ width: 80, height: 13 }} /><i className="sk" style={{ height: 120, marginTop: 14, borderRadius: 8 }} /></div>)}
      </div>
    </div>
  );
}
