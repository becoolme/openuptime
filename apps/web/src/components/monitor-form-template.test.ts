import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MonitorTemplateDraft } from "../lib/api";
import { MonitorForm } from "./Monitors";

describe("a monitor form opened from a template", () => {
  it("starts as an editable new monitor with every drafted value filled in", () => {
    const draft: MonitorTemplateDraft = {
      name: "Billing API health", type: "http", target: "https://api.example.com/actuator/health", method: "GET", intervalSec: 300,
      expectedStatus: 200, failureThreshold: 2, headers: { Authorization: "Bearer fixture-token" }, tags: ["spring-boot"],
      jsonAssertions: [{ path: "$.status", op: "equals", value: "UP", type: "string" }],
    };
    const html = renderToStaticMarkup(createElement(MonitorForm, { draft, fromTemplate: true, onClose() {}, onSaved() {} }));
    expect(html).toContain("New monitor from template");
    expect(html).toContain('value="Billing API health"');
    expect(html).toContain('value="https://api.example.com/actuator/health"');
    expect(html).toContain("≈ 8,640 checks / month");
    expect(html).toContain('value="Authorization"');
    expect(html).toContain('value="Bearer fixture-token"');
    expect(html).toContain('value="$.status"');
    expect(html).toContain('value="UP"');
    expect(html).toContain('value="spring-boot"');
    expect(html).toContain("Create monitor");
  });
});
