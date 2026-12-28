import { useEffect, useState } from "react";
import {
  api,
  type IncidentInvestigation,
  type InvestigationItem,
  type InvestigationReason,
  type InvestigationSourceName,
  type InvestigationSourceState,
} from "../lib/api";
import { t } from "../lib/i18n";
import { fmtDateTime, fmtTime } from "../lib/time";
import { SkeletonLines } from "./Skeleton";

const SOURCE_LABEL: Record<InvestigationSourceName, string> = {
  diagnostics: "Opening diagnosis",
  checks: "Regional checks",
  fieldChanges: "Field changes",
  mcpContract: "MCP contract changes",
  relatedIncidents: "Related incidents",
  serverReadings: "Server readings",
  providerStatus: "Provider status",
};
const SOURCE_ORDER: InvestigationSourceName[] = ["diagnostics", "checks", "fieldChanges", "mcpContract", "relatedIncidents", "serverReadings", "providerStatus"];
const REASON_TEXT: Record<InvestigationReason, string> = {
  not_applicable: "Not applicable to this incident.",
  not_configured: "Not configured for the related monitors.",
  not_linked: "No server is explicitly linked to the related monitors.",
  no_baseline: "No baseline has been recorded yet.",
  before_tracking: "The window starts before the available history.",
  retention: "The retention period has passed; this evidence is no longer kept.",
  partial: "Only part of the window is covered by retained evidence.",
  no_checks_recorded: "No checks were recorded for the related monitors in this window.",
  no_readings: "No server readings were recorded in this window.",
  no_authorized_source: "No authorized source supplies historical provider status events.",
  not_authorized: "Only workspace owners and admins can see this evidence.",
};
const DIAGNOSIS_KIND: Record<string, string> = {
  dns: "Name lookup failed", connect: "Could not connect", tls: "TLS or certificate error", timeout: "Timed out",
  http: "Unexpected HTTP response", assertion: "Response content check failed", blocked: "Target not allowed", other: "Other error",
};
const LEVEL_LABEL: Record<string, string> = { operational: "Operational", degraded: "Degraded", outage: "Outage", maintenance: "Maintenance" };

const availabilityLabel = (status: InvestigationSourceState["status"]) =>
  status === "available" ? t("Available") : status === "empty" ? t("No events") : status === "expired" ? t("Expired") : t("No data");
const availabilityTone = (status: InvestigationSourceState["status"]) =>
  status === "available" ? "up" : status === "empty" ? "resolved" : status === "expired" ? "warn" : "";
const fmtBytes = (n: number) => {
  if (!Number.isFinite(n)) return "—";
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} KB`;
};
const fieldText = (v: { found: boolean; text?: string }) => (v.found ? v.text ?? "" : t("Missing"));

function Links({ item }: { item: InvestigationItem }) {
  // a related incident's title is already in the item, as the link itself
  const links = item.source === "relatedIncidents" ? item.links.filter((l) => l.label !== item.incident.title) : item.links;
  if (!links.length) return null;
  return (
    <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 4, fontSize: 13 }}>
      {links.map((link, i) => (
        link.kind === "external"
          ? <a key={i} href={link.href} target="_blank" rel="noopener noreferrer">{link.label}</a>
          : <a key={i} href={link.href}>{link.label}</a>
      ))}
    </div>
  );
}

function ItemBody({ item }: { item: InvestigationItem }) {
  switch (item.source) {
    case "diagnostics":
      return (
        <div style={{ marginTop: 4 }}>
          {item.regions.map((r) => (
            <div key={r.region} style={{ fontSize: 13, marginTop: 3 }}>
              <span className={`pill ${r.ok ? "up" : "down"}`}>{t(r.ok ? "Passed" : "Failed")}</span>{" "}
              <span className="mono">{r.region}</span>
              {r.statusCode != null && <span className="mono"> · {r.statusCode}</span>}
              {r.latencyMs != null && <span className="mono"> · {r.latencyMs} ms</span>}
              {r.diagnosis && <span> · {t(DIAGNOSIS_KIND[r.diagnosis.kind] ?? "Other error")}</span>}
              {r.error && <div className="faint mono" style={{ wordBreak: "break-word" }}>{r.error}</div>}
            </div>
          ))}
        </div>
      );
    case "checks":
      return (
        <p style={{ fontSize: 13 }}>
          <span className={`pill ${item.ok ? "up" : "down"}`}>{t(item.ok ? "Passed" : "Failed")}</span>{" "}
          <span className="mono">{[item.statusCode, item.latencyMs != null ? `${item.latencyMs} ms` : null].filter((x) => x != null).join(" · ")}</span>
          {item.error && <span className="faint mono"> · {item.error}</span>}
        </p>
      );
    case "fieldChanges":
      return (
        <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: 13 }}>
          {item.changes.map((c, i) => (
            <li key={i}><span className="mono">{c.path}</span>: <span className="mono">{fieldText(c.previous)}</span> → <span className="mono">{fieldText(c.current)}</span></li>
          ))}
        </ul>
      );
    case "mcpContract":
      return (
        <div style={{ marginTop: 4 }}>
          <span className="chip">{t(item.severity === "breaking" ? "Breaking" : item.severity === "warning" ? "Warning" : "Info")}</span>
          <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: 13 }}>
            {item.drift.length
              ? item.drift.map((d, i) => <li key={i}><span className="mono">{d.tool}{d.path ?? ""}</span>: {d.message}</li>)
              : item.changes.map((c, i) => <li key={i}>{c}</li>)}
          </ul>
        </div>
      );
    case "relatedIncidents":
      return (
        <p style={{ fontSize: 13 }}>
          <span className={`pill cap ${item.incident.status === "resolved" ? "resolved" : "down"}`}>{t(item.incident.status)}</span>{" "}
          <a href={`/app/incidents/${item.incident.id}`}>{item.incident.title}</a>
          {item.incident.number ? <span className="muted"> · INC-{item.incident.number}</span> : null}
          <span className="faint"> · {t(item.incident.severity === "minor" ? "Minor" : "Major outage")}</span>
        </p>
      );
    case "serverReadings": {
      const r = item.reading;
      return (
        <p style={{ fontSize: 13 }} className="mono">
          {t("CPU")} {r.cpu.toFixed(1)}% · {t("Load")} {r.load1.toFixed(2)} · {t("Memory")} {fmtBytes(r.memUsed)} · {t("Disk")} {fmtBytes(r.diskUsed)}/{fmtBytes(r.diskTotal)}
        </p>
      );
    }
    case "providerStatus":
      return (
        <p style={{ fontSize: 13 }}>
          <span className="pill warn">{t(LEVEL_LABEL[item.event.level] ?? "Other error")}</span>{" "}
          <b style={{ fontWeight: 500 }}>{item.event.provider}{item.event.component ? ` / ${item.event.component}` : ""}</b>
          {item.event.title && <> — {item.event.title}</>}
          {item.event.summary && <span className="muted"> {item.event.summary}</span>}
        </p>
      );
  }
}

function itemTitle(item: InvestigationItem, affectedId?: string): string {
  switch (item.source) {
    case "diagnostics": return t("Opening check diagnosis");
    case "checks": return item.monitor.id === affectedId ? t("Check from {region}").replace("{region}", item.region) : `${item.monitor.name} · ${item.region}`;
    case "fieldChanges": return t("Field change");
    case "mcpContract": return t("MCP contract change");
    case "relatedIncidents": return t("Related incident");
    case "serverReadings": return `${t("Server reading")} · ${item.server.name}`;
    case "providerStatus": return t("Provider status");
  }
}

/** The day once, then the two times: the window is almost always within one UTC day. */
const windowText = (from: string, to: string) => new Date(from).toISOString().slice(0, 10) === new Date(to).toISOString().slice(0, 10)
  ? `${fmtDateTime(from, { timeZone: "UTC" })} – ${fmtTime(to, { utc: true })}`
  : `${fmtDateTime(from, { timeZone: "UTC" })} – ${fmtDateTime(to, { timeZone: "UTC" })} UTC`;

export default function IncidentInvestigationCard({ id }: { id: string }) {
  const [data, setData] = useState<IncidentInvestigation | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setData(null);
    setBusy(true);
    setError("");
    api.incidentInvestigation(id)
      .then((r) => { if (active) setData(r); })
      .catch((e: unknown) => { if (active) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [id, reload]);

  return (
    <div className="card cc">
      <div className="cc-h">
        <h3>{t("Investigation")}</h3>
        {data && <span className="faint" style={{ fontSize: 13 }}>{windowText(data.window.from, data.window.to)}</span>}
        <button className="btn sm" type="button" disabled={busy} onClick={() => setReload((n) => n + 1)}>{t("Refresh")}</button>
      </div>
      <small className="faint">{t("What was recorded around the first failure, oldest first. The order alone does not prove the cause.")}</small>
      {busy && !data && <SkeletonLines widths={["72%", "54%", "64%"]} />}
      {error && (
        <p className="err" role="alert">
          {error}{" "}
          <button className="btn sm" type="button" onClick={() => setReload((n) => n + 1)}>{t("Retry")}</button>
        </p>
      )}
      {data && (
        <>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "10px 0" }}>
            {data.scope.monitor && (
              <span className="chip">
                <span>{t("Affected")}:&nbsp;</span><a href={`/app/monitors/${data.scope.monitor.id}`}>{data.scope.monitor.name}</a>
              </span>
            )}
            {data.scope.upstreamMonitors.map((m) => (
              <span className="chip" key={m.id}>
                <span>{t("Upstream")}:&nbsp;</span><a href={`/app/monitors/${m.id}`}>{m.name}</a>
              </span>
            ))}
            {data.scope.servers.map((s) => (
              <span className="chip" key={s.id}>
                <span>{t("Server")}:&nbsp;</span><a href={`/app/servers/${s.id}`}>{s.name}</a>
              </span>
            ))}
          </div>

          {data.items.length ? (
            <ol className="tl plain" style={{ listStyle: "none", margin: 0 }}>
              {data.items.map((item) => (
                <li className={`ev ${item.source === "checks" && !(item.kind === "check" && item.ok) ? "now" : ""}`} key={item.id}>
                  <b>{itemTitle(item, data.scope.monitor?.id)}</b>{" "}
                  <span className="chip">{t(SOURCE_LABEL[item.source])}</span>
                  <time>{fmtTime(item.at, { utc: true, seconds: true })}</time>
                  <ItemBody item={item} />
                  <Links item={item} />
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted">{t("No evidence items are available in this window.")}</p>
          )}

          <details className="ev-src">
            <summary>{t("Where we looked")} <span className="faint">{t("{n} of {total} sources have evidence").replace("{n}", String(SOURCE_ORDER.filter((n) => data.sources[n].status === "available").length)).replace("{total}", String(SOURCE_ORDER.length))}</span></summary>
            {SOURCE_ORDER.map((name) => {
              const source = data.sources[name];
              const detail = !source.complete && source.reason ? t(REASON_TEXT[source.reason]) : source.reason && source.status !== "available" ? t(REASON_TEXT[source.reason]) : source.status === "empty" ? t("Checked; no events in this window.") : "";
              return (
                <div key={name} className="route" style={{ alignItems: "flex-start" }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <b style={{ fontWeight: 500 }}>{t(SOURCE_LABEL[name])}</b>
                    {detail && <small>{detail}</small>}
                    {source.truncated && <small>{t("There is more than shown here.")}</small>}
                  </div>
                  <span className={`pill ${availabilityTone(source.status)}`}>{availabilityLabel(source.status)}</span>
                </div>
              );
            })}
          </details>
          {data.truncated && <small className="faint" style={{ display: "block", marginTop: 8 }}>{t("There is more evidence than fits here. Only part of it is shown.")}</small>}
        </>
      )}
    </div>
  );
}
