import { adoptProject, backToAll } from "../lib/nav";
import { t } from "../lib/i18n";
import { fmtTime } from "../lib/time";
import { useEffect, useRef, useState } from "react";
import { useBusy } from "@openuptime/ui/use-busy";
import { ago, api, type Incident } from "../lib/api";
import { deliveryReason, deliveryState, stateClass } from "../lib/delivery";
import IncidentDiagnosis from "./IncidentDiagnosis";
import IncidentInvestigationCard from "./IncidentInvestigation";
import Segmented from "@openuptime/ui/segmented";
import { SkeletonPage } from "./Skeleton";
import LoadProblem, { loadProblemKind, type LoadProblemKind } from "./LoadProblem";
import { errorMessage } from "../lib/errors";

const KIND: Record<string, string> = { "incident.opened": "Down alert", "incident.resolved": "Recovery alert", "incident.reminder": "Reminder", "incident.escalated": "Escalation", "incident.muted": "Down alert muted", "incident.group": "Group update", "incident.group.recovered": "Group recovery" };

const STATES: Incident["status"][] = ["investigating", "identified", "monitoring", "resolved"];
const utc = (iso: string) => fmtTime(iso, { utc: true });
const dur = (a: string, b: string | null) => {
  const m = Math.max(0, Math.round(((b ? new Date(b).getTime() : Date.now()) - new Date(a).getTime()) / 60000));
  return m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} d`;
};

export default function IncidentDetail({ id }: { id: string }) {
  const [inc, setInc] = useState<Incident | null>(null);
  const [status, setStatus] = useState<Incident["status"]>("investigating");
  const [body, setBody] = useState("");
  const [internal, setInternal] = useState(false);
  const [rootCause, setRootCause] = useState("");
  const [postmortem, setPostmortem] = useState("");
  const [publish, setPublish] = useState(false);
  const [saving, save] = useBusy();
  const [saved, setSaved] = useState(false);
  const [busy, run] = useBusy();
  const [acking, ack] = useBusy();
  const [err, setErr] = useState("");
  const [faReason, setFaReason] = useState("");
  const [faOpen, setFaOpen] = useState(false);
  const [faBusy, faRun] = useBusy();
  const [problem, setProblem] = useState<{ kind: LoadProblemKind; message: string } | null>(null);
  const request = useRef(0);
  const load = async (refresh = false) => {
    const ask = ++request.current;
    try {
      const i = await api.incident(id);
      if (ask !== request.current) return false;
      adoptProject(i.projectId);
      setInc(i);
      setStatus(i.status === "resolved" ? "resolved" : i.status);
      setRootCause(i.rootCause ?? "");
      setPostmortem(i.postmortem ?? "");
      setPublish(!!i.postmortemPublishedAt);
      setProblem(null);
      return true;
    } catch (e) {
      if (ask !== request.current) return false;
      const message = errorMessage(e);
      const kind = loadProblemKind(e);
      if (refresh && kind !== "not-found") setErr(message);
      else {
        if (kind === "not-found") setInc(null);
        setProblem({ kind, message });
      }
      return false;
    }
  };
  useEffect(() => {
    setInc(null);
    setProblem(null);
    setErr("");
    void load();
    return () => { request.current++; };
  }, [id]);
  if (!inc) {
    if (problem) return (
      <LoadProblem
        back={{ href: "/app/incidents", label: t("← Incidents") }}
        title={problem.kind === "not-found" ? t("Incident not found") : t("Could not load this incident")}
        message={problem.kind === "not-found" ? t("It may have been deleted, or it is outside the active project.") : problem.message}
        onRetry={() => { setProblem(null); void load(); }}
      />
    );
    return <SkeletonPage back={{ href: "/app/incidents", label: t("← Incidents") }} kpis={0} cards={2} />;
  }

  const resolved = inc.status === "resolved";
  const post = (s: Incident["status"], text: string, hidden = false) =>
    run(async () => {
      setErr("");
      try { await api.postUpdate(id, { status: s, body: text, visibility: hidden ? "internal" : "public" }); setBody(""); setInternal(false); window.dispatchEvent(new Event("ou:changed")); await load(true); } catch (x) { setErr(errorMessage(x)); }
    });
  // a resolution is what subscribers are mailed about, so it is always public
  const hidden = internal && status !== "resolved";
  const events = [...(inc.updates ?? [])].reverse();
  const falseAlarm = !!inc.falseAlarmAt;
  const markFalseAlarm = () => faRun(async () => {
    setErr("");
    try { await api.markFalseAlarm(id, faReason.trim()); setFaOpen(false); setFaReason(""); await load(true); } catch (x) { setErr(errorMessage(x)); }
  });
  const clearFalseAlarm = () => faRun(async () => {
    setErr("");
    try { await api.clearFalseAlarm(id); await load(true); } catch (x) { setErr(errorMessage(x)); }
  });

  return (
    <>
      <p className="crumb-back"><a href="/app/incidents" className="muted" onClick={backToAll}>{t("← Incidents")}</a></p>
      <div className="dh">
        <h1 className="serif">{inc.title}</h1>
        <span className={`pill cap ${resolved ? "resolved" : "down"}`}>{t(inc.status)}</span>
        <div className="dh-acts">
          {!inc.acknowledgedAt && !resolved && <button className="btn" disabled={acking} onClick={() => ack(() => api.ack(id).then(() => load(true)).catch((e: unknown) => setErr(errorMessage(e))))}>{acking ? t("Acknowledging…") : t("Acknowledge")}</button>}
          {!resolved && <button className="btn primary" disabled={busy} onClick={() => post("resolved", body.trim() || t("This incident has been resolved."))}>{t("Resolve")}</button>}
        </div>
      </div>
      <div className="url">
        <span>{inc.number ? `INC-${inc.number}` : `#${inc.id.slice(0, 6)}`}</span>
        <span className="chip">{t("started")} {utc(inc.startedAt)}</span>
        <span className="chip">{dur(inc.startedAt, inc.resolvedAt)} {resolved ? t("total") : t("elapsed")}</span>
        {inc.auto && <span className="chip">{t("Auto-detected")}</span>}
        {falseAlarm && <span className="chip">{t("False alarm")}</span>}
      </div>
      {err && <p className="err" role="alert">{err}</p>}
      <div className="cols">
        <div className="col">
          <form className="card cc" onSubmit={(e) => { e.preventDefault(); post(status, body, hidden); }}>
            <div className="cc-h"><h3>{t("Post an update")}</h3><span className="faint" style={{ fontSize: 13 }}>{hidden ? t("Visible to your team only") : t("Sent to status page subscribers")}</span></div>
            <Segmented label={t("Status")} value={status} onChange={setStatus} options={STATES.map((s) => ({ value: s, label: t(s) }))} />
            <Segmented style={{ marginTop: 14 }} label={t("Visibility")} value={hidden ? "internal" : "public"} onChange={(v) => setInternal(v === "internal")} options={[{ value: "public", label: t("Public update") }, { value: "internal", label: t("Internal note") }]} />
            <textarea className="in" style={{ height: 96, padding: 12, marginTop: 14 }} required value={body} onChange={(e) => setBody(e.target.value)} placeholder={t("What do customers need to know?")} />
            <div className="formact"><button className="btn primary sm" disabled={busy}>{busy ? t("Publishing…") : t("Publish update")}</button></div>
          </form>

          <div className="card cc">
            <div className="cc-h"><h3>{t("Timeline")}</h3></div>
            <div className="tl">
              {events.map((u, k) => (
                <div key={u.id} className={`ev ${k === 0 && !resolved ? "now" : u.status === "resolved" ? "ok" : ""}`}>
                  <b>{t(u.status)}</b>{u.visibility === "internal" && <span className="chip" style={{ marginLeft: 8 }}>{t("Internal")}</span>}<time>{utc(u.createdAt)}</time>
                  <p>{u.body}</p>
                </div>
              ))}
              {inc.acknowledgedAt && <div className="ev"><b>{t("Acknowledged")}</b><time>{utc(inc.acknowledgedAt)}</time>{inc.assignee && <p>{inc.assignee.name || inc.assignee.email}</p>}</div>}
              <div className="ev"><b>{t("Incident opened")}</b><time>{utc(inc.startedAt)}</time><p>{inc.auto ? t("Consecutive failed checks confirmed.") : t("Declared manually.")}</p>{inc.evaluationNote && <p className="faint">{t("Why")}: {inc.evaluationNote}</p>}</div>
            </div>
          </div>

          {inc.diagnostics && <IncidentDiagnosis d={inc.diagnostics} />}

          <IncidentInvestigationCard id={id} />

          <form className="card cc" onSubmit={(e) => {
            e.preventDefault();
            setSaved(false);
            save(async () => {
              try { await api.saveWriteUp(id, { rootCause: rootCause.trim() || null, postmortem: postmortem.trim() || null, publishPostmortem: publish }); setSaved(true); await load(true); } catch (x) { setErr(errorMessage(x)); }
            });
          }}>
            <div className="cc-h"><h3>{t("Root cause and postmortem")}</h3><span className="faint" style={{ fontSize: 13 }}>{t("Private until you publish it")}</span></div>
            <label className="fld">{t("Root cause")}<input className="in" maxLength={500} value={rootCause} onChange={(e) => setRootCause(e.target.value)} placeholder={t("One sentence on what went wrong")} /></label>
            <label className="fld">{t("Postmortem")}<textarea className="in" style={{ height: 160, padding: 12 }} maxLength={20000} value={postmortem} onChange={(e) => setPostmortem(e.target.value)} placeholder={t("What happened, the impact, and what we will change")} /></label>
            <label className="fld" style={{ display: "flex", alignItems: "center", justifyContent: "flex-start", gap: 8 }}><input type="checkbox" style={{ width: "auto", margin: 0, flex: "none" }} checked={publish} onChange={(e) => setPublish(e.target.checked)} />{t("Publish to the status page")}</label>
            <small className="faint">{t("Shown on the status page once the incident is resolved. Resolving alone, automatic recovery included, never publishes it.")}</small>
            <div className="formact">{saved && <span className="faint" style={{ fontSize: 13 }}>{t("Saved")}</span>}<button className="btn primary sm" disabled={saving}>{saving ? t("Saving…") : t("Save")}</button></div>
          </form>

          {!!inc.deliveries?.length && (
            <div className="card cc">
              <div className="cc-h"><h3>{t("Notifications")}</h3><span className="faint" style={{ fontSize: 13 }}>{t("Who was told, and why not")}</span></div>
              {inc.deliveries.map((d) => {
                const state = deliveryState(d);
                const reason = deliveryReason(d);
                return (
                  <div className="route" key={d.id} style={{ alignItems: "flex-start" }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <b style={{ fontWeight: 500 }}>{d.channelName}</b>
                      <small>{t(KIND[d.kind] ?? d.kind)} · {ago(d.createdAt)}{d.acknowledgedAt ? ` · ${t("acknowledged")} ${ago(d.acknowledgedAt)}` : ""}</small>
                      {reason && <small className="mono" style={{ color: state === "failed" ? "var(--down)" : "var(--muted)", wordBreak: "break-word" }}>{reason}</small>}
                    </div>
                    <span className={`pill ${stateClass(state)}`}>{t(state === "sent" ? "Sent" : state === "failed" ? "Failed" : state === "skipped" ? "Skipped" : state === "muted" ? "Muted" : "Sending")}</span>
                  </div>
                );
              })}
            </div>
          )}

          {!!inc.checks?.length && (
            <div className="card cc">
              <div className="cc-h"><h3>{t("Failing checks")}</h3></div>
              <div className="rr res th"><span>{t("Time")}</span><span>{t("Result")}</span><span>{t("Code")}</span><span>{t("Latency")}</span><span>{t("Error")}</span></div>
              {inc.checks.map((r) => (
                <div className="rr res" key={r.id}>
                  <span className="mono muted">{fmtTime(r.checkedAt, { utc: true, seconds: true })}</span>
                  <span>{r.falseAlarm ? <span className="pill resolved" title={t("Counted as healthy")}>{t("False alarm")}</span> : <span className="pill down">{t("Failed")}</span>}</span>
                  <span className="mono">{r.statusCode ?? "—"}</span>
                  <span className="mono">{r.latencyMs ?? "—"} ms</span>
                  <span className="faint mono rr-err" title={r.error ?? ""}>{r.error ?? ""}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="col">
          <div className="card cc">
            <div className="cc-h"><h3>{t("Details")}</h3></div>
            <div className="kv">
              <div><span>{t("Severity")}</span><b>{t(inc.severity === "minor" ? "Minor" : "Major outage")}</b></div>
              <div><span>{t("Monitor")}</span><b>{inc.monitor ? <a href={`/app/monitors/${inc.monitor.id}`}>{inc.monitor.name}</a> : "—"}</b></div>
              <div><span>{t("Assignee")}</span><b>{inc.assignee ? inc.assignee.name || inc.assignee.email : "—"}</b></div>
              <div><span>{t("Acknowledged")}</span><b>{inc.acknowledgedAt ? ago(inc.acknowledgedAt) : "—"}</b></div>
              <div><span>{t("Resolved")}</span><b>{inc.resolvedAt ? ago(inc.resolvedAt) : "—"}</b></div>
            </div>
          </div>
          {falseAlarm && (
            <div className="card cc">
              <div className="cc-h"><h3>{t("Marked as a false alarm")}</h3><span className="faint" style={{ fontSize: 13 }}>{ago(inc.falseAlarmAt!)}</span></div>
              <p style={{ margin: "0 0 8px" }}>{inc.falseAlarmReason}</p>
              <small className="faint">{t("Its failed checks count as healthy in uptime, and it is hidden from your status pages. It stays here for your team.")}</small>
              <div className="formact"><button className="btn sm" disabled={faBusy} onClick={clearFalseAlarm}>{faBusy ? t("Undoing…") : t("Undo false alarm")}</button></div>
            </div>
          )}
          {resolved && inc.monitor && !falseAlarm && (
            <div className="card cc">
              <div className="cc-h"><h3>{t("False alarm?")}</h3></div>
              <small className="faint">{t("If the checks failed but your service was fine, such as a rate limit or a bad assertion, count them as healthy. Owners and admins only; you can undo it.")}</small>
              {faOpen ? (
                <form onSubmit={(e) => { e.preventDefault(); markFalseAlarm(); }}>
                  <textarea className="in" style={{ height: 72, padding: 12, marginTop: 12 }} required maxLength={500} autoFocus value={faReason} onChange={(e) => setFaReason(e.target.value)} placeholder={t("Why was this a false alarm?")} />
                  <div className="formact">
                    <button type="button" className="btn sm" onClick={() => setFaOpen(false)}>{t("Cancel")}</button>
                    <button className="btn primary sm" disabled={faBusy || !faReason.trim()}>{faBusy ? t("Marking…") : t("Mark as false alarm")}</button>
                  </div>
                </form>
              ) : (
                <div className="formact"><button className="btn sm" onClick={() => setFaOpen(true)}>{t("Mark as false alarm")}</button></div>
              )}
            </div>
          )}
          {inc.monitor && (
            <div className="card cc">
              <div className="cc-h"><h3>{t("Affected components")}</h3></div>
              <a className="route" href={`/app/monitors/${inc.monitor.id}`}>
                <span className={`dot ${inc.monitor.status === "up" ? "up" : inc.monitor.status === "down" ? "down" : "warn"}`} />
                <div style={{ minWidth: 0, flex: 1 }}>{inc.monitor.name}<small className="mono">{inc.monitor.target || inc.monitor.type}</small></div>
                <span className={`pill cap ${inc.monitor.status}`}>{t(inc.monitor.status)}</span>
              </a>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
