import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MonitorTemplateInput } from "../lib/api";
import { InputField } from "./MonitorTemplates";

const booleanInput: MonitorTemplateInput = { key: "enabled", type: "boolean", label: { en: "Enabled", zh: "启用" }, required: true };
const stringInput: MonitorTemplateInput = { key: "serviceName", type: "string", label: { en: "Service", zh: "服务" }, required: false, default: "Spring Boot service", placeholder: { en: "billing-api", zh: "计费 API" } };

describe("monitor template inputs", () => {
  it("represents boolean inputs as unset, true or false instead of an ambiguous checkbox", () => {
    const html = renderToStaticMarkup(createElement(InputField, { input: booleanInput, value: false, disabled: false, onChange() {} }));
    expect(html).toContain("<select");
    expect(html).toContain('<option value="">—</option>');
    expect(html).toContain('<option value="false" selected="">false</option>');
    expect(html).not.toContain('type="checkbox"');
  });

  it("shows input type and default metadata", () => {
    const html = renderToStaticMarkup(createElement(InputField, { input: stringInput, value: stringInput.default, disabled: false, onChange() {} }));
    expect(html).toContain("string");
    expect(html).toContain("Default");
    expect(html).toContain("Spring Boot service");
    expect(html).toContain('placeholder="billing-api"');
  });
});
