import { describe, expect, it } from "vitest";
import {
  monitorTemplates,
  prepareTemplateDraft,
  TemplateValidationError,
  validateTemplateCatalog,
  type MonitorTemplate,
} from "./monitor-templates";

const byId = (id: string) => {
  const template = monitorTemplates.find((entry) => entry.id === id);
  if (!template) throw new Error(`missing fixture template ${id}`);
  return template;
};
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const problems = (run: () => unknown): { path: string; message: string }[] => {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(TemplateValidationError);
    return (error as TemplateValidationError).problems;
  }
  throw new Error("expected validation to fail");
};
const messages = (run: () => unknown) => problems(run).map((entry) => `${entry.path}: ${entry.message}`).join("\n");

describe("monitor template catalog", () => {
  it("loads the local examples as valid versioned JSON templates", () => {
    expect(monitorTemplates.map((template) => template.id).sort()).toEqual([
      "docker-registry-v2", "elasticsearch-cluster-health", "github-release-tag", "kubernetes-api-readiness",
      "mcp-server-discovery", "ollama-version", "openai-compatible-models", "openuptime-readiness",
      "spring-boot-actuator-health", "wordpress-rest-index",
    ]);
    for (const template of monitorTemplates) {
      expect(template.version).toBe(1);
      expect(template.name.en).toBeTruthy();
      expect(template.name.zh).toBeTruthy();
      expect(typeof template.privateReachability).toBe("boolean");
      expect(typeof template.listOnly).toBe("boolean");
      expect(template.inputs.filter((input) => input.type === "secret").every((input) => input.default === undefined)).toBe(true);
      for (const input of template.inputs.filter((input) => input.type === "url" && input.default !== undefined)) {
        const url = new URL(String(input.default));
        expect(url.username).toBe("");
        expect(url.password).toBe("");
      }
    }
  });


  it("expands the MCP discovery template as a list-only draft with a typed tool list", () => {
    const template = byId("mcp-server-discovery");
    const draft = prepareTemplateDraft(template, {
      serverUrl: "https://mcp.example.com/mcp",
      requiredTools: "lookup\nstatus, lookup",
      accessToken: "fixture-token",
    });
    expect(draft.type).toBe("mcp");
    expect(draft.mcpConfig).toMatchObject({
      requiredTools: ["lookup", "status"], schemaCheck: false, transport: "auto", listPrompts: false, listResources: false,
      driftPolicy: "down", oauth: null, toolCall: null,
    });
    expect(draft.headers).toEqual({ Authorization: "Bearer fixture-token" });
    expect(template.listOnly).toBe(true);
    const discoveryOnly = prepareTemplateDraft(template, { serverUrl: "https://mcp.example.com/mcp" });
    expect(discoveryOnly.mcpConfig?.requiredTools).toEqual([]);
    expect(discoveryOnly.headers).toEqual({});
  });

  it("rejects a list-only MCP template that enables tool calls", () => {
    const unsafe = copy(byId("mcp-server-discovery"));
    unsafe.monitor.mcpConfig = { ...(unsafe.monitor.mcpConfig as Record<string, unknown>), toolCall: { enabled: true, name: "write", arguments: {}, assertions: [] } };
    expect(messages(() => validateTemplateCatalog([unsafe]))).toMatch(/List-only MCP templates cannot enable tool calls/);
  });

  it("includes conditional array entries only when their boolean input is true", () => {
    const template = byId("ollama-version");
    expect(prepareTemplateDraft(template, { baseUrl: "http://ollama.example.com:11434", watchVersion: true }).changePaths).toEqual(["$.version"]);
    expect(prepareTemplateDraft(template, { baseUrl: "http://ollama.example.com:11434", watchVersion: false }).changePaths).toEqual([]);
  });

  it("shape-checks conditional entries even when their boolean input defaults to false", () => {
    const invalid = copy(byId("ollama-version"));
    invalid.inputs.find((input) => input.key === "watchVersion")!.default = false;
    invalid.monitor.expectedStatus = [{ $when: "watchVersion", $value: "{{baseUrl}}" }];
    expect(messages(() => validateTemplateCatalog([invalid]))).toMatch(/expectedStatus/);
  });

  it("requires a string-list input to fill a whole field and keeps its values bounded", () => {
    const template = byId("mcp-server-discovery");
    const embedded = copy(template);
    embedded.monitor.tags = ["mcp", "{{requiredTools}}"];
    expect(messages(() => validateTemplateCatalog([embedded]))).toMatch(/must fill a whole non-array field/);
    expect(messages(() => prepareTemplateDraft(template, { serverUrl: "https://mcp.example.com/mcp", requiredTools: Array.from({ length: 101 }, (_, i) => `tool${i}`).join("\n") }))).toMatch(/at most 100 items/);
  });

  it("expands OpenUptime readiness with defaults into an ordinary independent create draft", () => {
    const draft = prepareTemplateDraft(byId("openuptime-readiness"), {});
    expect(draft).toMatchObject({
      type: "http", name: "OpenUptime readiness", target: "https://openuptime.app/api/ready", method: "GET", expectedStatus: 200,
      intervalSec: 300, failureThreshold: 2, jsonAssertions: [{ path: "$.ok", op: "equals", value: "true", type: "boolean" }],
    });
    expect(draft).not.toHaveProperty("templateId");
    expect(draft).not.toHaveProperty("template");
  });

  it("expands Spring Boot Actuator health and omits an optional credential header when no secret is given", () => {
    const template = byId("spring-boot-actuator-health");
    const withoutSecret = prepareTemplateDraft(template, { healthUrl: "https://api.example.com/actuator/health" });
    expect(withoutSecret.headers).toEqual({});
    expect(withoutSecret.jsonAssertions).toEqual([{ path: "$.status", op: "equals", value: "UP", type: "string" }]);
    const withSecret = prepareTemplateDraft(template, { healthUrl: "https://api.example.com/actuator/health", accessToken: "fixture-token" });
    expect(withSecret.headers).toEqual({ Authorization: "Bearer fixture-token" });
  });

  it("rejects unusable expanded headers without echoing credentials", () => {
    const template = byId("spring-boot-actuator-health");
    const error = messages(() => prepareTemplateDraft(template, { healthUrl: "https://example.com", accessToken: "fixture\r\nvalue" }));
    expect(error).toMatch(/header/i);
    expect(error).not.toContain("fixture");
    const invalid = copy(template);
    invalid.monitor.headers = { "Bad name": "{{accessToken}}" };
    expect(messages(() => validateTemplateCatalog([invalid]))).toMatch(/header/i);
  });

  it("accepts a base URL with or without a trailing slash", () => {
    for (const baseUrl of ["https://blog.example.com", "https://blog.example.com/", "https://blog.example.com//"]) {
      expect(prepareTemplateDraft(byId("wordpress-rest-index"), { baseUrl }).target).toBe("https://blog.example.com/wp-json/");
    }
    // an address that fills the whole field is left as typed
    expect(prepareTemplateDraft(byId("mcp-server-discovery"), { serverUrl: "https://mcp.example.com/" }).target).toBe("https://mcp.example.com/");
  });

  it("requires missing inputs, including a required secret", () => {
    expect(problems(() => prepareTemplateDraft(byId("spring-boot-actuator-health"), {}))[0]).toMatchObject({ path: "inputs.healthUrl" });
    const template = copy(byId("spring-boot-actuator-health"));
    template.inputs.find((input) => input.key === "accessToken")!.required = true;
    const missing = problems(() => prepareTemplateDraft(template, { healthUrl: "https://api.example.com/actuator/health" }));
    expect(missing).toEqual([expect.objectContaining({ path: "inputs.accessToken", message: "Required input is missing" })]);
  });

  it("rejects unsupported, wrongly typed and credential-carrying inputs", () => {
    const template = byId("spring-boot-actuator-health");
    expect(problems(() => prepareTemplateDraft(template, { healthUrl: "https://api.example.com/actuator/health", extra: true }))).toEqual([expect.objectContaining({ path: "inputs.extra" })]);
    expect(messages(() => prepareTemplateDraft(template, { healthUrl: "https://user:pass@example.com/actuator/health" }))).toMatch(/must not contain credentials/);
    expect(problems(() => prepareTemplateDraft(template, { healthUrl: "https://api.example.com/actuator/health", serviceName: 42 }))).toEqual([expect.objectContaining({ path: "inputs.serviceName" })]);
  });

  it("validates the final URL syntactically without resolving or contacting private targets", () => {
    const draft = prepareTemplateDraft(byId("spring-boot-actuator-health"), { healthUrl: "http://127.0.0.1:1/actuator/health" });
    expect(draft.target).toBe("http://127.0.0.1:1/actuator/health");
    expect(messages(() => prepareTemplateDraft(byId("spring-boot-actuator-health"), { healthUrl: "file:///tmp/health" }))).toMatch(/http\(s\)/);
  });

  it("rejects duplicate ids, unsupported fields, scripts and invalid substitutions in fixture catalogs", () => {
    const valid = copy(byId("spring-boot-actuator-health")) as MonitorTemplate;
    expect(messages(() => validateTemplateCatalog([valid, copy(valid)]))).toMatch(/Duplicate template id/);

    const unsupported = copy(valid);
    (unsupported.monitor as Record<string, unknown>).paused = true;
    expect(messages(() => validateTemplateCatalog([unsupported]))).toMatch(/Unsupported monitor setting/);

    const script = copy(valid) as unknown as Record<string, unknown>;
    script.script = "alert(1)";
    expect(messages(() => validateTemplateCatalog([script]))).toMatch(/script/);

    const unknown = copy(valid);
    unknown.monitor.target = "{{missing}}";
    expect(messages(() => validateTemplateCatalog([unknown]))).toMatch(/Unknown input "missing"/);

    const malformed = copy(valid);
    malformed.monitor.name = "{{serviceName";
    expect(messages(() => validateTemplateCatalog([malformed]))).toMatch(/Malformed substitution/);

    const secretInTarget = copy(valid);
    secretInTarget.monitor.target = "https://example.com/{{accessToken}}";
    expect(messages(() => validateTemplateCatalog([secretInTarget]))).toMatch(/may only be used in headers or requestBody/);

    const secretDefault = copy(valid);
    secretDefault.inputs.find((input) => input.key === "accessToken")!.default = "not-allowed";
    expect(messages(() => validateTemplateCatalog([secretDefault]))).toMatch(/Secret inputs cannot have defaults/);
  });

  it("requires an optional input without a default to be safely omittable", () => {
    const invalid = copy(byId("spring-boot-actuator-health"));
    invalid.monitor.keyword = "status {{serviceName}}";
    invalid.inputs = invalid.inputs.filter((input) => input.key !== "serviceName");
    invalid.monitor.name = "Fixture health";
    invalid.inputs.push({ key: "optionalText", type: "string", label: { en: "Optional", zh: "可选" }, required: false });
    invalid.monitor.keyword = "status {{optionalText}}";
    invalid.supportedSettings = [...invalid.supportedSettings, "keyword"];
    // A missing optional string substitutes as empty text, which is still a valid keyword setting.
    validateTemplateCatalog([invalid]);

    const badTarget = copy(invalid);
    badTarget.inputs = badTarget.inputs.map((input) => input.key === "optionalText" ? { ...input, key: "optionalUrl", type: "url" as const } : input);
    badTarget.monitor.target = "{{optionalUrl}}";
    badTarget.monitor.keyword = "UP";
    expect(messages(() => validateTemplateCatalog([badTarget]))).toMatch(/inputs\.optionalUrl/);
  });


  it("shape-checks required number inputs against the numeric settings they fill", () => {
    const typed = copy(byId("openuptime-readiness"));
    typed.inputs.push(
      { key: "status", type: "number", label: { en: "Expected status", zh: "期望状态码" }, required: true },
      { key: "timeout", type: "number", label: { en: "Timeout", zh: "超时时间" }, required: true },
    );
    typed.monitor.expectedStatus = "{{status}}";
    typed.monitor.timeoutMs = "{{timeout}}";
    validateTemplateCatalog([typed]);

    const draft = prepareTemplateDraft(typed, { status: 201, timeout: 5000 });
    expect(draft.expectedStatus).toBe(201);
    expect(draft.timeoutMs).toBe(5000);

    const impossible = copy(typed);
    impossible.monitor.expectedStatus = "{{timeout}}";
    expect(messages(() => validateTemplateCatalog([impossible]))).toMatch(/expectedStatus/);
  });

  it("rejects substitutions that do not produce a valid monitor setting", () => {
    const invalid = copy(byId("openuptime-readiness"));
    invalid.inputs.push({ key: "interval", type: "string", label: { en: "Interval", zh: "间隔" }, required: false, default: "not a number" });
    invalid.monitor.intervalSec = "{{interval}}";
    expect(messages(() => validateTemplateCatalog([invalid]))).toMatch(/intervalSec/);
  });
});
