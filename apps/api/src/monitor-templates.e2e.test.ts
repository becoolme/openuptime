import { openDatabase } from "@openuptime/db-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app";

// Runs only when TEST_DATABASE_URL points at a database (shared with the other end-to-end tests).
const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "template-test-secret-not-for-production", BETTER_AUTH_URL: origin, WEB_ORIGIN: origin };

describe.skipIf(!url)("monitor template API", () => {
  const db = url ? openDatabase(url, { max: 2 }) : null;
  const app = createApp(openDatabase);
  beforeAll(async () => { await db!.migrate(); });
  afterAll(async () => { await db?.close(1); });

  async function account() {
    const signup = await app.fetch(new Request(origin + "/api/auth/sign-up/email", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ email: `template-${crypto.randomUUID()}@example.com`, password: "correct horse battery", name: "Template" }) }), env as never);
    expect(signup.status).toBe(200);
    const cookie = signup.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");
    return async (method: string, path: string, body?: unknown) => {
      const res = await app.fetch(new Request(origin + "/api" + path, { method, headers: { origin, "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never);
      return { status: res.status, body: await res.json().catch(() => null) as any, headers: res.headers };
    };
  }

  it("browses and prepares drafts without writes or target validation, then saves through normal creation", async () => {
    const call = await account();
    const list = await call("GET", "/monitor-templates");
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    expect(list.body.templates.map((template: any) => template.id).sort()).toEqual([
      "docker-registry-v2", "elasticsearch-cluster-health", "github-release-tag", "kubernetes-api-readiness",
      "mcp-server-discovery", "ollama-version", "openai-compatible-models", "openuptime-readiness",
      "spring-boot-actuator-health", "wordpress-rest-index",
    ]);
    expect(list.body.templates.find((template: any) => template.id === "mcp-server-discovery")).toMatchObject({ privateReachability: true, listOnly: true });
    expect(list.body.templates[0].monitor).toBeUndefined();

    const inspected = await call("GET", "/monitor-templates/spring-boot-actuator-health");
    expect(inspected.status).toBe(200);
    expect(inspected.body.monitor.target).toBe("{{healthUrl}}");
    expect(JSON.stringify(inspected.body)).not.toContain("fixture-token");

    const mcpDraft = await call("POST", "/monitor-templates/mcp-server-discovery/draft", {
      inputs: { serverUrl: "https://mcp.example.com/mcp", requiredTools: "lookup\nstatus", accessToken: "fixture-token" },
    });
    expect(mcpDraft.status).toBe(200);
    expect(mcpDraft.body.draft).toMatchObject({
      type: "mcp", target: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer fixture-token" },
      mcpConfig: { requiredTools: ["lookup", "status"], toolCall: null },
    });
    expect((await call("GET", "/monitors")).body).toEqual([]);

    const missing = await call("POST", "/monitor-templates/spring-boot-actuator-health/draft", { inputs: {} });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("template_invalid");
    expect(missing.body.problems).toEqual([expect.objectContaining({ path: "inputs.healthUrl" })]);
    expect((await call("GET", "/monitors")).body).toEqual([]);

    // Loopback is syntactically acceptable in a draft: no DNS resolution, probe decision or target request belongs to preparation.
    const privateDraft = await call("POST", "/monitor-templates/spring-boot-actuator-health/draft", { inputs: { healthUrl: "http://127.0.0.1:1/actuator/health" } });
    expect(privateDraft.status).toBe(200);
    expect(privateDraft.headers.get("cache-control")).toBe("no-store");
    const refused = await call("POST", "/monitors", privateDraft.body.draft);
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe("target_not_allowed");
    expect((await call("GET", "/monitors")).body).toEqual([]);

    const prepared = await call("POST", "/monitor-templates/spring-boot-actuator-health/draft", {
      inputs: { healthUrl: "https://1.1.1.1/actuator/health", serviceName: "Billing API", accessToken: "fixture-token" },
    });
    expect(prepared.status).toBe(200);
    expect(prepared.body.draft).toMatchObject({ name: "Billing API health", target: "https://1.1.1.1/actuator/health", headers: { Authorization: "Bearer fixture-token" } });
    const saved = await call("POST", "/monitors", prepared.body.draft);
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body).toMatchObject({ name: "Billing API health", headers: { Authorization: "Bearer fixture-token" } });
    expect(saved.body).not.toHaveProperty("templateId");
    expect(saved.body).not.toHaveProperty("template");
    expect((await call("GET", "/monitors")).body).toHaveLength(1);
  });

  it("rejects malformed input envelopes and unknown templates", async () => {
    const call = await account();
    expect((await call("GET", "/monitor-templates/nope")).status).toBe(404);
    expect((await call("POST", "/monitor-templates/nope/draft", { inputs: {} })).status).toBe(404);
    const unsupported = await call("POST", "/monitor-templates/openuptime-readiness/draft", { inputs: { endpoint: "https://openuptime.app/api/ready", unexpected: true } });
    expect(unsupported.status).toBe(400);
    expect(unsupported.body.problems).toEqual([expect.objectContaining({ path: "inputs.unexpected" })]);
  });
});
