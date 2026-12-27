import { useState } from "react";
import { useConfirm } from "@openuptime/ui/confirm";

export default function UseConfirmDemo() {
  const [confirmUi, askConfirm] = useConfirm();
  const [log, setLog] = useState<string[]>([]);
  const note = (line: string) => setLog((l) => [line, ...l].slice(0, 4));
  return (
    <div style={{ display: "grid", gap: 10, maxWidth: 460 }}>
      <div className="demo-row">
        <button className="btn" onClick={() => askConfirm({
          title: "Revoke API key",
          message: "Integrations using this key stop working immediately.",
          confirmLabel: "Revoke",
          busyLabel: "Revoking…",
          cancelLabel: "Cancel",
          onConfirm: async () => { await new Promise((r) => setTimeout(r, 500)); note("key revoked"); },
        })}>Revoke key…</button>
        <button className="btn" onClick={() => askConfirm({
          title: "Change plan",
          message: "The workspace switches to the Team plan at the next renewal.",
          confirmLabel: "Change plan",
          busyLabel: "Saving…",
          cancelLabel: "Cancel",
          danger: false,
          onConfirm: async () => { await new Promise((r) => setTimeout(r, 500)); note("plan changed"); },
        })}>Change plan…</button>
      </div>
      {log.length > 0 && <span className="muted mono">{log.join(" · ")}</span>}
      {confirmUi}
    </div>
  );
}
