import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { zh } from "../lib/zh";
import { ResourceAlerts } from "./ServerAlerts";

describe("server usage alert rules", () => {
  it("shows each rule's current reading and active warning", () => {
    const html = renderToStaticMarkup(createElement(ResourceAlerts, {
      serverId: "s1",
      disks: [{ mount: "/data" }],
      onChange: () => {},
      rules: [
        { id: "cpu", metric: "cpu", mount: "", threshold: 90, consecutiveReports: 3, recoveryReports: 2, channelIds: [], active: true, activeSince: "2026-12-27T12:00:00Z", current: 95.4 },
        { id: "disk", metric: "disk", mount: "/data", threshold: 85, consecutiveReports: 2, recoveryReports: 1, channelIds: [], active: false, activeSince: null, current: 40 },
      ],
    }));
    expect(html).toContain("CPU");
    expect(html).toContain("95.4%");
    expect(html).toContain("Warning active");
    expect(html).toContain("Disk /data");
    expect(html).toContain("40.0%");
    expect(html).toContain("Warn after (reports)");
  });

  it("leaves the percent sign to the value in warning texts", () => {
    const warnings = Object.entries(zh).filter(([key]) => key.startsWith("Warning: "));
    expect(warnings).toHaveLength(3);
    for (const text of warnings.flat()) expect(text).not.toMatch(/\{(value|threshold)\}%/);
  });
});
