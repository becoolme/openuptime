import { useState } from "react";
import Toggle from "@openuptime/ui/toggle";

export default function ToggleDemo() {
  const [email, setEmail] = useState(true);
  const [slack, setSlack] = useState(false);
  return (
    <div style={{ display: "grid", gap: 10, maxWidth: 460 }}>
      <Toggle checked={email} onChange={setEmail} label="Email alerts" description="A message every time this monitor changes state" />
      <Toggle checked={slack} onChange={setSlack} label="Slack alerts" description="Post to #status when the monitor goes down" />
      <Toggle checked={false} onChange={() => {}} disabled label="SMS alerts" description="Not available on your plan" />
      <span className="muted mono">email: {String(email)} / slack: {String(slack)}</span>
    </div>
  );
}
