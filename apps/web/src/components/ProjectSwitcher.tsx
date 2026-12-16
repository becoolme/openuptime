import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Project } from "../lib/api";
import { t } from "../lib/i18n";
import { authClient } from "../lib/auth-client";
import { useBusy } from "@openuptime/ui/use-busy";
import { useConfirm } from "@openuptime/ui/confirm";
import { selectProject as select, switchScope } from "../lib/nav";
import { scrollEdges } from "../lib/scroll-edges";
import { ALL, COOKIE, isAllProjects, setProjectCookie } from "../lib/scope";

/** A list with at most a few rows in view: fades at the edge that still has rows behind it, so it reads as scrollable. */
function ScrollList({ children, deps }: { children: React.ReactNode; deps: unknown[] }) {
  const el = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ top: false, bottom: false });
  const measure = useCallback(() => {
    const e = el.current;
    if (!e) return;
    const next = scrollEdges(e.scrollTop, e.clientHeight, e.scrollHeight);
    setEdges((c) => (c.top === next.top && c.bottom === next.bottom ? c : next));
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(measure, deps);
  return (
    <div className={`menu-scroll${edges.top ? " more-t" : ""}${edges.bottom ? " more-b" : ""}`}>
      <div className="menu-list" ref={el} onScroll={measure}>{children}</div>
    </div>
  );
}

/** Sidebar workspace block: shows the workspace and active project, and switches / creates / renames / deletes projects. */
export default function ProjectSwitcher() {
  const [org, setOrg] = useState("");
  const [projects, setProjects] = useState<Project[]>([]);
  const [current, setCurrent] = useState("");
  const [all, setAll] = useState(() => isAllProjects());
  const [orgs, setOrgs] = useState<{ id: string; name: string }[]>([]);
  const [orgId, setOrgId] = useState("");
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addingWs, setAddingWs] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [wsName, setWsName] = useState("");
  const [name, setName] = useState("");
  const [renameName, setRenameName] = useState("");
  const [err, setErr] = useState("");
  const [busy, run] = useBusy();
  const [confirmUi, askConfirm] = useConfirm();
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ text: "", at: 0 });
  const [focusKey, setFocusKey] = useState("");

  useEffect(() => {
    const load = () => {
      Promise.all([api.projects(), api.me()]).then(([p, m]) => { setProjects(p); setCurrent(m.projectId); setAll(isAllProjects()); setOrg(m.organization.name); setOrgId(m.organization.id); }).catch(() => {});
      authClient.organization.list().then((r) => setOrgs((r.data as { id: string; name: string }[] | null) ?? [])).catch(() => {});
    };
    // switched workspace or project: close the menu and show the new selection
    const onScope = () => { setOpen(false); setAdding(false); setAddingWs(false); setRenaming(false); setName(""); setRenameName(""); setWsName(""); setErr(""); load(); };
    load();
    window.addEventListener("ou:scope", onScope);
    // a detail page moved the work into its own project
    window.addEventListener("ou:project", load);
    return () => { window.removeEventListener("ou:scope", onScope); window.removeEventListener("ou:project", load); };
  }, []);
  useEffect(() => {
    const away = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, []);

  async function switchOrg(id: string) {
    await authClient.organization.setActive({ organizationId: id });
    // a workspace opens on its overview rather than on whichever project happens to be the oldest
    document.cookie = setProjectCookie(ALL);
    switchScope();
  }
  async function createOrg(e: React.SyntheticEvent) {
    e.preventDefault();
    setErr("");
    const w = await run(() => api.createWorkspace(wsName.trim()).catch((x: Error) => { setErr(x.message); return null; }));
    if (w) await switchOrg(w.id);
  }
  const active = all ? undefined : projects.find((p) => p.id === current);
  async function create(e: React.SyntheticEvent) {
    e.preventDefault();
    setErr("");
    const p = await run(() => api.createProject(name.trim()).catch((x: Error) => { setErr(x.message); return null; }));
    if (p) select(p.id);
  }
  async function rename(e: React.SyntheticEvent) {
    e.preventDefault();
    const next = renameName.trim();
    if (!next || !active) return;
    if (next === active.name) { setRenaming(false); return; }
    const ok = await run(() => api.renameProject(active.id, next).then(() => { setProjects((l) => l.map((p) => (p.id === active.id ? { ...p, name: next } : p))); return true; }).catch((x: Error) => { setErr(x.message); return false; }));
    if (ok) setRenaming(false);
  }
  async function remove() {
    if (!active) return;
    const ok = await run(() => api.deleteProject(active.id).then(() => true).catch((x: Error) => { setErr(x.message); return false; }));
    if (ok) { document.cookie = `${COOKIE}=;path=/;max-age=0`; switchScope(); }
  }
  const askRemove = () => active && askConfirm({
    title: t("Delete project"),
    message: `${t("Delete project")} “${active.name}”? ${t("Its monitors, status pages and channels are deleted too.")}`,
    confirmLabel: t("Delete"),
    busyLabel: t("Deleting…"),
    cancelLabel: t("Cancel"),
    onConfirm: remove,
  });

  const chooseAll = () => {
    if (all) setOpen(false);
    else {
      document.cookie = setProjectCookie(ALL);
      switchScope();
    }
  };
  const chooseProject = (id: string) => {
    if (!all && id === current) setOpen(false);
    else select(id);
  };
  const chooseOrg = (id: string) => {
    if (id === orgId) setOpen(false);
    else void switchOrg(id);
  };
  type ScopeChoice = { key: string; label: string; choose: () => void };
  const workspaceChoices: ScopeChoice[] = orgs.length > 1 ? orgs.map((o) => ({ key: `org:${o.id}`, label: o.name, choose: () => chooseOrg(o.id) })) : [];
  const projectChoices: ScopeChoice[] = [
    { key: "all", label: t("All projects"), choose: chooseAll },
    ...projects.map((p) => ({ key: `project:${p.id}`, label: p.name, choose: () => chooseProject(p.id) })),
  ];
  const scopeChoices = [...workspaceChoices, ...projectChoices];
  const defaultKey = all ? "all" : `project:${current}`;
  const focusChoice = (key: string) => {
    setFocusKey(key);
    requestAnimationFrame(() => menu.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus());
  };
  const moveFocus = (from: number, by: number) => {
    if (!scopeChoices.length) return;
    const next = (from + by + scopeChoices.length) % scopeChoices.length;
    focusChoice(scopeChoices[next].key);
  };
  const typeFocus = (key: string) => {
    if (!scopeChoices.length) return;
    const now = Date.now();
    const state = typeahead.current;
    const text = now - state.at < 700 ? state.text + key : key;
    state.at = now;
    state.text = text;
    const repeat = text.length > 1 && [...text].every((x) => x === text[0]);
    const needle = (repeat ? key : text).toLowerCase();
    const currentIndex = scopeChoices.findIndex((x) => x.key === focusKey);
    const start = repeat || text.length === 1 ? currentIndex : currentIndex - 1;
    for (let n = 1; n <= scopeChoices.length; n++) {
      const choice = scopeChoices[(start + n + scopeChoices.length) % scopeChoices.length];
      if (choice.label.toLowerCase().startsWith(needle)) return focusChoice(choice.key);
    }
  };
  const onMenuKey = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest("input, textarea, select")) return;
    const index = scopeChoices.findIndex((x) => x.key === focusKey);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (index < 0) {
        const edge = e.key === "ArrowDown" ? scopeChoices[0] : scopeChoices.at(-1);
        if (edge) focusChoice(edge.key);
      } else moveFocus(index, e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Home") {
      e.preventDefault();
      if (scopeChoices[0]) focusChoice(scopeChoices[0].key);
    } else if (e.key === "End") {
      e.preventDefault();
      if (scopeChoices.at(-1)) focusChoice(scopeChoices.at(-1)!.key);
    } else if (e.key === "Enter" || e.key === " ") {
      const key = target.closest<HTMLElement>("[role=option][data-key]")?.dataset.key;
      if (!key) return;
      e.preventDefault();
      scopeChoices.find((x) => x.key === key)?.choose();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    } else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      typeFocus(e.key);
    }
  };
  const openMenu = (last = false) => {
    setOpen(true);
    const at = last ? scopeChoices.length - 1 : Math.max(0, scopeChoices.findIndex((x) => x.key === defaultKey));
    const key = scopeChoices[at]?.key ?? defaultKey;
    setTimeout(() => focusChoice(key));
  };
  const onTriggerKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) openMenu(e.key === "ArrowUp");
    } else if ((e.key === "Enter" || e.key === " ") && !open) {
      e.preventDefault();
      openMenu();
    } else if (e.key === "Home" && open) {
      e.preventDefault();
      if (scopeChoices[0]) focusChoice(scopeChoices[0].key);
    } else if (e.key === "End" && open) {
      e.preventDefault();
      if (scopeChoices.at(-1)) focusChoice(scopeChoices.at(-1)!.key);
    }
  };

  return (
    <div className="ws-wrap" ref={ref}>
      <button ref={trigger} className="ws" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? "ws-switcher" : undefined} onClick={() => (open ? setOpen(false) : openMenu())} onKeyDown={onTriggerKey}>
        <div><span>{org}</span><small>{all ? t("All projects") : (active?.name ?? "…")}</small></div>
        <svg className="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m7 10 5 5 5-5" /></svg>
      </button>
      {open && (
        <div className="menu card" role="dialog" id="ws-switcher" aria-label={t("Workspace and project")} ref={menu} onKeyDown={onMenuKey}>
          <div className="menu-h nav-l">
            <span>{t("Workspaces")}{orgs.length > 1 && <em className="menu-n">{orgs.length}</em>}</span>
            <button type="button" className="menu-add" title={t("New workspace")} aria-label={t("New workspace")} onClick={() => setAddingWs(!addingWs)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg></button>
          </div>
          {orgs.length > 1 && (
            <div role="listbox" aria-label={t("Workspaces")}>
              <ScrollList deps={[orgs.length]}>
                {orgs.map((o) => {
                  const key = `org:${o.id}`;
                  return (
                    <div key={o.id} data-key={key} role="option" tabIndex={focusKey === key ? 0 : -1} aria-selected={o.id === orgId} className={`mi ${o.id === orgId ? "on" : ""}`} onFocus={() => setFocusKey(key)} onClick={() => chooseOrg(o.id)}>
                      <span>{o.name}</span>{o.id === orgId && <span>✓</span>}
                    </div>
                  );
                })}
              </ScrollList>
            </div>
          )}
          {addingWs && (
            <form onSubmit={createOrg} style={{ padding: 6, display: "grid", gap: 6 }}>
              <input className="in" style={{ height: 40, fontSize: 14 }} autoFocus required maxLength={60} placeholder={t("Workspace name")} value={wsName} onChange={(e) => setWsName(e.target.value)} />
              <button className="btn sm primary" disabled={busy}>{busy ? t("Creating…") : t("Create workspace")}</button>
            </form>
          )}
          <div className="sep" />
          <div className="menu-h nav-l">
            <span>{t("Projects")}{projects.length > 0 && <em className="menu-n">{projects.length}</em>}</span>
            <button type="button" className="menu-add" title={t("New project")} aria-label={t("New project")} onClick={() => setAdding(!adding)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg></button>
          </div>
          <div role="listbox" aria-label={t("Projects")}>
            <div className="menu-pin">
              <div data-key="all" role="option" tabIndex={focusKey === "all" ? 0 : -1} aria-selected={all} className={`mi ${all ? "on" : ""}`} onFocus={() => setFocusKey("all")} onClick={chooseAll}>
                <span>{t("All projects")}</span>{all && <span>✓</span>}
              </div>
            </div>
            <ScrollList deps={[projects.length]}>
              {projects.map((p) => {
                const key = `project:${p.id}`;
                return (
                  <div key={p.id} data-key={key} role="option" tabIndex={focusKey === key ? 0 : -1} aria-selected={!all && p.id === current} className={`mi ${!all && p.id === current ? "on" : ""}`} onFocus={() => setFocusKey(key)} onClick={() => chooseProject(p.id)}>
                    <span>{p.name}</span>{!all && p.id === current && <span>✓</span>}
                  </div>
                );
              })}
            </ScrollList>
          </div>
          {adding && (
            <form onSubmit={create} style={{ padding: 6, display: "grid", gap: 6 }}>
              <input className="in" style={{ height: 40, fontSize: 14 }} autoFocus required maxLength={60} placeholder={t("Project name")} value={name} onChange={(e) => setName(e.target.value)} />
              <button className="btn sm primary" disabled={busy}>{busy ? t("Creating…") : t("Create project")}</button>
            </form>
          )}
          {!all && <div className="sep" />}
          {renaming && active && (
            <form onSubmit={rename} style={{ padding: 6, display: "grid", gap: 6 }}>
              <input className="in" style={{ height: 40, fontSize: 14 }} autoFocus required maxLength={60} aria-label={t("Project name")} value={renameName} onChange={(e) => setRenameName(e.target.value)} />
              <span style={{ display: "flex", gap: 6 }}><button className="btn sm primary" disabled={busy}>{busy ? t("Saving…") : t("Rename")}</button><button type="button" className="btn sm" disabled={busy} onClick={() => setRenaming(false)}>{t("Cancel")}</button></span>
            </form>
          )}
          {!all && !renaming && <button className="mi" disabled={busy || !active} onClick={() => { setRenameName(active?.name ?? ""); setRenaming(true); }}>{t("Rename project")}</button>}
          {!all && projects.length > 1 && <button className="mi danger" disabled={busy || !active} onClick={askRemove}>{t("Delete project")}</button>}
          {err && <p className="err" role="alert" style={{ padding: "4px 10px" }}>{err}</p>}
        </div>
      )}
      {confirmUi}
    </div>
  );
}
