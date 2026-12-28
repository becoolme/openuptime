import { useEffect, useState } from "react";
import Modal from "@openuptime/ui/modal";
import { useConfirm } from "@openuptime/ui/confirm";
import { t } from "../lib/i18n";
import { ago, api, type Inventory, type InventoryPreview } from "../lib/api";

const REFRESH_OPTIONS = [[60, "1 minute"], [300, "5 minutes"], [900, "15 minutes"], [3600, "1 hour"], [21600, "6 hours"], [86400, "1 day"]] as const;

const valueText = (v: unknown) => v === undefined || v === null ? "—" : typeof v === "string" ? v : JSON.stringify(v);

function parseHeaders(raw: string): Record<string, string> {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Headers must be a JSON object of string values"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.values(parsed).some((v) => typeof v !== "string")) {
    throw new Error("Headers must be a JSON object of string values");
  }
  return Object.fromEntries(Object.entries(parsed as Record<string, string>));
}

/** Project manager UI for bounded HTTPS JSON inventories: manual preview/apply, opt-in refresh and explicit removals. */
export default function MonitorInventory({ onClose, onImported }: { onClose: () => void; onImported: () => void }) {
  const [list, setList] = useState<Inventory[] | null>(null);
  const [name, setName] = useState("");
  const [source, setSource] = useState("inventory:production");
  const [url, setUrl] = useState("");
  const [headers, setHeaders] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [error, setError] = useState("");
  const [previews, setPreviews] = useState<Record<string, InventoryPreview>>({});
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [editing, setEditing] = useState<{ id: string; name: string; url: string; headers: string } | null>(null);
  const [editError, setEditError] = useState("");
  const [confirmUi, askConfirm] = useConfirm();

  const load = () => api.inventories().then(setList).catch((e) => setError((e as Error).message));
  useEffect(() => { load(); }, []);

  const replace = (inventory: Inventory) => setList((rows) => rows?.map((r) => r.id === inventory.id ? inventory : r) ?? rows);

  async function create(e: React.SyntheticEvent) {
    e.preventDefault();
    setFormError(""); setError("");
    if (!name.trim() || !source.trim() || !url.trim()) { setFormError(t("Enter a name, source and HTTPS URL")); return; }
    let parsedHeaders: Record<string, string>;
    try { parsedHeaders = parseHeaders(headers); } catch (x) { setFormError(t((x as Error).message)); return; }
    setBusy(true);
    try {
      await api.createInventory({ name: name.trim(), source: source.trim(), url: url.trim(), headers: parsedHeaders });
      setName(""); setHeaders(""); setUrl("");
      await load();
    } catch (x) { setFormError((x as Error).message || t("The connection could not be created")); }
    finally { setBusy(false); }
  }

  function clearPreview(id: string) {
    setPreviews((p) => { const next = { ...p }; delete next[id]; return next; });
    setPicked((p) => { const next = { ...p }; delete next[id]; return next; });
  }

  async function runPreview(inventory: Inventory) {
    clearPreview(inventory.id);
    setError(""); setBusy(true);
    try {
      const result = await api.previewInventory(inventory.id);
      setPreviews((p) => ({ ...p, [inventory.id]: result }));
      replace(result.inventory);
    } catch (x) {
      setError(`${inventory.name}: ${(x as Error).message || t("Preview failed")}`);
      await load();
    } finally { setBusy(false); }
  }

  async function runApply(inventory: Inventory) {
    const preview = previews[inventory.id];
    if (!preview) return;
    setError(""); setBusy(true);
    try {
      const remove = picked[inventory.id] ?? [];
      await api.applyInventory(inventory.id, { destination: preview.destination, previewToken: preview.previewToken, ...(remove.length ? { remove } : {}) });
      clearPreview(inventory.id);
      await load();
      onImported();
    } catch (x) {
      clearPreview(inventory.id);
      setError(`${inventory.name}: ${(x as Error).message || t("Apply failed")}`);
      await load();
    } finally { setBusy(false); }
  }

  async function saveEdit(e: React.SyntheticEvent, inventory: Inventory) {
    e.preventDefault();
    if (!editing) return;
    setEditError(""); setError("");
    if (!editing.name.trim() || !editing.url.trim()) { setEditError(t("Enter a name and HTTPS URL")); return; }
    let parsedHeaders: Record<string, string>;
    try { parsedHeaders = parseHeaders(editing.headers); } catch (x) { setEditError(t((x as Error).message)); return; }
    setBusy(true);
    try {
      replace(await api.updateInventory(inventory.id, { name: editing.name.trim(), url: editing.url.trim(), headers: parsedHeaders }));
      clearPreview(inventory.id);
      setEditing(null);
    } catch (x) { setEditError((x as Error).message || t("Could not save")); }
    finally { setBusy(false); }
  }

  async function updateRefresh(inventory: Inventory, patch: { refreshEnabled?: boolean; refreshIntervalSec?: number }) {
    setError(""); setBusy(true);
    try {
      replace(await api.updateInventory(inventory.id, patch));
      clearPreview(inventory.id);
    } catch (x) { setError((x as Error).message); }
    finally { setBusy(false); }
  }

  const toggleRemoval = (inventoryId: string, sourceId: string, on: boolean) =>
    setPicked((p) => {
      const cur = p[inventoryId] ?? [];
      return { ...p, [inventoryId]: on ? [...new Set([...cur, sourceId])] : cur.filter((x) => x !== sourceId) };
    });

  return <>
    <Modal onClose={onClose} title={t("JSON inventories")} closeLabel={t("Close")} dismissable={!busy} backdropClose={false} style={{ maxWidth: 920 }} footer={
      <div className="mbtns"><button className="btn" disabled={busy} onClick={onClose}>{t("Close")}</button></div>
    }>
      <form className="card sect" onSubmit={create}>
        <h3>{t("New inventory connection")}</h3>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <label className="fld">{t("Name")}<input className="in" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="fld">{t("Source namespace")}<input className="in mono" maxLength={80} value={source} onChange={(e) => setSource(e.target.value)} /></label>
        </div>
        <label className="fld">{t("Inventory URL (HTTPS)")}<input className="in mono" maxLength={2048} value={url} placeholder="https://inventory.example.com/services.json" onChange={(e) => setUrl(e.target.value)} /></label>
        <label className="fld">{t("Headers (JSON object, optional)")}<textarea className="in mono" rows={2} value={headers} placeholder={'{"Authorization":"Bearer …"}'} onChange={(e) => setHeaders(e.target.value)} /></label>
        {formError && <p className="err" role="alert">{formError}</p>}
        <div><button className="btn primary" disabled={busy}>{busy ? t("Creating…") : t("Create connection")}</button></div>
      </form>

      {error && <p className="err" role="alert">{error}</p>}

      <h3>{t("Connected inventories")}</h3>
      {list === null && <p className="muted">{t("Loading…")}</p>}
      {list?.length === 0 && <p className="muted">{t("No inventory connections yet.")}</p>}
      {list?.map((inv) => {
        const preview = previews[inv.id];
        const selected = picked[inv.id] ?? [];
        const applyDisabled = busy || !preview || (!preview.canApply && selected.length === 0);
        return <div className="card sect" key={inv.id}>
          <div style={{ display: "flex", gap: 10, justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap" }}>
            <div>
              <b>{inv.name}</b>
              <div className="muted mono" style={{ fontSize: 12, overflowWrap: "anywhere" }}>{inv.source} · {inv.url}</div>
              <div className="muted" style={{ fontSize: 13 }}>{t("Last successful sync")}: {inv.lastSyncedAt ? ago(inv.lastSyncedAt) : t("Never")}{inv.lastFetchedAt ? ` · ${t("Last fetched")}: ${ago(inv.lastFetchedAt)}` : ""}</div>
              {inv.lastError && <div className="err" role="alert">{t("Last failure")}: {inv.lastError}</div>}
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="btn sm" disabled={busy} onClick={() => runPreview(inv)}>{t("Preview")}</button>
              <button type="button" className="btn sm" disabled={busy} aria-expanded={editing?.id === inv.id} onClick={() => {
                setEditError("");
                setEditing(editing?.id === inv.id ? null : { id: inv.id, name: inv.name, url: inv.url, headers: Object.keys(inv.headers).length ? JSON.stringify(inv.headers) : "" });
              }}>{t("Edit")}</button>
              <button type="button" className="btn sm danger-l" disabled={busy} onClick={() => askConfirm({
                title: t("Remove connection"),
                message: t("Remove this inventory connection? Its monitors stay, unchanged. Its source namespace cannot be connected again while those monitors exist."),
                confirmLabel: t("Remove"),
                busyLabel: t("Removing…"),
                cancelLabel: t("Cancel"),
                onConfirm: async () => {
                  setBusy(true); setError("");
                  try {
                    await api.deleteInventory(inv.id);
                    setList((rows) => rows?.filter((r) => r.id !== inv.id) ?? rows);
                  } catch (x) { setError((x as Error).message); }
                  finally { setBusy(false); }
                },
              })}>{t("Delete")}</button>
            </div>
          </div>
          {editing?.id === inv.id && <form style={{ marginTop: 10 }} onSubmit={(e) => saveEdit(e, inv)}>
            <label className="fld">{t("Name")}<input className="in" maxLength={120} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
            <label className="fld">{t("Inventory URL (HTTPS)")}<input className="in mono" maxLength={2048} value={editing.url} onChange={(e) => setEditing({ ...editing, url: e.target.value })} /></label>
            <label className="fld">{t("Headers (JSON object, optional)")}<textarea className="in mono" rows={2} value={editing.headers} onChange={(e) => setEditing({ ...editing, headers: e.target.value })} /></label>
            <p className="muted" style={{ fontSize: 12 }}>{t("Masked header values keep what is stored. Replace or clear them when the URL moves to another origin.")}</p>
            {editError && <p className="err" role="alert">{editError}</p>}
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn sm primary" disabled={busy}>{t("Save")}</button>
              <button type="button" className="btn sm" disabled={busy} onClick={() => setEditing(null)}>{t("Cancel")}</button>
            </div>
          </form>}
          <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 10, flexWrap: "wrap" }}>
            <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input type="checkbox" checked={inv.refreshEnabled} disabled={busy} onChange={(e) => updateRefresh(inv, { refreshEnabled: e.target.checked })} />
              {t("Periodic refresh")}
            </label>
            {inv.refreshEnabled && (
              <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {t("Every")}
                <select className="in" value={inv.refreshIntervalSec} disabled={busy} onChange={(e) => updateRefresh(inv, { refreshIntervalSec: Number(e.target.value) })}>
                  {REFRESH_OPTIONS.map(([seconds, label]) => <option key={seconds} value={seconds}>{t(label)}</option>)}
                </select>
              </label>
            )}
            <span className="muted" style={{ fontSize: 12 }}>{t("Removals require confirmation.")}</span>
          </div>

          {preview && <div style={{ marginTop: 12 }}>
            <h4 style={{ margin: "8px 0" }}>{t("Inventory preview")}</h4>
            <p className="muted">{t("Destination project")}: <b>{preview.destination.projectName ?? "—"}</b> · {t("Additions")}: {preview.additions.length} · {t("Edits")}: {preview.edits.length} · {t("Missing targets")}: {preview.missing.length} · {t("Conflicts")}: {preview.conflicts.length} · {t("Skipped rows")}: {preview.skipped.length} · {t("Unchanged")}: {preview.unchanged.length}</p>
            {preview.capacity && preview.capacity.active + preview.capacity.requested > preview.capacity.max && <p className="err" role="alert">{t("Inventory exceeds the active monitor limit")}: {preview.capacity.active} + {preview.capacity.requested} &gt; {preview.capacity.max}</p>}
            <div style={{ maxHeight: "38vh", overflow: "auto" }}>
              <table style={{ width: "100%" }}>
                <thead><tr><th>{t("Service")}</th><th>{t("Status")}</th><th>{t("Details")}</th></tr></thead>
                <tbody>
                  {preview.additions.map((a) => <tr key={`add-${a.sourceId}`}><td>{a.name}<div className="muted mono" style={{ fontSize: 11 }}>{a.sourceId}</div></td><td>{t("Add")}</td><td><span className="mono">{a.target}</span>{a.warnings.map((w) => <div className="muted" key={w}>{t(w)}</div>)}</td></tr>)}
                  {preview.edits.map((e) => <tr key={`edit-${e.sourceId}`}><td>{e.name}<div className="muted mono" style={{ fontSize: 11 }}>{e.sourceId}</div></td><td>{t("Edit")}</td><td>{e.changes.map((c) => <div key={c.field}><span className="mono">{c.field}</span>: {valueText(c.from)} → {valueText(c.to)}</div>)}{e.warnings.map((w) => <div className="muted" key={w}>{t(w)}</div>)}</td></tr>)}
                  {preview.missing.map((m) => <tr key={`miss-${m.sourceId}`}><td>{m.name}<div className="muted mono" style={{ fontSize: 11 }}>{m.sourceId}</div></td><td>{t("Missing")}</td><td>{m.target} <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}><input type="checkbox" disabled={busy} checked={selected.includes(m.sourceId)} onChange={(e) => toggleRemoval(inv.id, m.sourceId, e.target.checked)} />{t("Remove")}</label></td></tr>)}
                  {preview.conflicts.map((c) => <tr key={`conflict-${c.index}-${c.sourceId}`}><td>{c.name ?? c.sourceId}<div className="muted mono" style={{ fontSize: 11 }}>{c.sourceId}</div></td><td>{t("Conflict")}</td><td className="err">{c.error}</td></tr>)}
                  {preview.skipped.map((s) => <tr key={`skip-${s.index}`}><td>#{s.index + 1} {s.name ?? ""}{s.sourceId && <div className="muted mono" style={{ fontSize: 11 }}>{s.sourceId}</div>}</td><td>{t("skipped")}</td><td className="err">{s.error}</td></tr>)}
                </tbody>
              </table>
            </div>
            <div style={{ marginTop: 8 }}>
              <button type="button" className="btn primary" disabled={applyDisabled} onClick={() => runApply(inv)}>{busy ? t("Applying…") : t("Apply changes")}</button>
              {!preview.additions.length && !preview.edits.length && selected.length === 0 && <span className="muted"> {t("No changes to apply.")}</span>}
            </div>
          </div>}
        </div>;
      })}
    </Modal>
    {confirmUi}
  </>;
}
