import { describe, expect, it } from "vitest";
import { channelTypeLabel } from "./channel-types";
import { zh } from "./zh";
import { CAPABILITY_LABEL, probeCommand } from "./probe-labels";

describe("names shown instead of internal ids", () => {
  it("names channel types and keeps an unknown one readable", () => {
    expect(channelTypeLabel("pagerduty")).toBe("PagerDuty");
    expect(channelTypeLabel("lark")).toBe("Lark / Feishu");
    expect(channelTypeLabel("carrier-pigeon")).toBe("carrier-pigeon");
  });

  it("has a Chinese name for every probe capability", () => {
    for (const label of Object.values(CAPABILITY_LABEL)) expect(zh[label as keyof typeof zh], label).toBeTruthy();
  });

  it("builds a start command with the address and token of the enrolled probe", () => {
    const command = probeCommand("https://status.example.com", "oup_test");
    expect(command).toContain("OPENUPTIME_URL=https://status.example.com");
    expect(command).toContain("PROBE_TOKEN=oup_test");
  });
});
