import { useEffect, useId, useRef } from "react";

// Open dialogs, innermost last: Escape and Tab affect only the top one.
const stack: symbol[] = [];
const FOCUSABLE = "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex='-1'])";

type InertElement = HTMLElement & { inert?: boolean };

/** Hide everything outside the dialog from keyboard focus and assistive technology, walking up to `<body>`. */
function isolate(modal: HTMLElement) {
  const undo: (() => void)[] = [];
  let node: HTMLElement | null = modal;
  while (node?.parentElement) {
    const parent: HTMLElement = node.parentElement;
    for (const sibling of Array.from(parent.children)) {
      if (sibling === node || !(sibling instanceof HTMLElement)) continue;
      const el = sibling as InertElement;
      const wasInert = el.inert ?? false;
      const wasHidden = el.getAttribute("aria-hidden");
      el.inert = true;
      el.setAttribute("aria-hidden", "true");
      undo.push(() => {
        el.inert = wasInert;
        if (wasHidden == null) el.removeAttribute("aria-hidden");
        else el.setAttribute("aria-hidden", wasHidden);
      });
    }
    if (parent === document.body) break;
    node = parent;
  }
  return () => undo.reverse().forEach((u) => u());
}

function focusables(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
}

/**
 * A dialog over a dimmed backdrop: centred on wide screens, a bottom sheet on phones. Escape and a click on the backdrop
 * close it, focus stays inside it and goes back where it was afterwards. Give `closeLabel` for the sectioned layout
 * (fixed header with a × button, scrolling body, fixed `footer`) that long forms use.
 */
export default function Modal({
  onClose, title, label, closeLabel, footer, as = "div", onSubmit, dismissable = true, backdropClose = true, className = "", style, role = "dialog", describedBy, children,
}: {
  onClose: () => void;
  /** Heading at the top; it also names the dialog for screen readers. */
  title?: React.ReactNode;
  /** Accessible name when there is no `title`. */
  label?: string;
  /** Accessible name of the × button. Giving it switches to the sectioned layout. */
  closeLabel?: string;
  /** Pinned below the scrolling body in the sectioned layout; ignored otherwise. */
  footer?: React.ReactNode;
  /** "form" makes the card the form, so a submit button anywhere inside it submits. */
  as?: "div" | "form";
  onSubmit?: React.FormEventHandler<HTMLFormElement>;
  /** False while work is in flight: Escape, the backdrop and × do nothing. */
  dismissable?: boolean;
  /** Close on a click outside the card. Long forms turn this off so a stray click keeps what was typed. */
  backdropClose?: boolean;
  /** Extra classes on the card. */
  className?: string;
  /** Styles on the card, e.g. a wider `width`. */
  style?: React.CSSProperties;
  /** alertdialog for a confirmation that interrupts work; otherwise a normal dialog. */
  role?: "dialog" | "alertdialog";
  /** Element that describes the dialog, especially the consequence text of an alertdialog. */
  describedBy?: string;
  children?: React.ReactNode;
}) {
  const card = useRef<HTMLElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const downOnBackdrop = useRef(false);
  const titleId = useId();
  const close = useRef(onClose);
  close.current = onClose;
  const canClose = useRef(dismissable);
  canClose.current = dismissable;

  useEffect(() => {
    const root = card.current;
    const modal = backdrop.current;
    if (!root || !modal) return;
    const me = Symbol();
    stack.push(me);
    const before = document.activeElement as HTMLElement | null;
    // a field with autoFocus already has focus by now; otherwise the dialog itself takes it
    if (!root.contains(document.activeElement)) root.focus();
    const undoIsolation = isolate(modal);
    const onKey = (e: KeyboardEvent) => {
      if (stack.at(-1) !== me) return;
      if (e.key === "Escape") {
        if (e.defaultPrevented || !canClose.current) return;
        e.preventDefault();
        close.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = focusables(root);
      const active = document.activeElement as HTMLElement | null;
      const first = items[0];
      const last = items.at(-1);
      if (!first || !last) {
        e.preventDefault();
        root.focus();
        return;
      }
      if (!active || !root.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === root)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || active === root)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const at = stack.indexOf(me);
      if (at >= 0) stack.splice(at, 1);
      undoIsolation();
      if (before?.isConnected && (document.activeElement === document.body || root.contains(document.activeElement))) before.focus();
    };
  }, []);

  const sectioned = closeLabel !== undefined;
  const cls = `card${sectioned ? " mform" : ""}${className ? ` ${className}` : ""}`;
  const a11y = { role, "aria-modal": true, "aria-labelledby": title ? titleId : undefined, "aria-label": title ? undefined : label, "aria-describedby": describedBy, tabIndex: -1 } as const;
  const body = sectioned ? (
    <>
      <div className="mhead">
        {title && <h2 className="modal-t" id={titleId}>{title}</h2>}
        <button type="button" className="mclose" aria-label={closeLabel} title={closeLabel} disabled={!dismissable} onClick={onClose}>×</button>
      </div>
      <div className="mbody">{children}</div>
      {footer && <div className="mfoot">{footer}</div>}
    </>
  ) : (
    <>
      {title && <h2 className="modal-t" id={titleId}>{title}</h2>}
      {children}
    </>
  );

  return (
    <div
      ref={backdrop}
      className="modal"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        // both ends of the click on the backdrop: a text selection dragged out of a field does not close it
        if (backdropClose && dismissable && downOnBackdrop.current && e.target === e.currentTarget) onClose();
      }}
    >
      {as === "form"
        ? <form ref={card as React.RefObject<HTMLFormElement>} className={cls} style={style} onSubmit={onSubmit} {...a11y}>{body}</form>
        : <div ref={card as React.RefObject<HTMLDivElement>} className={cls} style={style} {...a11y}>{body}</div>}
    </div>
  );
}
