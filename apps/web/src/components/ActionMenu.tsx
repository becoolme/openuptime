import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";

export type ActionMenuItem = { label: string; danger?: boolean; href?: string; download?: string; run?: () => void | Promise<void> };

/** A button with a small dropdown of actions: "⋯" on a row, or a labelled button in a page header. */
export default function ActionMenu({ items, busy, label }: { items: ActionMenuItem[]; busy?: boolean; label?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const entries = () => Array.from(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []);
  // Fixed to the viewport, because a table card clips whatever leaves it. Opens upwards when there is no room below.
  useLayoutEffect(() => {
    const at = trigger.current?.getBoundingClientRect();
    const el = menu.current;
    if (!open || !at || !el) return;
    // On a phone the tab bar covers the bottom of the screen; hidden, it has no height.
    const bar = document.querySelector<HTMLElement>(".tabs")?.offsetHeight ?? 0;
    const up = at.bottom + 6 + el.offsetHeight > window.innerHeight - bar && at.top > el.offsetHeight + 6;
    el.style.top = `${up ? at.top - 6 - el.offsetHeight : at.bottom + 6}px`;
    el.style.left = `${Math.max(8, at.right - el.offsetWidth)}px`;
    const leave = () => setOpen(false);
    window.addEventListener("scroll", leave, true);
    window.addEventListener("resize", leave);
    return () => { window.removeEventListener("scroll", leave, true); window.removeEventListener("resize", leave); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    entries()[0]?.focus({ preventScroll: true });
    const away = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const onKey = (e: React.KeyboardEvent) => {
    if (!open) return;
    if (e.key === "Escape") { e.stopPropagation(); close(); return; }
    if (e.key === "Tab") { setOpen(false); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = entries();
    const at = all.indexOf(document.activeElement as HTMLElement);
    all[(at + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
  };
  return (
    <span className={`tm-act ${label ? "labelled" : ""}`} ref={ref} onKeyDown={onKey}>
      <button ref={trigger} type="button" className={label ? "btn" : "btn sm tm-dots"} aria-label={label ? undefined : t("Actions")} aria-haspopup="menu" aria-expanded={open} disabled={busy} onClick={() => setOpen(!open)}>
        {label ? <>{label}<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m4 6 4 4 4-4" /></svg></> : busy ? "…" : "⋯"}
      </button>
      {open && (
        <div ref={menu} className="menu card" role="menu">
          {items.map((it) => it.href
            ? <a key={it.label} role="menuitem" className="mi" href={it.href} download={it.download} onClick={() => setOpen(false)}>{it.label}</a>
            : <button key={it.label} type="button" role="menuitem" className={`mi ${it.danger ? "danger" : ""}`} onClick={() => { close(); void it.run?.(); }}>{it.label}</button>)}
        </div>
      )}
    </span>
  );
}
