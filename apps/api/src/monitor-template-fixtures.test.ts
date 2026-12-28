import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MONITOR_TEMPLATE_FIXTURES, type HttpTemplateFixture, type McpTemplateFixture } from "@openuptime/monitor-templates";
import { runCheck, type CheckInput } from "./checker";
import { changedFields } from "./field-changes";
import { fieldChangeNotice } from "./field-change-alerts";
import { configureNetGuard } from "./netguard";
import { monitorTemplates, prepareTemplateDraft } from "./monitor-templates";

let server: Server;
let baseUrl: string;
let httpFixture: HttpTemplateFixture = { kind: "http", status: 200, body: "{}" };
let mcpFixture: McpTemplateFixture = { kind: "mcp", tools: [] };
const requests: { method: string; path: string; authorization: string }[] = [];
const mcpMethods: string[] = [];

const sendJson = (res: import("node:http").ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

async function readBody(req: import("node:http").IncomingMessage) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

async function handleMcp(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  if (req.method === "DELETE") {
    res.writeHead(204);
    res.end();
    return;
  }
  const raw = await readBody(req);
  let message: { id?: number; method?: string } = {};
  try { message = JSON.parse(raw); } catch { /* handled below */ }
  if (!message.method) return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  if (message.method === "server/discover") {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("unsupported");
    return;
  }
  mcpMethods.push(message.method);
  if (message.method === "notifications/initialized") {
    res.writeHead(202);
    res.end();
    return;
  }
  if (message.method === "initialize") {
    return sendJson(res, 200, { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } } });
  }
  if (message.method === "tools/list") {
    if (mcpFixture.invalidEnvelope) return sendJson(res, 200, { jsonrpc: "2.0", id: message.id, result: { unexpected: true } });
    return sendJson(res, 200, { jsonrpc: "2.0", id: message.id, result: { tools: mcpFixture.tools ?? [] } });
  }
  return sendJson(res, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
}

beforeAll(async () => {
  configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    requests.push({ method: req.method ?? "", path: url.pathname + url.search, authorization: String(req.headers.authorization ?? "") });
    if (url.pathname === "/mcp") {
      void handleMcp(req, res);
      return;
    }
    res.writeHead(httpFixture.status, { "content-type": httpFixture.contentType ?? "application/json" });
    res.end(httpFixture.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  configureNetGuard({ ALLOW_PRIVATE_TARGETS: "false" });
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

const parsedInput = (id: string): CheckInput => {
  const template = monitorTemplates.find((entry) => entry.id === id);
  const fixtures = MONITOR_TEMPLATE_FIXTURES[id];
  if (!template || !fixtures) throw new Error(`missing fixture data for ${id}`);
  const draft = prepareTemplateDraft(template, fixtures.inputs);
  const target = new URL(draft.target);
  const local = new URL(baseUrl);
  target.protocol = local.protocol;
  target.host = local.host;
  return { ...draft, target: target.toString() } as CheckInput;
};

describe("monitor template fixtures", () => {
  it("has sanitized fixtures for every catalog template", () => {
    expect(Object.keys(MONITOR_TEMPLATE_FIXTURES).sort()).toEqual(monitorTemplates.map((template) => template.id).sort());
    for (const template of monitorTemplates) {
      const fixtures = MONITOR_TEMPLATE_FIXTURES[template.id];
      expect(fixtures.inputs, template.id).toBeTypeOf("object");
      expect(fixtures.passing.length, template.id).toBeGreaterThan(0);
      expect((fixtures.failing?.length ?? 0) + (fixtures.change ? 1 : 0), template.id).toBeGreaterThan(0);
      expect(JSON.stringify(fixtures), template.id).not.toMatch(/Bearer [A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}/);
    }
  });

  for (const template of monitorTemplates) {
    it(`${template.id} passes and fails against its offline fixtures`, async () => {
      const input = parsedInput(template.id);
      const fixtures = MONITOR_TEMPLATE_FIXTURES[template.id];
      const requestStart = requests.length;
      for (const fixture of fixtures.passing) {
        if (fixture.kind === "http") httpFixture = fixture;
        else mcpFixture = fixture;
        const outcome = await runCheck(input);
        expect(outcome.ok, `${template.id} passing fixture: ${outcome.error ?? "no error"}`).toBe(true);
      }
      for (const fixture of fixtures.failing ?? []) {
        if (fixture.kind === "http") httpFixture = fixture;
        else mcpFixture = fixture;
        const outcome = await runCheck(input);
        expect(outcome.ok, `${template.id} failing fixture`).toBe(false);
      }
      expect(requests.slice(requestStart).map((request) => request.path), template.id).toEqual(expect.arrayContaining([fixtures.requestPath]));
      expect(requests.slice(requestStart).every((request) => request.path === fixtures.requestPath), template.id).toBe(true);
    });
  }

  it("reports only the watched field when a change fixture changes", async () => {
    for (const template of monitorTemplates) {
      const change = MONITOR_TEMPLATE_FIXTURES[template.id].change;
      if (!change) continue;
      const input = parsedInput(template.id);
      expect(input.changePaths, template.id).toEqual([change.path]);
      httpFixture = change.before;
      const before = await runCheck(input);
      httpFixture = change.after;
      const after = await runCheck(input);
      expect(before.ok, `${template.id} before fixture`).toBe(true);
      expect(after.ok, `${template.id} after fixture`).toBe(true);
      expect(before.fieldValues, `${template.id} before field values`).toBeDefined();
      expect(after.fieldValues, `${template.id} after field values`).toBeDefined();
      const changes = changedFields(before.fieldValues, after.fieldValues!);
      expect(changes.map((entry) => entry.path), template.id).toEqual([change.path]);
      const notice = fieldChangeNotice({ kind: "monitor.changed", changes, monitor: { id: "fixture-monitor", projectId: "fixture-project", name: template.name.en, target: input.target, type: "http" } }, "fixture-delivery");
      expect(notice.vars?.changes).toContain(change.path);
      expect(notice.vars?.changes).not.toContain("example-build");
      expect(notice.vars?.changes).not.toContain("published_at");
    }
  });

  it("keeps HTTP fixture checks read-only and keeps MCP fixture checks from calling tools", () => {
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((request) => request.method === "GET" || request.path === "/mcp"), JSON.stringify(requests)).toBe(true);
    expect(requests.some((request) => /chat|completion|embed|tools\/call/i.test(request.path))).toBe(false);
    expect(requests.some((request) => request.path.includes("fixture-token"))).toBe(false);
    expect(requests.some((request) => request.authorization === "Bearer fixture-token")).toBe(true);
    expect(mcpMethods).toContain("initialize");
    expect(mcpMethods).toContain("tools/list");
    expect(mcpMethods).not.toContain("tools/call");
  });
});
