import { adoptProject, backToAll, navigate } from "../lib/nav";
import { t } from "../lib/i18n";
import { useEffect, useRef, useState } from "react";
import { api, type Monitor, type StatusPage, type Subscriber } from "../lib/api";
import Modal from "@openuptime/ui/modal";
import Segmented from "@openuptime/ui/segmented";
import EmptyState from "@openuptime/ui/empty-state";
import PageHeader from "@openuptime/ui/page-header";
import { SkeletonPage } from "./Skeleton";
import LoadProblem, { loadProblemKind, type LoadProblemKind } from "./LoadProblem";
import { errorMessage } from "../lib/errors";

export default function StatusPages() {
  const [pages, setPages] = useState<StatusPage[] | null>(null);
  const [open, setOpen] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const request = useRef(0);
  const load = async () => {
    const ask = ++request.current;
    try {
      const list = await api.statusPages();
      if (ask !== request.current) return false;
      setPages(list);
      setLoadErr("");
      return true;
    } catch (e) {
      if (ask !== request.current) return false;
      setLoadErr(errorMessage(e));
      return false;
    }
  };
  useEffect(() => {
    void load();
    return () => { request.current++; };
  }, []);
  return (
    <>
      <PageHeader title={t("Status pages")} description={t("Public pages your customers can check before they email you.")}
        actions={<button className="btn primary" onClick={() => setOpen(true)}>{t("+ New status page")}</button>} />
      {loadErr && pages !== null && <p className="err" role="alert">{loadErr}</p>}
      {pages === null && loadErr && (
        <LoadProblem title={t("Could not load status pages")} message={loadErr} onRetry={() => { setLoadErr(""); void load(); }} />
      )}
      {pages === null && !loadErr && (
        <div className="sp-grid" role="status" aria-busy="true" aria-label={t("Loading…")}>
          {[0, 1, 2].map((i) => <div className="card" key={i} aria-hidden="true" style={{ padding: 18 }}><i className="sk" style={{ width: "55%", height: 18 }} /><i className="sk" style={{ width: "80%", marginTop: 12 }} /><i className="sk" style={{ width: "35%", marginTop: 8 }} /></div>)}
        </div>
      )}
      {pages !== null && (pages.length === 0 ? (
        <EmptyState title={t("No status pages")} description={t("Publish one in a minute.")}
          action={<button className="btn primary" onClick={() => setOpen(true)}>{t("+ Create a status page")}</button>} />
      ) : (
        <div className="sp-grid">
          {pages.map((p) => (
            <div className="card sp-card" key={p.id}>
              <div className="sp-h">
                <h3>{p.title}</h3>
                <span className="chip">{t(p.theme === "auto" ? "Auto" : p.theme === "dark" ? "Dark" : "Light")}</span>
              </div>
              <a className="mono sp-url" href={`/status/${p.slug}`} target="_blank">/status/{p.slug} ↗</a>
              <p className="faint" style={{ fontSize: 13 }}>{p.monitorIds?.length ?? 0} {t("components")}</p>
              <div className="sp-f">
                <a className="btn sm" href={`/app/status-pages/${p.id}`}>{t("Edit")}</a>
                <a className="btn sm" href={`/status/${p.slug}`} target="_blank">{t("Open page")}</a>
              </div>
            </div>
          ))}
        </div>
      ))}
      {open && <Create onClose={() => setOpen(false)} />}
    </>
  );
}

function Create({ onClose }: { onClose: () => void }) {
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: React.SyntheticEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const p = await api.createStatusPage({ title, slug, monitorIds: [] });
      navigate(`/app/status-pages/${p.id}`);
    } catch (e) { setErr(errorMessage(e)); setBusy(false); }
  }
  return (
    <Modal as="form" onClose={onClose} onSubmit={submit} title={t("New status page")}>
      <label className="fld">{t("Title")}<input className="in" required autoFocus value={title} onChange={(e) => { setTitle(e.target.value); if (!slug) setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")); }} placeholder={t("Acme Status")} /></label>
      <label className="fld">{t("Slug")}<input className="in mono" required pattern="[a-z0-9-]{3,40}" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="acme" /></label>
      {err && <p className="err" role="alert">{err}</p>}
      <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
        <button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button><button className="btn primary" disabled={busy}>{busy ? t("Creating…") : t("Create")}</button>
      </div>
    </Modal>
  );
}

type Comp = { monitorId: string; groupName: string };
const DEFAULT_GROUP = "Services";
const heading = (o: string) => ({ operational: "Everything is running smoothly.", degraded: "Some systems are degraded.", outage: "We’re experiencing an outage." }[o] ?? "");

export function StatusPageEditor({ id }: { id: string }) {
  const [page, setPage] = useState<StatusPage | null>(null);
  const [comps, setComps] = useState<Comp[]>([]);
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState("");
  const [err, setErr] = useState("");
  const [upgrade, setUpgrade] = useState<string | undefined>();
  const [problem, setProblem] = useState<{ kind: LoadProblemKind; message: string } | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setPage(null);
    setProblem(null);
    setErr("");
    (async () => {
      try {
        const p = await api.statusPage(id);
        if (!active) return;
        adoptProject(p.projectId);
        const ms = await api.monitors();
        if (!active) return;
        setPage(p);
        setComps((p.components ?? (p.monitorIds ?? []).map((monitorId) => ({ monitorId, groupName: null }))).map((c) => ({ monitorId: c.monitorId, groupName: c.groupName || DEFAULT_GROUP })));
        setMonitors(ms);
      } catch (e) {
        if (active) setProblem({ kind: loadProblemKind(e), message: errorMessage(e) });
      }
    })();
    return () => { active = false; };
  }, [id, reload]);
  if (!page) {
    if (problem) return (
      <LoadProblem
        back={{ href: "/app/status-pages", label: t("← Status pages") }}
        title={problem.kind === "not-found" ? t("Status page not found") : t("Could not load this status page")}
        message={problem.kind === "not-found" ? t("It may have been deleted, or it is outside the active project.") : problem.message}
        onRetry={() => { setProblem(null); setReload((n) => n + 1); }}
      />
    );
    return <SkeletonPage back={{ href: "/app/status-pages", label: t("← Status pages") }} cards={2} />;
  }
  const byId = new Map(monitors.map((m) => [m.id, m]));
  const shown = comps.filter((c) => byId.has(c.monitorId));
  const free = monitors.filter((m) => !comps.some((c) => c.monitorId === m.id));
  const move = (i: number, d: number) => {
    const n = [...comps];
    const j = i + d;
    if (j < 0 || j >= n.length) return;
    [n[i], n[j]] = [n[j], n[i]];
    setComps(n);
  };
  const groups = [...new Set(shown.map((c) => c.groupName))];
  const overall = shown.some((c) => byId.get(c.monitorId)!.status === "down") ? "outage" : shown.some((c) => byId.get(c.monitorId)!.status === "degraded") ? "degraded" : "operational";
  async function save() {
    setPending("save");
    setErr("");
    try {
      await api.updateStatusPage(id, { title: page!.title, theme: page!.theme, showLatency: page!.showLatency, externalUrl: (page!.externalUrl ?? "").trim(), hideBranding: !!page!.hideBranding, uptimeOkPct: page!.uptimeOkPct ?? 99.9, uptimeWarnPct: page!.uptimeWarnPct ?? 98, mcpEnabled: page!.mcpEnabled !== false, maintenanceReminderHours: page!.maintenanceReminderHours ?? 24, customCss: page!.customCss ?? "", components: comps } as Partial<StatusPage>);
      setSaved(true);
      setTimeout(() => setSaved(false), 1800);
    } catch (e) {
      const x = e as Error & { code?: string; upgradeUrl?: string };
      setErr(x.code === "branding_not_allowed" ? t("Your plan cannot hide the OpenUptime branding.") : errorMessage(x));
      setUpgrade(x.code ? x.upgradeUrl : undefined);
    }
    setPending("");
  }
  return (
    <>
      <p className="crumb-back"><a href="/app/status-pages" className="muted" onClick={backToAll}>{t("← Status pages")}</a></p>
      <div className="ph">
        <div style={{ minWidth: 0 }}>
          <h1 className="ph-title">{page.title}</h1>
          <p className="ph-sub mono"><a style={{ color: "var(--accent)" }} href={`/status/${page.slug}`} target="_blank">/status/{page.slug} ↗</a></p>
        </div>
        <div className="ph-actions">
          <button className="btn danger-l" disabled={!!pending} onClick={async () => {
            if (!confirm(t("Delete this status page?"))) return;
            setPending("delete");
            try { await api.deleteStatusPage(id); navigate("/app/status-pages"); } catch (e) { setErr(errorMessage(e)); setPending(""); }
          }}>{pending === "delete" ? t("Deleting…") : t("Delete")}</button>
          <button className="btn primary" disabled={!!pending} onClick={save}>{pending === "save" ? t("Saving…") : saved ? t("Saved ✓") : t("Save")}</button>
        </div>
      </div>
      {err && <p className="err" role="alert">{err}{upgrade && <> <a href={upgrade}>{t("Upgrade")}</a></>}</p>}
      <div className="cols">
        <div className="col">
          <div className="card cc">
            <div className="cc-h"><h3>{t("Branding")}</h3></div>
            <label className="fld">{t("Title")}<input className="in" value={page.title} onChange={(e) => setPage({ ...page, title: e.target.value })} /></label>
            <div className="fld">{t("Slug")}<div className="in mono faint ro">/status/{page.slug}</div></div>
            <div className="fld">{t("Theme")}
              <Segmented label={t("Theme")} value={page.theme} onChange={(th) => setPage({ ...page, theme: th })} options={(["light", "dark", "auto"] as const).map((th) => ({ value: th, label: t(th === "auto" ? "Auto" : th === "dark" ? "Dark" : "Light") }))} />
            </div>
            <label className="fld">{t("Website link (optional)")}<input className="in" type="url" inputMode="url" placeholder="https://example.com" maxLength={2048} value={page.externalUrl ?? ""} onChange={(e) => setPage({ ...page, externalUrl: e.target.value })} /><small className="faint">{t("Shows an external-link icon next to the title that opens this address.")}</small></label>
            <button type="button" className="route tog" onClick={() => setPage({ ...page, showLatency: !page.showLatency })}>
              <div><b style={{ fontWeight: 500 }}>{t("Show response times")}</b><small>{t("Display latency next to each component")}</small></div>
              <span className={`tg ${page.showLatency ? "on" : ""}`} />
            </button>
            {/* a page that already hides the brand keeps the flag after a downgrade; the toggle stays usable to turn it off */}
            <button type="button" className="route tog" disabled={page.branding?.allowed === false && !page.hideBranding} onClick={() => setPage({ ...page, hideBranding: !page.hideBranding })}>
              <div><b style={{ fontWeight: 500 }}>{t("Hide OpenUptime branding")}</b><small>{t("Remove the OpenUptime mark and “Powered by” line. The header shows the logo of your website link instead.")}</small></div>
              <span className={`tg ${page.hideBranding ? "on" : ""}`} />
            </button>
            {page.branding?.allowed === false && (
              <p className="faint" style={{ fontSize: 13, margin: 0 }}>
                {page.hideBranding ? t("Your plan no longer includes this, so OpenUptime branding is shown again.") : t("Not included in your plan.")}
                {page.branding.upgradeUrl && <> <a href={page.branding.upgradeUrl}>{t("Upgrade")}</a></>}
              </p>
            )}
          </div>

          <div className="card cc">
            <div className="cc-h"><h3>{t("Uptime and notifications")}</h3></div>
            <div className="fld">{t("Uptime bar colors")}
              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <label className="faint" style={{ fontSize: 13 }}>{t("Green from (%)")} <input className="in" style={{ width: 90 }} type="number" min={1} max={100} step="0.01" value={page.uptimeOkPct ?? 99.9} onChange={(e) => setPage({ ...page, uptimeOkPct: Number(e.target.value) })} /></label>
                <label className="faint" style={{ fontSize: 13 }}>{t("Amber from (%)")} <input className="in" style={{ width: 90 }} type="number" min={1} max={100} step="0.01" value={page.uptimeWarnPct ?? 98} onChange={(e) => setPage({ ...page, uptimeWarnPct: Number(e.target.value) })} /></label>
              </div>
              <small className="faint">{t("A day below the amber value is shown red. The amber value must be lower than the green one.")}</small>
            </div>
            <label className="fld">{t("Remind subscribers before maintenance (hours)")}<input className="in" style={{ width: 120 }} type="number" min={0} max={168} step={1} value={page.maintenanceReminderHours ?? 24} onChange={(e) => setPage({ ...page, maintenanceReminderHours: Number(e.target.value) })} /><small className="faint">{t("Confirmed subscribers get one email this long before a window starts. 0 turns reminders off.")}</small></label>
            <button type="button" className="route tog" onClick={() => setPage({ ...page, mcpEnabled: page.mcpEnabled === false })}>
              <div><b style={{ fontWeight: 500 }}>{t("Allow the public MCP tools to read this page")}</b><small>{t("Controls the public, read-only MCP tools only. The page, its feeds and llms.txt stay public either way.")}</small></div>
              <span className={`tg ${page.mcpEnabled !== false ? "on" : ""}`} />
            </button>
          </div>

          <div className="card cc">
            <div className="cc-h"><h3>{t("Custom CSS")}</h3></div>
            <label className="fld">{t("Stylesheet for the public page (optional)")}
              <textarea className="in mono" rows={8} maxLength={20000} spellCheck={false} value={page.customCss ?? ""} placeholder={".pub-hd h1 { letter-spacing: -0.02em; }\n:root { --accent: #2563eb; }"} onChange={(e) => setPage({ ...page, customCss: e.target.value })} />
              <small className="faint">{t("Applied after the page's own styles. It cannot load anything: url(), @import, @font-face and escapes are refused. Up to 20,000 characters.")}</small>
            </label>
          </div>

          <div className="card cc">
            <div className="cc-h"><h3>{t("Components")}</h3><span className="faint" style={{ fontSize: 13 }}>{shown.length}</span></div>
            {shown.length === 0 && <p className="muted">{t("No components yet. Add a monitor below.")}</p>}
            {comps.map((c, i) => {
              const m = byId.get(c.monitorId);
              if (!m) return null;
              return (
                <div className="comp-r" key={c.monitorId}>
                  <span className={`dot ${m.status === "up" ? "up" : m.status === "degraded" ? "warn" : "down"}`} />
                  <span className="comp-n">{m.name}</span>
                  <input className="in comp-g" aria-label={t("Group")} value={c.groupName} placeholder={t("Group")} onChange={(e) => setComps(comps.map((x, k) => (k === i ? { ...x, groupName: e.target.value } : x)))} />
                  <span className="comp-a">
                    <button type="button" className="btn sm" aria-label={t("Move up")} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                    <button type="button" className="btn sm" aria-label={t("Move down")} disabled={i === comps.length - 1} onClick={() => move(i, 1)}>↓</button>
                    <button type="button" className="btn sm" aria-label={t("Remove")} onClick={() => setComps(comps.filter((_, k) => k !== i))}>✕</button>
                  </span>
                </div>
              );
            })}
            {free.length > 0 && (
              <div className="comp-add">
                <small className="faint">{t("Add a monitor")}</small>
                <div className="chips">
                  {free.map((m) => (
                    <button type="button" key={m.id} className="chip add" onClick={() => setComps([...comps, { monitorId: m.id, groupName: comps[comps.length - 1]?.groupName ?? DEFAULT_GROUP }])}>+ {m.name}</button>
                  ))}
                </div>
              </div>
            )}
            {monitors.length === 0 && <p className="muted">{t("Create a monitor first.")}</p>}
          </div>

          <Embed slug={page.slug} />
          <Subscribers pageId={id} />
        </div>

        <div className="col">
          <div className="card cc prev">
            <div className="cc-h"><h3>{t("Live preview")}</h3><a className="btn sm" href={`/status/${page.slug}`} target="_blank">{t("Open page")}</a></div>
            <div className="prev-b">
              <span className={`pill ${overall === "outage" ? "down" : overall === "degraded" ? "degraded" : "up"}`}>{overall === "operational" ? t("All systems operational") : t(overall)}</span>
              <h2 className="prev-h">{t(heading(overall))}</h2>
              {groups.map((g) => (
                <div key={g}>
                  <div className="prev-g">{g}</div>
                  {shown.filter((c) => c.groupName === g).map((c) => {
                    const m = byId.get(c.monitorId)!;
                    return (
                      <div className="prev-r" key={c.monitorId}>
                        <span className={`dot ${m.status === "up" ? "up" : m.status === "degraded" ? "warn" : "down"}`} />
                        <span className="prev-n">{m.name}</span>
                        {page.showLatency && m.avgLatency24h != null && <span className="mono faint">{Math.round(m.avgLatency24h)} ms</span>}
                        <span className="mono">{m.uptime24h != null ? `${m.uptime24h.toFixed(2)}%` : "—"}</span>
                      </div>
                    );
                  })}
                </div>
              ))}
              {shown.length === 0 && <p className="faint" style={{ fontSize: 13 }}>{t("Nothing to show yet.")}</p>}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

function Subscribers({ pageId }: { pageId: string }) {
  const [subs, setSubs] = useState<Subscriber[] | null>(null);
  const [removing, setRemoving] = useState("");
  const [err, setErr] = useState("");
  const request = useRef(0);
  const load = async () => {
    const ask = ++request.current;
    try {
      const list = await api.subscribers(pageId);
      if (ask !== request.current) return;
      setSubs(list);
      setErr("");
    } catch (e) {
      if (ask === request.current) setErr(errorMessage(e, "Could not load subscribers."));
    }
  };
  useEffect(() => {
    setSubs(null);
    setErr("");
    void load();
    return () => { request.current++; };
  }, [pageId]);
  if (!subs) return (
    <div className="card cc">
      <div className="cc-h"><h3>{t("Subscribers")}</h3></div>
      {err ? <><p className="err" role="alert">{err}</p><button type="button" className="btn sm" onClick={() => { setErr(""); void load(); }}>{t("Try again")}</button></> : <p className="muted" role="status">{t("Loading…")}</p>}
    </div>
  );
  return (
    <div className="card cc">
      <div className="cc-h"><h3>{t("Subscribers")}</h3><span className="faint" style={{ fontSize: 13 }}>{subs.length}</span></div>
      {err && <p className="err" role="alert">{err}</p>}
      {subs.length === 0 && <p className="muted" style={{ marginTop: 8 }}>{t("No subscribers yet.")}</p>}
      {subs.map((s) => (
        <div key={s.id} className="route sub-r">
          <span className="mono" style={{ flex: 1, minWidth: 0, wordBreak: "break-all" }}>{s.email}</span>
          <span className={`pill ${s.confirmedAt ? "up" : "pending"}`}>{s.confirmedAt ? t("Confirmed") : t("Pending")}</span>
          <button className="btn sm" disabled={removing === s.id} onClick={async () => {
            setRemoving(s.id);
            try { await api.deleteSubscriber(pageId, s.id); await load(); } catch (e) { setErr(errorMessage(e)); } finally { setRemoving(""); }
          }}>{removing === s.id ? t("Removing…") : t("Remove")}</button>
        </div>
      ))}
    </div>
  );
}

/** Copy-paste snippets for showing this page's state on another site. */
function Embed({ slug }: { slug: string }) {
  const origin = typeof location === "undefined" ? "" : location.origin;
  const [copied, setCopied] = useState("");
  const items = [
    { k: "badge", label: t("Badge"), code: `<script src="${origin}/embed.js" data-slug="${slug}" async></script>\n<noscript><a href="${origin}/status/${slug}">System status</a></noscript>` },
    { k: "banner", label: t("Banner (only during incidents)"), code: `<script src="${origin}/embed.js" data-slug="${slug}" data-mode="banner" async></script>` },
    { k: "iframe", label: t("Iframe (components and incidents)"), code: `<iframe src="${origin}/status/${slug}?embed=1" title="System status" width="100%" height="480" style="border:0" loading="lazy"></iframe>` },
    { k: "img", label: t("Image (README, email)"), code: `<img src="${origin}/api/public/status/${slug}/badge.svg" alt="status">` },
    { k: "md", label: t("Markdown (README)"), code: `[![Status](${origin}/api/public/status/${slug}/badge.svg)](${origin}/status/${slug})` },
    { k: "rss", label: t("RSS feed"), code: `${origin}/api/public/status/${slug}/rss.xml` },
    { k: "ics", label: t("Maintenance calendar (iCal)"), code: `${origin}/api/public/status/${slug}/maintenance.ics` },
  ];
  return (
    <div className="card cc">
      <div className="cc-h"><h3>{t("Embed")}</h3><a className="btn sm" href="/docs/embed" target="_blank">{t("Docs")}</a></div>
      <p className="muted" style={{ marginBottom: 12 }}>{t("Show this page's live state on your own site or README.")}</p>
      {items.map((i) => (
        <div key={i.k} style={{ marginBottom: 12 }}>
          <div className="faint" style={{ fontSize: 13, marginBottom: 4 }}>{i.label}</div>
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <code className="mono" style={{ flex: 1, minWidth: 0, wordBreak: "break-all", whiteSpace: "pre-wrap", fontSize: 12, padding: "8px 10px", border: "1px solid var(--line)", borderRadius: 8 }}>{i.code}</code>
            <button type="button" className="btn sm" onClick={async () => {
              try { await navigator.clipboard.writeText(i.code); setCopied(i.k); setTimeout(() => setCopied(""), 1500); } catch {}
            }}>{copied === i.k ? t("Copied") : t("Copy")}</button>
          </div>
        </div>
      ))}
    </div>
  );
}
