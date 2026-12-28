import { useEffect, useState } from "react";
import PageHeader from "@openuptime/ui/page-header";
import EmptyState from "@openuptime/ui/empty-state";
import { api, type ProbeHealth, type ProbeHealthItem } from "../lib/api";
import { t } from "../lib/i18n";
import { pollWhileVisible } from "../lib/poll";
import { since } from "../lib/servers";

const STATE_LABEL: Record<ProbeHealthItem["state"], string> = {
  new: "New",
  idle: "Idle",
  healthy: "Healthy",
  degraded: "Degraded",
  stale: "Stale",
  unreachable: "Unreachable",
  not_ready: "Not ready",
  unsupported: "Unsupported",
  unknown: "Unknown",
};
const STATE_CLASS: Record<ProbeHealthItem["state"], string> = {
  new: "unknown",
  idle: "unknown",
  healthy: "up",
  degraded: "warn",
  stale: "warn",
  unreachable: "down",
  not_ready: "down",
  unsupported: "warn",
  unknown: "unknown",
};

const when = (iso: string | null) => (iso ? since(iso) : t("Unknown"));

function ProbeCard({ probe }: { probe: ProbeHealthItem }) {
  const capabilityText = probe.capabilities === null
    ? t("Unknown")
    : probe.capabilities.length
      ? probe.capabilities.join(" · ")
      : t("None advertised");
  const workload = probe.workload;
  return (
    <article className="card probe-card">
      <header className="probe-head">
        <div>
          <h3>{probe.name}</h3>
          <small className="mono faint">{probe.region}</small>
        </div>
        <span className={`pill ${STATE_CLASS[probe.state]}`}>{t(STATE_LABEL[probe.state])}</span>
      </header>
      {probe.reason && <p className="probe-reason" role="status">{t(probe.reason)}</p>}
      <dl className="kv">
        <div><dt>{t("Readiness")}</dt><dd>{probe.readiness === "ready" ? t("Ready for checks") : probe.readiness === "not_ready" ? t("Not ready") : t("Unknown")}</dd></div>
        <div><dt>{t("Version")}</dt><dd className="mono">{probe.version ?? (new Set(probe.instances.map((i) => i.version)).size > 1 ? t("Mixed") : t("Unknown"))}</dd></div>
        <div><dt>{t("Last successful contact")}</dt><dd>{when(probe.lastSuccessAt)}</dd></div>
        <div><dt>{t("Last attempted contact")}</dt><dd>{when(probe.lastAttemptAt)}</dd></div>
        {probe.lastFailureReason && <div><dt>{t("Last failure")}</dt><dd>{t(probe.lastFailureReason)} · {when(probe.lastFailureAt)}</dd></div>}
        {probe.state === "stale" && <div><dt>{t("Observation")}</dt><dd className="warn">{t("Stale observation")}</dd></div>}
      </dl>
      {probe.instances.length > 1 && (
        <div className="probe-instances">
          <span className="faint">{t("Probes in this region")}</span>
          <ul>
            {probe.instances.map((i) => (
              <li key={i.id}>
                <span className="mono">{i.id}</span>
                <span className={`pill ${STATE_CLASS[i.state]}`}>{t(STATE_LABEL[i.state])}</span>
                <span className="faint">{t("Version")} {i.version ?? t("Unknown")} · {t("Last successful contact")} {when(i.lastSuccessAt)}{i.reason ? ` · ${t(i.reason)}` : ""}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="probe-cap">
        <span className="faint">{t("Capabilities")}</span>
        <span className="mono">{capabilityText}</span>
      </div>
      <div className="probe-work">
        <span className="faint">{t("Recent workload (24 h)")}</span>
        <span>
          {workload.checks
            ? t("{checks} checks, {failed} failed").replace("{checks}", String(workload.checks)).replace("{failed}", String(workload.failed))
            : t("No recent checks in this scope")}
          {workload.lastCheckAt ? ` · ${t("last")} ${when(workload.lastCheckAt)}` : ""}
        </span>
        <span className="faint">{probe.selectedMonitors ? t("Used by {n} active monitors").replace("{n}", String(probe.selectedMonitors)) : t("No active monitor uses this region")}</span>
      </div>
      {probe.blocked.length > 0 && (
        <div className="probe-blocked">
          <span className="faint">{t("Cannot run selected checks")}</span>
          <ul>
            {probe.blocked.map((b) => <li key={`${b.monitorId}-${b.reason}`}><b>{b.monitorName}</b>: {t(b.reason)}</li>)}
          </ul>
          {probe.blockedCount > probe.blocked.length && <small className="faint">{t("and {n} more").replace("{n}", String(probe.blockedCount - probe.blocked.length))}</small>}
        </div>
      )}
    </article>
  );
}

export default function Probes() {
  const [data, setData] = useState<ProbeHealth | null>(null);
  const [err, setErr] = useState("");
  const load = () => api.probes().then((d) => { setData(d); setErr(""); }).catch((e) => setErr((e as Error).message));
  useEffect(() => { load(); return pollWhileVisible(load, 30_000); }, []);
  const scope = data?.scope;
  return (
    <>
      <PageHeader title={t("Probes")} description={t("Readiness, capabilities and workload of each probe region. Viewing this page never runs a target check.")}
        actions={<button className="btn" onClick={load}>{t("Refresh")}</button>} />
      {err && <p className="err" role="alert">{err}</p>}
      {!data && !err && <p className="muted">{t("Loading…")}</p>}
      {data && (
        <>
          <div className="probe-meta">
            <span>{t("Observed")} {since(data.observedAt)}</span>
            <span>{t("Scope")}: {scope?.allProjects ? t("All permitted projects") : t("This project")}</span>
            <span>{t("Contact is stale after {n} minutes, or after two check intervals when that is longer").replace("{n}", String(Math.round(data.staleAfterMs / 60_000)))}</span>
          </div>
          {data.probes.length === 0
            ? <EmptyState title={t("No remote probes configured")} description={t("Add probes to PROBE_REGIONS and PROBE_SECRET on the API. The multi-region guide explains how.")} />
            : <div className="probe-list">{data.probes.map((p) => <ProbeCard key={p.region} probe={p} />)}</div>}
        </>
      )}
    </>
  );
}
