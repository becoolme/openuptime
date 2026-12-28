import { describe, expect, it } from "vitest";
import { LARK_MESSAGE_LIMIT_BYTES, SLACK_MESSAGE_LIMIT, chatTemplateProblem, chatTemplateValues, chatTemplatesSchema, readChatTemplates, renderChatAlert, type ChatMessageEvent } from "./chat-messages";

const opened: ChatMessageEvent = {
  kind: "incident.opened",
  incident: { id: "incident-1", title: "API is down", startedAt: new Date("2026-01-01T10:00:00.000Z") },
  monitor: { name: "API", type: "http" },
  project: { id: "project-1", name: "Acme" },
};
const resolved: ChatMessageEvent = {
  ...opened,
  kind: "incident.resolved",
  incident: { ...opened.incident, resolvedAt: new Date("2026-01-01T10:15:00.000Z") },
};
const link = "https://app.example.test/app/incidents/incident-1";

describe("chat message templates", () => {
  it("accepts the documented placeholders and their dotted aliases, and refuses unknown or malformed ones", () => {
    expect(chatTemplateProblem("{{project}} {{monitor}} {{state}} {{time}} {{duration}} {{incident.url}}")).toBeNull();
    expect(chatTemplateProblem("{{project.name}} / {{monitor.name}}")).toBeNull();
    for (const bad of ["{{secret}}", "{{monitor_name}}", "{{ }}", "{{headers.authorization}}", "{{constructor}}", "{{toString}}", "{{__proto__}}"]) {
      expect(chatTemplateProblem(bad), bad).toMatch(/Unknown placeholder/);
    }
    expect(chatTemplatesSchema.safeParse({ opened: "{{{monitor}}}" }).success).toBe(false);
    expect(chatTemplateProblem("{{monitor is down")).toMatch(/double braces/);
    expect(chatTemplateProblem("monitor}}")).toMatch(/double braces/);
  });

  it("validates, trims and clears templates on save", () => {
    expect(chatTemplatesSchema.parse({ opened: "  {{monitor}}  ", resolved: "" })).toEqual({ opened: "{{monitor}}" });
    expect(chatTemplatesSchema.parse({ opened: "", resolved: "   " })).toBeUndefined();
    expect(chatTemplatesSchema.safeParse({ opened: "{{nope}}" }).success).toBe(false);
    expect(readChatTemplates({ templates: { opened: "  {{monitor}}", resolved: 42 } })).toEqual({ opened: "  {{monitor}}" });
    expect(readChatTemplates({ templates: "bad" })).toEqual({});
  });

  it("exposes only safe values and handles absent fields without leaving placeholders or undefined", () => {
    const values = chatTemplateValues({ kind: "incident.opened", incident: { id: "i", title: "private" }, monitor: { name: "API" } }, "en", link);
    expect(Object.keys(values).sort()).toEqual(["duration", "incident.url", "monitor", "project", "state", "time"]);
    expect(values).toMatchObject({ project: "", monitor: "API", state: "Down", time: "", duration: "", "incident.url": link });
    const text = renderChatAlert({ type: "slack", template: "{{project}}{{monitor}} {{state}} {{time}} {{duration}}", builtin: "builtin", ev: { kind: "incident.opened", incident: { id: "i", title: "t" }, monitor: { name: "API" } }, link });
    expect(text).toContain("API Down");
    expect(text).not.toMatch(/\{\{|\}\}|undefined|NaN/);
  });

  it("localizes state and duration for the workspace language", () => {
    const values = chatTemplateValues(resolved, "zh-CN", link);
    expect(values).toMatchObject({ state: "已恢复", duration: "15分钟", time: "2026-01-01 10:15 UTC" });
    expect(chatTemplateValues(resolved, "zh-TW" as never, link).duration).toBe("15分鐘");
    expect(chatTemplateValues({ ...opened, slow: true }, "en", link).state).toBe("Slow");
    expect(chatTemplateValues({ ...opened, schemaDrift: true }, "en", link).state).toBe("Schema changed");
  });

  it("prevents substituted data from triggering Slack and Lark mentions and escapes special characters", () => {
    const sneaky: ChatMessageEvent = { ...opened, monitor: { name: "<!channel> [@here] <@U123> R&D <at user_id=\"all\">all</at>" } };
    const slack = renderChatAlert({ type: "slack", template: "{{monitor}}", builtin: "b", ev: sneaky, link: "" });
    expect(slack).toContain("&lt;!channel&gt;");
    expect(slack).toContain("R&amp;D");
    expect(slack).not.toContain("<!channel>");
    expect(slack).not.toContain("<@U123>");
    expect(slack).not.toContain("@here");
    const lark = renderChatAlert({ type: "lark", template: "{{monitor}}", builtin: "b", ev: sneaky, link: "" });
    expect(lark).not.toContain("<at");
    expect(lark).toContain("\u2039at user_id=\"all\"\u203A");
    expect(lark).not.toContain("@here");
  });

  it("keeps an actionable incident link whether the template includes the placeholder or not", () => {
    expect(renderChatAlert({ type: "slack", template: "{{monitor}}", builtin: "b", ev: opened, link })).toBe(`API\n${link}`);
    const withUrl = renderChatAlert({ type: "lark", template: "{{incident.url}} — {{monitor}}", builtin: "b", ev: opened, link });
    expect(withUrl).toBe(`${link} — API`);
    expect(withUrl.split(link)).toHaveLength(2);
    expect(renderChatAlert({ type: "slack", template: "{{monitor}}", builtin: "b", ev: opened, link: "" })).toBe("API");
  });

  it("cuts long names to each channel limit without breaking the link or a character", () => {
    const long = "错".repeat(5000);
    const slack = renderChatAlert({ type: "slack", template: "{{monitor}}", builtin: "b", ev: { ...opened, monitor: { name: "A".repeat(5000) } }, link });
    expect(slack.length).toBeLessThanOrEqual(SLACK_MESSAGE_LIMIT);
    expect(slack).toContain("…");
    expect(slack.endsWith(`\n${link}`)).toBe(true);
    const lark = renderChatAlert({ type: "lark", template: "{{monitor}}", builtin: "b", ev: { ...opened, monitor: { name: long } }, link });
    expect(new TextEncoder().encode(lark).length).toBeLessThanOrEqual(LARK_MESSAGE_LIMIT_BYTES);
    expect(lark).toContain("…");
    expect(lark.endsWith(`\n${link}`)).toBe(true);
  });

  it("falls back to the built-in message when a template renders nothing", () => {
    const text = renderChatAlert({ type: "slack", template: "{{project}}", builtin: "built-in", ev: { kind: "incident.opened", incident: { id: "i", title: "t" }, monitor: { name: "API" } }, link });
    expect(text).toBe(`built-in\n${link}`);
  });

  it("renders the built-in default with provider escaping and keeps its link", () => {
    const defaultText = "🔴 API is down — title & more";
    expect(renderChatAlert({ type: "slack", template: undefined, builtin: defaultText, ev: opened, link }))
      .toBe(`🔴 API is down — title &amp; more\n${link}`);
    expect(renderChatAlert({ type: "lark", template: "", builtin: "🔴 <API> is down", ev: opened, link }))
      .toBe(`🔴 \u2039API\u203A is down\n${link}`);
  });
});
