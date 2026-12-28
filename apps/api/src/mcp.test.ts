import type { RestCall } from "@openuptime/mcp-rest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createServer, PUBLIC_TOOLS, server, TOOLS } from "./mcp";

const calls: RestCall[] = [];
const call = async (c: RestCall) => {
  calls.push(c);
  return { status: 200, text: '{"ok":true}' };
};
const ID = "0b9d1a3e-6a3b-4f6c-8f55-1d2c3e4f5a6b";
const rpc = (id: number, method: string, params?: unknown) => server.handle({ jsonrpc: "2.0", id, method, params }, call) as Promise<any>;

describe("openuptime mcp tools", () => {
  it("lists every tool, each with the workspace and project arguments", async () => {
    const r = await rpc(1, "tools/list");
    expect(r.result.tools).toHaveLength(TOOLS.length + PUBLIC_TOOLS.length);
    const create = r.result.tools.find((t: any) => t.name === "create_monitor");
    expect(create.inputSchema.properties.target).toBeDefined();
    expect(create.inputSchema.properties.workspace).toBeDefined();
    expect(create.inputSchema.properties.project).toBeDefined();
    expect(r.result.tools.find((t: any) => t.name === "delete_monitor").annotations.destructiveHint).toBe(true);
    expect(r.result.tools.find((t: any) => t.name === "list_monitors").annotations.readOnlyHint).toBe(true);
  });

  it("exposes bounded time reports with validated windows", async () => {
    calls.length = 0;
    await rpc(1, "tools/call", { name: "get_monitor_time_coverage", arguments: { id: ID, days: 30 } });
    expect(calls[0]).toEqual({ method: "GET", path: `/api/monitors/${ID}/time-coverage?days=30` });
    const bad = await rpc(2, "tools/call", { name: "get_monitor_time_coverage", arguments: { id: ID, days: 31 } });
    expect(bad.result?.isError ?? !!bad.error).toBeTruthy();
    expect(calls).toHaveLength(1);
  });

  it("maps tool calls onto REST requests", async () => {
    calls.length = 0;
    await rpc(1, "tools/call", { name: "pause_monitor", arguments: { id: ID } });
    await rpc(2, "tools/call", { name: "update_monitor", arguments: { id: ID, intervalSec: 120 } });
    await rpc(3, "tools/call", { name: "create_monitor", arguments: { name: "api", target: "https://example.com" } });
    expect(calls[0]).toEqual({ method: "PATCH", path: `/api/monitors/${ID}`, body: { paused: true } });
    expect(calls[1]).toEqual({ method: "PATCH", path: `/api/monitors/${ID}`, body: { intervalSec: 120 } });
    expect(calls[2].body).toMatchObject({ name: "api", type: "http", intervalSec: 60 });
  });

  it("maps read-only template browsing and preparation onto the same REST catalog", async () => {
    calls.length = 0;
    await rpc(1, "tools/call", { name: "list_monitor_templates", arguments: {} });
    await rpc(2, "tools/call", { name: "get_monitor_template", arguments: { id: "spring-boot-actuator-health" } });
    await rpc(3, "tools/call", { name: "prepare_monitor_template", arguments: { id: "spring-boot-actuator-health", inputs: { healthUrl: "https://api.example.com/actuator/health", accessToken: "fixture-token" } } });
    expect(calls).toEqual([
      { method: "GET", path: "/api/monitor-templates" },
      { method: "GET", path: "/api/monitor-templates/spring-boot-actuator-health" },
      { method: "POST", path: "/api/monitor-templates/spring-boot-actuator-health/draft", body: { inputs: { healthUrl: "https://api.example.com/actuator/health", accessToken: "fixture-token" } } },
    ]);
    const { result } = await rpc(4, "tools/list");
    for (const name of ["list_monitor_templates", "get_monitor_template", "prepare_monitor_template"]) {
      expect(result.tools.find((t: any) => t.name === name).annotations.readOnlyHint).toBe(true);
    }
    const prepare = result.tools.find((t: any) => t.name === "prepare_monitor_template");
    expect(prepare.inputSchema.properties.inputs.description).toBeTruthy();
    const bad = await rpc(5, "tools/call", { name: "prepare_monitor_template", arguments: { id: "bad id", inputs: {} } });
    expect(bad.result?.isError ?? !!bad.error).toBeTruthy();
    expect(calls).toHaveLength(3);
  });

  it("exposes a read-only preview and a scoped import with unchanged identities", async () => {
    calls.length = 0;
    const input = { source: "backup:prod", monitors: [{ sourceId: "12", name: "API", target: "https://1.1.1.1/" }] };
    await rpc(1, "tools/call", { name: "preview_monitor_import", arguments: input });
    await rpc(2, "tools/call", { name: "import_monitors", arguments: { ...input, destination: { organizationId: "org", projectId: ID } } });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/api/monitors/import/preview", body: input });
    expect(calls[1]).toMatchObject({ method: "POST", path: "/api/monitors/import", body: { ...input, destination: { organizationId: "org", projectId: ID } } });
    const { result } = await rpc(3, "tools/list");
    expect(result.tools.find((t: any) => t.name === "preview_monitor_import").annotations.readOnlyHint).toBe(true);
  });

  it("maps maintenance scheduling and lifecycle actions with scope and complete recurrence", async () => {
    calls.length = 0;
    const recurrence = { frequency: "weekly", timeZone: "America/Toronto", until: "2027-04-01T00:00:00Z" };
    const created = await rpc(1, "tools/call", { name: "create_maintenance", arguments: { name: "DB", startsAt: "2027-03-01T10:00:00Z", endsAt: "2027-03-01T11:00:00Z", recurrence, monitorIds: [ID], workspace: "w", project: ID } });
    expect(created.result.isError).not.toBe(true);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/api/maintenance", headers: { "x-workspace-id": "w", "x-project-id": ID }, body: { name: "DB", recurrence, monitorIds: [ID] } });
    expect(JSON.parse(JSON.stringify(calls[0].body)).startsAt).toBe("2027-03-01T10:00:00.000Z");
    await rpc(2, "tools/call", { name: "skip_maintenance", arguments: { id: ID } });
    await rpc(3, "tools/call", { name: "end_maintenance", arguments: { id: ID } });
    await rpc(4, "tools/call", { name: "cancel_maintenance_series", arguments: { seriesId: ID } });
    expect(calls.slice(1)).toEqual([
      { method: "DELETE", path: `/api/maintenance/${ID}` },
      { method: "POST", path: `/api/maintenance/${ID}/end` },
      { method: "DELETE", path: `/api/maintenance/series/${ID}` },
    ]);
    const { result } = await rpc(5, "tools/list");
    const tool = result.tools.find((t: any) => t.name === "create_maintenance");
    expect(tool.inputSchema.properties.startsAt.type).toBe("string");
    expect(tool.inputSchema.properties.recurrence).toBeDefined();
    for (const name of ["skip_maintenance", "end_maintenance", "cancel_maintenance_series"]) expect(result.tools.find((t: any) => t.name === name).annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
  });

  it("applies REST recurrence constraints before invoking maintenance tools", async () => {
    calls.length = 0;
    const base = { name: "DB", startsAt: "2027-03-01T10:00:00Z", endsAt: "2027-03-01T11:00:00Z" };
    for (const patch of [
      { endsAt: "2027-03-01T09:00:00Z" },
      { recurrence: { frequency: "daily", timeZone: "Bad/Zone", until: "2027-04-01T00:00:00Z" } },
      { recurrence: { frequency: "daily", timeZone: "UTC", until: "2029-04-01T00:00:00Z" } },
    ]) {
      const result = await rpc(1, "tools/call", { name: "create_maintenance", arguments: { ...base, ...patch } });
      expect(result.result.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
    const result: any = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_maintenance", arguments: base } }, call, { publicOnly: true });
    expect(result.error ?? result.result?.isError).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("sends the workspace and project the agent names as headers", async () => {
    calls.length = 0;
    await rpc(1, "tools/call", { name: "list_monitors", arguments: { workspace: "w1", project: ID } });
    expect(calls[0].headers).toEqual({ "x-workspace-id": "w1", "x-project-id": ID });
  });

  it("offers the status page tools without credentials, keyed by slug, and nothing else", async () => {
    const r: any = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, call, { publicOnly: true });
    expect(r.result.tools.map((t: any) => t.name)).toEqual(["get_public_status_page", "list_public_status_page_incidents", "list_public_status_page_maintenance"]);
    expect(r.result.tools.every((t: any) => t.annotations.readOnlyHint && Object.keys(t.inputSchema.properties).join() === "slug")).toBe(true);
    calls.length = 0;
    await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "status_page_incidents", arguments: { slug: "acme" } } }, call, { publicOnly: true });
    expect(calls[0]).toEqual({ method: "GET", path: "/api/public/status/acme/incidents?via=mcp" });
    const bad: any = await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "status_page_overview", arguments: { slug: "../api/me" } } }, call, { publicOnly: true });
    expect(bad.result.isError).toBe(true);
  });

  it("maps the read-only incident investigation alongside get_incident", async () => {
    calls.length = 0;
    await rpc(1, "tools/call", { name: "investigate_incident", arguments: { id: ID } });
    expect(calls[0]).toEqual({ method: "GET", path: `/api/incidents/${ID}/investigation` });
    const { result } = await rpc(2, "tools/list");
    const tool = result.tools.find((t: any) => t.name === "investigate_incident");
    expect(tool.annotations.readOnlyHint).toBe(true);
    expect(tool.inputSchema.required).toEqual(["id"]);
    expect(result.tools.find((t: any) => t.name === "get_incident").description).toContain("investigate_incident");
  });

  it("describes every discoverable parameter after Zod defaults and partial schemas", async () => {
    const { result } = await rpc(1, "tools/list");
    for (const tool of result.tools) {
      for (const [name, schema] of Object.entries(tool.inputSchema.properties) as [string, any][]) {
        expect(schema.description, `${tool.name}.${name}`).toBeTruthy();
      }
    }
    const update = result.tools.find((t: any) => t.name === "update_monitor");
    expect(update.inputSchema.required).toEqual(["id"]);
    expect(update.inputSchema.properties.type).toBeUndefined();
  });

  it("preserves omitted patch fields and sends explicit clearing values unchanged", async () => {
    calls.length = 0;
    await rpc(1, "tools/call", { name: "update_monitor", arguments: { id: ID, tags: [], channelIds: [], headers: {}, keyword: null, dependsOnMonitorId: null, expectedLocation: "" } });
    expect(calls[0].body).toEqual({ tags: [], channelIds: [], headers: {}, keyword: null, dependsOnMonitorId: null, expectedLocation: null });
    const invalid = await rpc(2, "tools/call", { name: "update_monitor", arguments: { id: ID, intervalSec: 1 } });
    expect(invalid.result.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("calls public tools by either name without duplicating discovery", async () => {
    for (const tool of PUBLIC_TOOLS) {
      calls.length = 0;
      for (const name of [tool.name, ...tool.aliases!]) {
        await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { slug: "acme" } } }, call, { publicOnly: true });
      }
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual(calls[1]);
    }
  });

  it("distinguishes external checks, destructive deletion and repeatable presentation edits", async () => {
    const { result } = await rpc(1, "tools/list");
    const annotations = (name: string) => result.tools.find((t: any) => t.name === name).annotations;
    expect(annotations("run_check")).toMatchObject({ openWorldHint: true, readOnlyHint: false, idempotentHint: false });
    expect(annotations("delete_monitor")).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(annotations("update_status_page").idempotentHint).toBe(true);
    expect(annotations("post_incident_update").idempotentHint).toBe(false);
    expect(annotations("update_incident").idempotentHint).toBe(false); // publishing sets a new timestamp
  });

});

describe("edition tools", () => {
  it("lists the tools an edition adds, after the core ones and before the public ones", async () => {
    const extra = { name: "edition_probe", description: "test", schema: z.object({}), readOnly: true, build: () => ({ method: "GET", path: "/api/probe" }) } as never;
    const r: any = await createServer([extra]).handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, call);
    const names = r.result.tools.map((t: { name: string }) => t.name);
    expect(names).toHaveLength(TOOLS.length + PUBLIC_TOOLS.length + 1);
    expect(names.indexOf("edition_probe")).toBe(TOOLS.length);
  });

  it("sets up and manages servers through the servers API", async () => {
    calls.length = 0;
    await rpc(1, "tools/call", { name: "get_server_install", arguments: { name: "web 1", tags: ["prod", "eu"] } });
    await rpc(2, "tools/call", { name: "get_server", arguments: { id: ID } });
    await rpc(3, "tools/call", { name: "update_server", arguments: { id: ID, tags: [] } });
    await rpc(4, "tools/call", { name: "delete_server", arguments: { id: ID } });
    await rpc(5, "tools/call", { name: "rotate_server_agent_key", arguments: {} });
    expect(calls).toEqual([
      { method: "POST", path: "/api/servers/install", body: { name: "web 1", tags: ["prod", "eu"] } },
      { method: "GET", path: `/api/servers/${ID}?range=1h` },
      { method: "PATCH", path: `/api/servers/${ID}`, body: { tags: [] } },
      { method: "DELETE", path: `/api/servers/${ID}` },
      { method: "POST", path: "/api/servers/agent-key/rotate" },
    ]);
    const bad = await rpc(6, "tools/call", { name: "update_server", arguments: { id: ID, intervalSec: 45 } });
    expect(bad.result?.isError ?? !!bad.error).toBeTruthy();
    expect(calls).toHaveLength(5);
    const { result } = await rpc(7, "tools/list");
    const annotations = (name: string) => result.tools.find((t: any) => t.name === name).annotations;
    expect(annotations("list_servers").readOnlyHint).toBe(true);
    expect(annotations("delete_server").destructiveHint).toBe(true);
    expect(annotations("rotate_server_agent_key").destructiveHint).toBe(true);
    expect(annotations("get_server_install").readOnlyHint).toBe(false); // a POST, so OAuth clients need write scope
  });
});
