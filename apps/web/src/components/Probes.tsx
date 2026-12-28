import { useEffect, useState, type FormEvent } from "react";
import { useConfirm } from "@openuptime/ui/confirm";
import EmptyState from "@openuptime/ui/empty-state";
import PageHeader from "@openuptime/ui/page-header";
import { toast } from "@openuptime/ui/toast";
import { api, type EnrolledProbe, type ProbeEnrollment, type ProbeHealth, type ProbeHealthItem } from "../lib/api";
import { copyText } from "../lib/copy";
import { t } from "../lib/i18n";
import { pollWhileVisible } from "../lib/poll";
import { CAPABILITY_LABEL, probeCommand } from "../lib/probe-labels";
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

function Capabilities({ ids }: { ids: string[] | null }) {
  return (
    <div className="probe-cap">
      <span className="faint">{t("Capabilities")}</span>
      {ids?.length
        ? <ul>{ids.map((id) => <li key={id} title={id}>{CAPABILITY_LABEL[id] ? t(CAPABILITY_LABEL[id]) : id}</li>)}</ul>
        : <span>{ids ? t("None advertised") : t("Unknown")}</span>}
    </div>
  );
}

function ProbeCard({ probe }: { probe: ProbeHealthItem }) {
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
        {probe.lastFailureReason && <div><dt>{t("Last failure")}</dt><dd>{probe.lastFailureReason === probe.reason ? "" : `${t(probe.lastFailureReason)} · `}{when(probe.lastFailureAt)}</dd></div>}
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
      <Capabilities ids={probe.capabilities} />
      <div className="probe-work">
        <span className="faint">{t("Recent workload (24 h)")}</span>
        <span>
          {workload.checks
            ? t("{checks} checks, {failed} failed").replace("{checks}", String(workload.checks)).replace("{failed}", String(workload.failed))
            : t("No recent checks in this scope")}
          {workload.lastCheckAt ? ` · ${t("last")} ${when(workload.lastCheckAt)}` : ""}
        </span>
        <span className="faint">{probe.selectedMonitors ? t(probe.selectedMonitors === 1 ? "Used by {n} active monitor" : "Used by {n} active monitors").replace("{n}", String(probe.selectedMonitors)) : t("No active monitor uses this region")}</span>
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

const CONNECTION_LABEL: Record<EnrolledProbe["connection"], string> = {
  connected: "Connected",
  disconnected: "Disconnected",
  revoked: "Revoked",
};
const CONNECTION_CLASS: Record<EnrolledProbe["connection"], string> = {
  connected: "up",
  disconnected: "down",
  revoked: "warn",
};

function EnrolledCard({ probe, canManage, onRotate, onRevoke }: { probe: EnrolledProbe; canManage: boolean; onRotate: (p: EnrolledProbe) => void; onRevoke: (p: EnrolledProbe) => void }) {
  const when = (iso: string | null) => (iso ? since(iso) : t("Never"));
  return (
    <article className="card probe-card">
      <header className="probe-head">
        <div>
          <h3>{probe.name}</h3>
          <small className="mono faint">{probe.region}</small>
        </div>
        <span className={`pill ${CONNECTION_CLASS[probe.connection]}`}>{t(CONNECTION_LABEL[probe.connection])}</span>
      </header>
      <dl className="kv">
        <div><dt>{t("Last seen")}</dt><dd>{when(probe.lastSeenAt)}</dd></div>
        <div><dt>{t("Last claimed a job")}</dt><dd>{when(probe.lastClaimAt)}</dd></div>
        <div><dt>{t("Last submitted a result")}</dt><dd>{when(probe.lastResultAt)}</dd></div>
        <div><dt>{t("Token ending")}</dt><dd className="mono">…{probe.tokenHint}</dd></div>
        <div><dt>{t("Version")}</dt><dd className="mono">{probe.version || t("Unknown")}</dd></div>
        {probe.lastError && <div><dt>{t("Last error")}</dt><dd>{t(probe.lastError)}</dd></div>}
      </dl>
      <Capabilities ids={probe.capabilities} />
      {probe.revokedAt
        ? <p className="muted" style={{ margin: 0 }}>{t("Revoked {d}").replace("{d}", when(probe.revokedAt))}</p>
        : canManage && (
          <div className="probe-actions">
            <button className="btn" onClick={() => onRotate(probe)}>{t("Rotate token")}</button>
            <button className="btn danger-l" onClick={() => onRevoke(probe)}>{t("Revoke probe")}</button>
          </div>
        )}
    </article>
  );
}

export default function Probes() {
  const [data, setData] = useState<ProbeHealth | null>(null);
  const [err, setErr] = useState("");
  const [name, setName] = useState("");
  const [region, setRegion] = useState("");
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<ProbeEnrollment | null>(null);
  const [copied, setCopied] = useState<"" | "cmd" | "token">("");
  const [refreshing, setRefreshing] = useState(false);
  const [confirmUi, askConfirm] = useConfirm();
  const load = () => api.probes().then((d) => { setData(d); setErr(""); }).catch((e) => setErr((e as Error).message));
  useEffect(() => { load(); return pollWhileVisible(load, 15_000); }, []);
  const scope = data?.scope;
  const refresh = async () => { setRefreshing(true); await load(); setRefreshing(false); };
  const copy = async (what: "cmd" | "token", text: string) => {
    if (!(await copyText(text))) return;
    setCopied(what);
    setTimeout(() => setCopied(""), 1500);
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const made = await api.createProbe({ name: name.trim(), region });
      setIssued(made);
      setName("");
      setRegion("");
      await load();
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };

  const rotate = (probe: EnrolledProbe) => askConfirm({
    title: t("Rotate probe token"),
    message: t("The probe stops working until it is configured with the new token. Rotate the token?"),
    confirmLabel: t("Rotate"),
    busyLabel: t("Rotating…"),
    cancelLabel: t("Cancel"),
    onConfirm: async () => {
      try {
        setIssued(await api.rotateProbe(probe.id));
        await load();
      } catch (e) { setErr((e as Error).message); }
    },
  });

  const revoke = (probe: EnrolledProbe) => askConfirm({
    title: t("Revoke probe"),
    message: t("A revoked probe receives no more jobs and cannot submit results. Monitors using its region will report inconclusive checks. Revoke it?"),
    confirmLabel: t("Revoke"),
    busyLabel: t("Revoking…"),
    cancelLabel: t("Cancel"),
    onConfirm: async () => {
      try {
        await api.revokeProbe(probe.id);
        if (issued?.probe.id === probe.id) setIssued(null);
        toast(t("Probe revoked."));
        await load();
      } catch (e) { setErr((e as Error).message); }
    },
  });

  return (
    <>
      <PageHeader title={t("Probes")} description={t("Readiness, capabilities and workload of each probe region. Viewing this page never runs a target check.")}
        actions={<><a className="btn" href="/docs/regions">{t("Multi-region guide")}</a><button className="btn" disabled={refreshing} onClick={refresh}>{refreshing ? t("Refreshing…") : t("Refresh")}</button></>} />
      {err && <p className="err" role="alert">{err}</p>}
      {issued && (
        <section className="card probe-card" style={{ marginBottom: 16 }} aria-labelledby="probe-token">
          <h3 id="probe-token">{t("Start {name}").replace("{name}", issued.probe.name)}</h3>
          <p className="muted">{t("Run this on a machine inside the network you want to check, using the probe image you built. The token is shown once, so copy it before you leave this page.")} <a href="/docs/regions">{t("How to build the image")}</a></p>
          <pre className="srv-cmd mono">{probeCommand(location.origin, issued.token)}</pre>
          <div className="probe-actions">
            <button className="btn primary" onClick={() => copy("cmd", probeCommand(location.origin, issued.token))}>{copied === "cmd" ? t("Copied ✓") : t("Copy command")}</button>
            <button className="btn" onClick={() => copy("token", issued.token)}>{copied === "token" ? t("Copied ✓") : t("Copy token only")}</button>
            <button className="btn" onClick={() => setIssued(null)}>{t("Done")}</button>
          </div>
        </section>
      )}
      {!data && !err && <p className="muted">{t("Loading…")}</p>}
      {data && (
        <>
          <div className="probe-meta">
            <span>{t("Observed")} {since(data.observedAt)}</span>
            <span>{t("Scope")}: {scope?.allProjects ? t("All permitted projects") : t("This project")}</span>
            <span>{t("Contact is stale after {n} minutes, or after two check intervals when that is longer").replace("{n}", String(Math.round(data.staleAfterMs / 60_000)))}</span>
          </div>
          <h2 className="probe-group">{t("Deployment probes")}</h2>
          <p className="muted probe-lead">{t("Probes this deployment reaches at their URLs, shared by every project.")}</p>
          {data.probes.length === 0
            ? <EmptyState title={t("No remote probes configured")} description={t("Add probes to PROBE_REGIONS and PROBE_SECRET on the API. The multi-region guide explains how.")} />
            : <div className="probe-list">{data.probes.map((p) => <ProbeCard key={p.region} probe={p} />)}</div>}
          <h2 className="probe-group">{t("Private probes")}</h2>
          <p className="muted probe-lead">{t("Outbound private probes enrolled in this project. They poll this server over HTTPS, so no inbound connection is needed.")}</p>
          {data.canManage ? (
            <form className="card probe-card" style={{ marginBottom: 14 }} onSubmit={create}>
              <h3>{t("Enroll a probe")}</h3>
              <p className="muted">{t("Choose a private region id; monitors in this project can then select it for HTTP GET and TCP checks inside that network.")}</p>
              <div className="srv-opts">
                <label className="fld">{t("Name")}<input className="in" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Office network")} /></label>
                <label className="fld">{t("Private region")}<input className="in mono" required minLength={2} maxLength={24} pattern="[a-z0-9][a-z0-9\-]{1,23}" title={t("2 to 24 lowercase letters, digits and hyphens")} value={region} onChange={(e) => setRegion(e.target.value.toLowerCase())} placeholder="office-lan" aria-describedby="probe-region-help" /><small id="probe-region-help">{t("2 to 24 lowercase letters, digits and hyphens")}</small></label>
              </div>
              <div className="probe-actions"><button className="btn primary" disabled={busy}>{busy ? t("Enrolling…") : t("Enroll probe")}</button></div>
            </form>
          ) : data.scope.allProjects && <p className="muted">{t("Choose a project to enroll or manage its probes.")}</p>}
          {data.enrolled.length === 0
            ? <EmptyState title={t("No probes enrolled")} description={t("Enroll a probe to check services inside a private network.")} />
            : <div className="probe-list">{data.enrolled.map((p) => <EnrolledCard key={p.id} probe={p} canManage={data.canManage} onRotate={rotate} onRevoke={revoke} />)}</div>}
        </>
      )}
      {confirmUi}
    </>
  );
}
