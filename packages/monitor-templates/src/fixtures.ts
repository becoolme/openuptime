export type HttpTemplateFixture = { kind: "http"; status: number; body: string; contentType?: string };
export type McpTemplateFixture = { kind: "mcp"; tools?: { name: string; inputSchema: Record<string, unknown> }[]; invalidEnvelope?: boolean };
export type TemplateFixture = HttpTemplateFixture | McpTemplateFixture;
export type MonitorTemplateFixtures = {
  requestPath: string;
  inputs: Record<string, unknown>;
  passing: TemplateFixture[];
  failing?: TemplateFixture[];
  change?: { path: string; before: HttpTemplateFixture; after: HttpTemplateFixture };
};

const json = (value: unknown) => JSON.stringify(value);
const http = (status: number, body: unknown, contentType = "application/json"): HttpTemplateFixture => ({ kind: "http", status, body: typeof body === "string" ? body : json(body), contentType });
const text = (status: number, body: string): HttpTemplateFixture => ({ kind: "http", status, body, contentType: "text/plain; charset=utf-8" });
const mcp = (tools?: { name: string; inputSchema: Record<string, unknown> }[], invalidEnvelope = false): McpTemplateFixture => ({ kind: "mcp", tools, invalidEnvelope });

/** Sanitized responses used by the offline checker tests. `inputs` are example form values, never credentials. */
export const MONITOR_TEMPLATE_FIXTURES: Record<string, MonitorTemplateFixtures> = {
  "openuptime-readiness": {
    requestPath: "/api/ready",
    inputs: {},
    passing: [http(200, { ok: true, database: true, scheduler: { stale: false } })],
    failing: [http(200, { ok: false, database: false, scheduler: { stale: true } }), http(503, { ok: false, database: false })],
  },
  "spring-boot-actuator-health": {
    requestPath: "/actuator/health",
    inputs: { healthUrl: "https://spring-boot.example.com/actuator/health", accessToken: "fixture-token" },
    passing: [http(200, { status: "UP", components: { db: { status: "UP" }, diskSpace: { status: "UP" } } })],
    failing: [http(200, { status: "DOWN", components: { db: { status: "DOWN" } } }), http(200, { components: { db: { status: "UP" } } })],
  },
  "ollama-version": {
    requestPath: "/api/version",
    inputs: { baseUrl: "https://ollama.example.com:11434", watchVersion: true, accessToken: "fixture-token" },
    passing: [http(200, { version: "0.5.4" })],
    failing: [http(200, { error: "model runtime unavailable" })],
    change: {
      path: "$.version",
      before: http(200, { version: "0.5.4", build: "example-build-1", platform: "linux/amd64" }),
      after: http(200, { version: "0.5.5", build: "example-build-2", platform: "linux/amd64" }),
    },
  },
  "openai-compatible-models": {
    requestPath: "/v1/models",
    inputs: { baseUrl: "https://openai-compatible.example.com/v1", apiKey: "fixture-token" },
    passing: [http(200, { object: "list", data: [{ id: "example-model", object: "model", owned_by: "example" }] })],
    failing: [http(401, { error: { message: "invalid authentication", type: "authentication_error" } }), http(200, { object: "error", error: { message: "upstream unavailable" } })],
  },
  "elasticsearch-cluster-health": {
    requestPath: "/_cluster/health",
    inputs: { baseUrl: "https://elasticsearch.example.com:9200", apiKey: "fixture-token" },
    passing: [
      http(200, { cluster_name: "example-cluster", status: "green", number_of_nodes: 3, active_primary_shards: 12 }),
      http(200, { cluster_name: "example-cluster", status: "yellow", number_of_nodes: 3, active_primary_shards: 12 }),
    ],
    failing: [http(200, { cluster_name: "example-cluster", status: "red", number_of_nodes: 3, active_primary_shards: 10 }), http(200, { cluster_name: "example-cluster" })],
  },
  "github-release-tag": {
    requestPath: "/repos/example-owner/example-repo/releases/latest",
    inputs: { owner: "example-owner", repo: "example-repo", accessToken: "fixture-token" },
    passing: [http(200, { tag_name: "v1.4.0", name: "Example release", draft: false, prerelease: false })],
    failing: [http(404, { message: "Not Found", documentation_url: "https://docs.github.com/rest" }), http(200, { name: "Example release", draft: false })],
    change: {
      path: "$.tag_name",
      before: http(200, { tag_name: "v1.4.0", name: "Example release", draft: false, prerelease: false, published_at: "2026-01-01T00:00:00Z" }),
      after: http(200, { tag_name: "v1.5.0", name: "Example release", draft: false, prerelease: false, published_at: "2026-02-01T00:00:00Z" }),
    },
  },
  "wordpress-rest-index": {
    requestPath: "/wp-json/",
    inputs: { baseUrl: "https://wordpress.example.com" },
    passing: [http(200, { name: "Example WordPress Site", description: "example", url: "https://wordpress.example.com", namespaces: ["wp/v2"], routes: { "/wp/v2/posts": { namespace: "wp/v2" } } })],
    failing: [http(200, { code: "rest_disabled", message: "REST API disabled" })],
  },
  "docker-registry-v2": {
    requestPath: "/v2/",
    inputs: { registryUrl: "https://registry.example.com", expectedStatus: 401 },
    passing: [http(401, { errors: [{ code: "UNAUTHORIZED", message: "authentication required", detail: null }] })],
    failing: [
      http(200, {}),
      http(403, { errors: [{ code: "DENIED", message: "forbidden" }] }),
      http(401, { errors: [{ code: "DENIED", message: "wrong challenge" }] }),
      http(500, { errors: [{ code: "UNAVAILABLE", message: "registry unavailable" }] }),
    ],
  },
  "kubernetes-api-readiness": {
    requestPath: "/readyz",
    inputs: { apiServerUrl: "https://kubernetes.example.com:6443", accessToken: "fixture-token" },
    passing: [text(200, "ok\n")],
    failing: [text(200, "[-]poststarthook/example failed: reason withheld\n"), text(500, "internal error\n")],
  },
  "mcp-server-discovery": {
    requestPath: "/mcp",
    inputs: { serverUrl: "https://mcp.example.com/mcp", requiredTools: "lookup\nstatus", accessToken: "fixture-token" },
    passing: [mcp([
      { name: "lookup", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
      { name: "status", inputSchema: { type: "object" } },
    ])],
    failing: [
      mcp([{ name: "lookup", inputSchema: { type: "object" } }]),
      mcp(undefined, true),
    ],
  },
};
