import { describe, expect, it } from "vitest";
import type { MonitorTemplateInput } from "./api";
import { monitorTemplateInputsFromQuery, monitorTemplateQuery } from "./monitor-template-link";

const inputs: MonitorTemplateInput[] = [
  { key: "host", type: "url", label: { en: "Host", zh: "主机" }, required: true },
  { key: "serviceName", type: "string", label: { en: "Name", zh: "名称" }, required: false },
  { key: "accessToken", type: "secret", label: { en: "Token", zh: "令牌" }, required: false },
  { key: "interval", type: "number", label: { en: "Interval", zh: "间隔" }, required: false },
  { key: "enabled", type: "boolean", label: { en: "Enabled", zh: "启用" }, required: false },
];

describe("shareable monitor-template links", () => {
  it("round-trips non-secret inputs and never serializes secrets", () => {
    const query = monitorTemplateQuery("spring-boot-actuator-health", inputs, {
      host: "https://api.example.com/actuator/health", serviceName: "Billing API", accessToken: "must-not-leak", interval: 300, enabled: true,
    });
    expect(query).not.toContain("must-not-leak");
    expect(query).not.toContain("accessToken=");
    expect(monitorTemplateInputsFromQuery(query, inputs)).toEqual({ host: "https://api.example.com/actuator/health", serviceName: "Billing API", interval: 300, enabled: true });
  });

  it("ignores malformed typed values and omits empty values", () => {
    expect(monitorTemplateQuery("template", inputs, { host: "", enabled: false })).toBe("template=template&enabled=false");
    expect(monitorTemplateInputsFromQuery("template=template&interval=abc&enabled=yes&accessToken=hidden", inputs)).toEqual({});
  });
});
