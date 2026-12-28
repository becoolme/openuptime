import { useEffect, useState } from "react";
import EmptyState from "@openuptime/ui/empty-state";
import PageHeader from "@openuptime/ui/page-header";
import { useConfirm } from "@openuptime/ui/confirm";
import { api, type EnrolledProbe, type ProbeList } from "../lib/api";
import { t } from "../lib/i18n";
import { pollWhileVisible } from "../lib/poll";
import { since } from "../lib/servers";

const STATE_LABEL: Record<EnrolledProbe["connection"], string> = {
  connected: "Connected",
  disconnected: "Disconnected",
  revoked: "Revoked",
};
const STATE_CLASS: Record<EnrolledProbe["connection"], string> = {
  connected: "up",
  disconnected: "down",
  revoked: "warn",
};

function ProbeCard({ probe, onRotate, onRevoke }: { probe: EnrolledProbe; onRotate: (p: EnrolledProbe) => void; onRevoke: (p: EnrolledProbe) => void }) {
  const when = (iso: string | null) => (iso ? since(iso) : t("Never"));
  return (
    <article className="card">
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "flex-start" }}>
        <div>
          <h3 style={{ margin: 0 }}>{probe.name}</h3>
          <small className="mono faint">{probe.region}</small>
        </div>
        <span className={`pill ${STATE_CLASS[probe.connection]}`}>{t(STATE_LABEL[probe.connection])}</span>
      </div>
      <dl className="kv" style={{ marginTop: 12 }}>
        <div><dt>{t("Last seen")}</dt><dd>{when(probe.lastSeenAt)}</dd></div>
        <div><dt>{t("Last claimed a job")}</dt><dd>{when(probe.lastClaimAt)}</dd></div>
        <div><dt>{t("Last submitted a result")}</dt><dd>{when(probe.lastResultAt)}</dd></div>
        <div><dt>{t("Token ending")}</dt><dd className="mono">…{probe.tokenHint}</dd></div>
        <div><dt>{t("Version")}</dt><dd className="mono">{probe.version || t("Unknown")}</dd></div>
        <div><dt>{t("Capabilities")}</dt><dd className="mono">{probe.capabilities.length ? probe.capabilities.join(" · ") : t("None advertised")}</dd></div>
        {probe.lastError && <div><dt>{t("Last error")}</dt><dd>{probe.lastError}</dd></div>}
      </dl>
      {probe.revokedAt
        ? <p className="muted" style={{ marginBottom: 0 }}>{t("Revoked {d}").replace("{d}", when(probe.revokedAt))}</p>
        : (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
            <button className="btn" onClick={() => onRotate(probe)}>{t("Rotate token")}</button>
            <button className="btn" onClick={() => onRevoke(probe)}>{t("Revoke probe")}</button>
          </div>
        )}
    </article>
  );
}

export default function Probes() {
  const [data, setData] = useState<ProbeList | null>(null);
  const [err, setErr] = useState("");
  const [name, setName] = useState("");
  const [region, setRegion] = useState("");
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ probe: EnrolledProbe; token: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmUi, askConfirm] = useConfirm();

  const load = () => api.probes().then((d) => { setData(d); setErr(""); }).catch((e) => setErr((e as Error).message));
  useEffect(() => { load(); return pollWhileVisible(load, 15_000); }, []);

  const create = async () => {
    setErr("");
    setBusy(true);
    try {
      const made = await api.createProbe({ name, region });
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
        await load();
      } catch (e) { setErr((e as Error).message); }
    },
  });

  return (
    <>
      <PageHeader title={t("Probes")} description={t("Outbound private probes enrolled in this project. They poll this server over HTTPS, so no inbound connection is needed.")} />
      {err && <p className="err" role="alert">{err}</p>}
      <div className="card" style={{ marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>{t("Enroll a probe")}</h3>
        <p className="muted">{t("Choose a private region id; monitors in this project can then select it for HTTP GET and TCP checks inside that network.")}</p>
        <div className="srv-opts">
          <label className="fld">{t("Name")}<input className="in" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Office network")} /></label>
          <label className="fld">{t("Private region")}<input className="in mono" maxLength={24} value={region} onChange={(e) => setRegion(e.target.value.toLowerCase())} placeholder="office-lan" /></label>
        </div>
        <button className="btn primary" disabled={busy || !name.trim() || !/^[a-z0-9][a-z0-9-]{1,23}$/.test(region)} onClick={create}>{busy ? t("Enrolling…") : t("Enroll probe")}</button>
      </div>
      {issued && (
        <div className="card" style={{ marginBottom: 16 }} role="status">
          <h3 style={{ marginTop: 0 }}>{t("Probe token for {name}").replace("{name}", issued.probe.name)}</h3>
          <p className="muted">{t("Copy this token now: it is shown once. Set PROBE_TOKEN and OPENUPTIME_URL on the outbound probe.")}</p>
          <pre className="srv-cmd mono">{issued.token}</pre>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn primary" onClick={() => { navigator.clipboard?.writeText(issued.token).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {}); }}>{copied ? t("Copied ✓") : t("Copy token")}</button>
            <button className="btn" onClick={() => setIssued(null)}>{t("Done")}</button>
          </div>
        </div>
      )}
      {!data && !err && <p className="muted">{t("Loading…")}</p>}
      {data && data.probes.length === 0 && !issued && (
        <EmptyState title={t("No probes enrolled")} description={t("Enroll one above, or run the probe in inbound mode with PROBE_REGIONS.")} />
      )}
      {data && data.probes.length > 0 && (
        <div className="probe-list" style={{ display: "grid", gap: 12 }}>
          {data.probes.map((p) => <ProbeCard key={p.id} probe={p} onRotate={rotate} onRevoke={revoke} />)}
        </div>
      )}
      {confirmUi}
    </>
  );
}
