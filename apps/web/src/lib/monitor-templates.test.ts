import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MONITOR_TEMPLATE_FIXTURES, MONITOR_TEMPLATE_GUIDES, templateDocuments } from "@openuptime/monitor-templates";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const catalogPage = source("../pages/docs/monitor-templates.astro");
const guidePage = source("../pages/docs/monitor-templates/[id].astro");
const contribution = source("../../../../docs/monitor-templates.md");

const ids = [
  "openuptime-readiness", "spring-boot-actuator-health", "ollama-version", "openai-compatible-models",
  "elasticsearch-cluster-health", "github-release-tag", "wordpress-rest-index", "docker-registry-v2",
  "kubernetes-api-readiness", "mcp-server-discovery",
];

describe("monitor template catalog data", () => {
  it("publishes the ten stable templates in catalog order", () => {
    expect(templateDocuments.map((template) => template.id)).toEqual(ids);
    for (const template of templateDocuments) {
      expect(template.version).toBe(1);
      expect(template.name.en).toBeTruthy();
      expect(template.name.zh).toBeTruthy();
      expect(template.description.en).toBeTruthy();
      expect(template.description.zh).toBeTruthy();
      expect(template.inputs.filter((input) => input.type === "secret").every((input) => input.default === undefined)).toBe(true);
    }
  });

  it("has one bilingual guide for every template and every required section", () => {
    expect(MONITOR_TEMPLATE_GUIDES.map((guide) => guide.id)).toEqual(ids);
    for (const guide of MONITOR_TEMPLATE_GUIDES) {
      expect(guide.behavior.en).toBeTruthy();
      expect(guide.behavior.zh).toBeTruthy();
      expect(guide.proves.en).toBeTruthy();
      expect(guide.proves.zh).toBeTruthy();
      expect(guide.permissions.en).toBeTruthy();
      expect(guide.permissions.zh).toBeTruthy();
      expect(guide.network.en).toBeTruthy();
      expect(guide.network.zh).toBeTruthy();
      expect(guide.setup.en.length).toBe(guide.setup.zh.length);
      expect(guide.setup.en.length).toBeGreaterThan(0);
      for (const step of [...guide.setup.en, ...guide.setup.zh]) expect(step.trim()).toBeTruthy();
    }
  });

  it("has sanitized passing and failing or change fixtures for every template", () => {
    expect(Object.keys(MONITOR_TEMPLATE_FIXTURES).sort()).toEqual([...ids].sort());
    for (const template of templateDocuments) {
      const fixtures = MONITOR_TEMPLATE_FIXTURES[template.id];
      expect(fixtures, template.id).toBeDefined();
      expect(fixtures.requestPath.startsWith("/"), template.id).toBe(true);
      expect(fixtures.passing.length, template.id).toBeGreaterThan(0);
      expect((fixtures.failing?.length ?? 0) + (fixtures.change ? 1 : 0), template.id).toBeGreaterThan(0);
      expect(Object.keys(fixtures.inputs).every((key) => template.inputs.some((input) => input.key === key)), template.id).toBe(true);
      expect(JSON.stringify(fixtures), template.id).not.toMatch(/Bearer [A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}/);
    }
  });

  it("marks private reachability and list-only behavior where the guides say so", () => {
    const privateIds = templateDocuments.filter((template) => template.privateReachability).map((template) => template.id);
    expect(privateIds).toEqual([
      "spring-boot-actuator-health", "ollama-version", "elasticsearch-cluster-health",
      "docker-registry-v2", "kubernetes-api-readiness", "mcp-server-discovery",
    ]);
    expect(templateDocuments.filter((template) => template.listOnly).map((template) => template.id)).toEqual(["openai-compatible-models", "mcp-server-discovery"]);
    const openai = templateDocuments.find((template) => template.id === "openai-compatible-models")!;
    expect(openai.monitor).toMatchObject({ type: "http", method: "GET", target: "{{baseUrl}}/models" });
    const mcp = templateDocuments.find((template) => template.id === "mcp-server-discovery")!;
    expect(mcp.monitor.type).toBe("mcp");
    expect(mcp.inputs.find((input) => input.key === "requiredTools")?.type).toBe("string-list");
    expect(mcp.monitor.mcpConfig).toMatchObject({ requiredTools: "{{requiredTools}}", toolCall: null });
  });
});

describe("public template catalog and guides", () => {
  it("renders a searchable bilingual catalog with stable card ids and explicit use links", () => {
    expect(catalogPage).toContain('type="search"');
    expect(catalogPage).toContain("tpl-card");
    expect(catalogPage).toContain("data-template-id={template.id}");
    expect(catalogPage).toContain("data-search={searchText(template)}");
    expect(catalogPage).toContain("No templates match this search.");
    expect(catalogPage).toContain("没有符合搜索条件的模板。");
    expect(catalogPage).toContain("Use template");
    expect(catalogPage).toContain("使用模板");
    expect(catalogPage).toContain("Setup guide");
    expect(catalogPage).toContain("配置指南");
    expect(catalogPage).toContain("Private network");
    expect(catalogPage).toContain("List-only");
    expect(catalogPage).not.toContain("input.accessToken");
  });

  it("generates every guide and preselects the same template in the catalog", () => {
    expect(guidePage).toContain("getStaticPaths()");
    expect(guidePage).toContain("templateDocuments.map");
    expect(guidePage).toContain("What this check proves");
    expect(guidePage).toContain("Required permissions");
    expect(guidePage).toContain("Network constraints");
    expect(guidePage).toContain("Read-only behavior");
    expect(guidePage).toContain("Save explicitly");
    expect(guidePage).toContain("检查证明什么");
    expect(guidePage).toContain("所需权限");
    expect(guidePage).toContain("网络限制");
    expect(guidePage).toContain("只读行为");
    expect(guidePage).toContain("明确保存");
    expect(guidePage).toContain("sessionStorage.setItem");
    expect(catalogPage).toContain("sessionStorage.getItem");
    expect(guidePage).toContain("const useHref = `/app?template=${encodeURIComponent(template.id)}`");
    expect(guidePage).not.toContain("input.accessToken");
  });

  it("documents how to add a template, guide and fixtures", () => {
    expect(contribution).toContain("packages/monitor-templates/src/templates/");
    expect(contribution).toContain("MONITOR_TEMPLATE_GUIDES");
    expect(contribution).toContain("MONITOR_TEMPLATE_FIXTURES");
    expect(contribution).toContain("string-list");
    expect(contribution).toContain("monitor-template-fixtures.test.ts");
  });
});
