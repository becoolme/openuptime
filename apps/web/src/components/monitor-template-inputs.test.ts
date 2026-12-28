import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MonitorTemplate, MonitorTemplateInput } from "../lib/api";
import { InputField, templateMatches } from "./MonitorTemplates";

const booleanInput: MonitorTemplateInput = { key: "enabled", type: "boolean", label: { en: "Enabled", zh: "启用" }, required: true };
const stringInput: MonitorTemplateInput = { key: "serviceName", type: "string", label: { en: "Service", zh: "服务" }, required: false, default: "Spring Boot service", placeholder: { en: "billing-api", zh: "计费 API" } };
const listInput: MonitorTemplateInput = { key: "requiredTools", type: "string-list", label: { en: "Required tools", zh: "必需工具" }, required: false, placeholder: { en: "lookup\nstatus", zh: "lookup\nstatus" } };
const template: MonitorTemplate = {
  version: 1, id: "mcp-server-discovery", name: { en: "MCP server discovery", zh: "MCP 服务发现" },
  description: { en: "Discover tools without calling them.", zh: "只发现工具，不调用工具。" }, inputs: [], supportedSettings: [],
};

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

  it("renders a list input as a multi-line text field", () => {
    const html = renderToStaticMarkup(createElement(InputField, { input: listInput, value: "lookup\nstatus", disabled: false, onChange() {} }));
    expect(html).toContain("<textarea");
    expect(html).toContain('rows="3"');
    expect(html).toContain("lookup\nstatus");
    expect(html).not.toContain('type="text"');
  });

  it("searches ids, English text and Chinese text", () => {
    expect(templateMatches(template, "")).toBe(true);
    expect(templateMatches(template, "discovery")).toBe(true);
    expect(templateMatches(template, "服务发现")).toBe(true);
    expect(templateMatches(template, "mcp-server")).toBe(true);
    expect(templateMatches(template, "elasticsearch")).toBe(false);
  });
});
