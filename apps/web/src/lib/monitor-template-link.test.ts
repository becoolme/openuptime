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
    expect(monitorTemplateQuery("template", inputs, { host: "", enabled: false })).toBe("template=template&input.enabled=false");
    expect(monitorTemplateInputsFromQuery("template=template&input.interval=abc&input.enabled=yes&input.accessToken=hidden", inputs)).toEqual({});
  });

  it("never writes or accepts a credential-bearing URL input", () => {
    const query = monitorTemplateQuery("template", inputs, { host: "https://user:pass@example.com/private", serviceName: "Billing API" });
    expect(query).not.toContain("user");
    expect(query).not.toContain("pass");
    expect(query).toBe("template=template&input.serviceName=Billing+API");
    expect(monitorTemplateInputsFromQuery("template=template&input.host=https%3A%2F%2Fuser%3Apass%40example.com%2Fprivate", inputs)).toEqual({});
  });

  it.each(["?token=fixture", "#access_token=fixture"])("keeps URL credentials out of shared inputs (%s)", (suffix) => {
    const host = "https://example.com/health" + suffix;
    expect(monitorTemplateQuery("template", inputs, { host })).toBe("template=template");
    expect(monitorTemplateInputsFromQuery(new URLSearchParams({ "input.host": host }).toString(), inputs)).toEqual({});
  });

  it("namespaces input parameters so keys cannot collide with the template selector", () => {
    const keyCollision: MonitorTemplateInput[] = [{ key: "template", type: "string", label: { en: "Template", zh: "模板" }, required: false }];
    const query = monitorTemplateQuery("spring-boot-actuator-health", keyCollision, { template: "input value" });
    expect(query).toBe("template=spring-boot-actuator-health&input.template=input+value");
    expect(monitorTemplateInputsFromQuery(query, keyCollision)).toEqual({ template: "input value" });
    expect(monitorTemplateInputsFromQuery("template=spring-boot-actuator-health&template=input+value", keyCollision)).toEqual({});
  });
});
