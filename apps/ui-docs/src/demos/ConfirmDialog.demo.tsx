import { useState } from "react";
import { ConfirmDialog } from "@openuptime/ui/confirm";

export default function ConfirmDialogDemo() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deleted, setDeleted] = useState(0);
  return (
    <div className="demo-row">
      <button className="btn" onClick={() => setOpen(true)}>Delete monitor…</button>
      <span className="muted mono">deleted: {deleted}</span>
      {open && (
        <ConfirmDialog
          busy={busy}
          onCancel={() => { if (!busy) setOpen(false); }}
          request={{
            title: "Delete monitor",
            message: "Checkout API and its check history are removed. This cannot be undone.",
            confirmLabel: "Delete",
            busyLabel: "Deleting…",
            cancelLabel: "Cancel",
            onConfirm: async () => {
              setBusy(true);
              await new Promise((r) => setTimeout(r, 600));
              setBusy(false);
              setDeleted((n) => n + 1);
              setOpen(false);
            },
          }}
        />
      )}
    </div>
  );
}
