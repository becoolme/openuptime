import { useEffect, useId, useRef, useState } from "react";

export type Option<V extends string | number> = { value: V; label: string };

const wrap = (i: number, length: number) => (i + length) % length;

/** Custom dropdown used instead of the system <select> so every picker looks the same in the app and on the landing page. */
export default function Select<V extends string | number>({
  value, options, onChange, className = "", label, icon, compact,
}: {
  value: V;
  options: Option<V>[];
  onChange: (v: V) => void;
  className?: string;
  label?: string;
  icon?: React.ReactNode;
  /** small pill for the top bar instead of a full-width form field */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const root = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ text: "", at: 0 });
  const id = useId();
  const buttonId = `${id}-button`;
  const cur = options.find((o) => o.value === value) ?? options[0];
  const selected = Math.max(0, options.findIndex((o) => o.value === value));

  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", off);
    return () => document.removeEventListener("mousedown", off);
  }, [open]);

  useEffect(() => {
    if (!open || active < 0) return;
    root.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, active]);

  const openAt = (i: number) => {
    setOpen(true);
    setActive(options.length ? wrap(i, options.length) : -1);
  };
  const pick = (v: V) => { setOpen(false); setActive(-1); if (v !== value) onChange(v); };
  const move = (i: number) => {
    if (!options.length) return;
    setActive(wrap(i, options.length));
  };
  const type = (key: string) => {
    if (!options.length) return;
    const now = Date.now();
    const state = typeahead.current;
    const text = now - state.at < 700 ? state.text + key : key;
    state.at = now;
    state.text = text;
    // repeating one letter cycles through the matches; a longer word matches its whole prefix
    const repeat = text.length > 1 && [...text].every((x) => x === text[0]);
    const needle = (repeat ? key : text).toLowerCase();
    const start = repeat || text.length === 1 ? (active < 0 ? selected - 1 : active) : active - 1;
    for (let n = 1; n <= options.length; n++) {
      const i = wrap(start + n, options.length);
      if (options[i].label.toLowerCase().startsWith(needle)) {
        if (!open) setOpen(true);
        setActive(i);
        return;
      }
    }
  };
  const onKey = (e: React.KeyboardEvent) => {
    const i = active < 0 ? selected : active;
    // an open menu takes Escape for itself, so a dialog around it stays open
    if (e.key === "Escape") {
      if (open) e.preventDefault();
      setOpen(false);
      setActive(-1);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) openAt(i);
      else move(i + (e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Home") {
      e.preventDefault();
      if (!open) setOpen(true);
      move(0);
    } else if (e.key === "End") {
      e.preventDefault();
      if (!open) setOpen(true);
      move(options.length - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!open) openAt(i);
      else if (active >= 0) pick(options[active].value);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      type(e.key);
    }
  };

  const activeId = open && active >= 0 ? `${id}-option-${active}` : undefined;
  return (
    <div className={`dd${compact ? " dd-c" : ""}`} ref={root} onKeyDown={onKey}>
      <button
        type="button"
        id={buttonId}
        className={`dd-btn ${compact ? "" : className}`}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-autocomplete="none"
        aria-controls={open ? id : undefined}
        aria-activedescendant={activeId}
        aria-label={label}
        onClick={() => (open ? (setOpen(false), setActive(-1)) : openAt(selected))}
      >
        {icon}
        <span className="dd-cur">{cur?.label}</span>
        <svg className="dd-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
      </button>
      {open && (
        <ul className="dd-menu" id={id} role="listbox" aria-labelledby={buttonId}>
          {options.map((o, i) => (
            <li
              key={String(o.value)}
              id={`${id}-option-${i}`}
              data-index={i}
              role="option"
              aria-selected={o.value === value}
              className={i === active ? "act" : ""}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(o.value)}
            >
              {o.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
