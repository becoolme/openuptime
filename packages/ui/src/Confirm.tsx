import { useCallback, useId, useState } from "react";
import Modal from "./Modal";

export type ConfirmRequest = {
  /** Short name of the action, shown as the dialog heading. */
  title: string;
  /** What happens, including what is lost when that is not obvious. */
  message: React.ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  /** Shown on the confirm button while `onConfirm` runs; falls back to `confirmLabel`. */
  busyLabel?: string;
  /** False uses the primary style; destructive and access-removing actions keep the default red. */
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
};

/** Confirmation as a labelled dialog: the buttons follow the app's language and the action can be tested. */
export function ConfirmDialog({ request, busy, onCancel }: { request: ConfirmRequest; busy: boolean; onCancel: () => void }) {
  const messageId = useId();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!busy) void request.onConfirm();
  };
  return (
    <Modal as="form" role="alertdialog" onClose={onCancel} onSubmit={submit} title={request.title} dismissable={!busy} backdropClose={false} style={{ width: "min(430px,92vw)" }} describedBy={messageId}>
      <p className="confirm-msg" id={messageId}>{request.message}</p>
      <div className="confirm-act">
        <button type="button" className="btn" autoFocus disabled={busy} onClick={onCancel}>{request.cancelLabel}</button>
        <button className={`btn ${request.danger === false ? "primary" : "danger"}`} disabled={busy}>{busy ? (request.busyLabel ?? request.confirmLabel) : request.confirmLabel}</button>
      </div>
    </Modal>
  );
}

/**
 * State and dialog for one confirmation at a time. The caller passes everything text-like in its own language and keeps
 * the action next to the button that asked for it.
 */
export function useConfirm() {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const ask = useCallback((r: ConfirmRequest) => setRequest(r), []);
  const cancel = useCallback(() => { if (!busy) setRequest(null); }, [busy]);
  const confirm = useCallback(async () => {
    if (!request) return;
    setBusy(true);
    try {
      await request.onConfirm();
      setRequest(null);
    } finally {
      setBusy(false);
    }
  }, [request]);
  const dialog = request ? <ConfirmDialog request={{ ...request, onConfirm: confirm }} busy={busy} onCancel={cancel} /> : null;
  return [dialog, ask] as const;
}
