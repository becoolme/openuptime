# Contributing a monitor template

A template is a reviewed starting point, not a saved monitor. It expands typed inputs into an editable draft; the user chooses the project and explicitly creates the monitor afterwards.

Template data lives in `packages/monitor-templates/src/`. The API validates the same files that the dashboard, public catalog and offline fixture tests use.

## Add the files

1. Add `packages/monitor-templates/src/templates/<id>.json`.
2. Import it in `packages/monitor-templates/src/index.ts` and add it to `templateDocuments`.
3. Add its bilingual guide to `MONITOR_TEMPLATE_GUIDES` in `src/guides.ts`.
4. Add sanitized inputs, responses and a change example to `MONITOR_TEMPLATE_FIXTURES` in `src/fixtures.ts`.
5. Run the API fixture test and the web catalog test.

The id must be stable kebab-case. It appears in `/docs/monitor-templates/<id>` and `/app?template=<id>`.

## Template document

```json
{
  "version": 1,
  "id": "acme-status",
  "privateReachability": false,
  "listOnly": false,
  "name": { "en": "Acme status", "zh": "Acme 状态" },
  "description": {
    "en": "Check the Acme status endpoint.",
    "zh": "检查 Acme 状态端点。"
  },
  "inputs": [
    {
      "key": "baseUrl",
      "type": "url",
      "label": { "en": "Base URL", "zh": "基础地址" },
      "description": {
        "en": "For example https://acme.example.com, without a trailing slash.",
        "zh": "例如 https://acme.example.com，末尾不要带斜杠。"
      },
      "required": true
    },
    {
      "key": "serviceName",
      "type": "string",
      "label": { "en": "Service name", "zh": "服务名称" },
      "default": "Acme"
    },
    {
      "key": "accessToken",
      "type": "secret",
      "label": { "en": "Bearer token", "zh": "Bearer 令牌" },
      "description": {
        "en": "Optional read-only token. It is never put in a share link.",
        "zh": "可选的只读令牌，绝不会放入分享链接。"
      }
    }
  ],
  "supportedSettings": [
    "type", "name", "target", "method", "expectedStatus", "intervalSec",
    "timeoutMs", "failureThreshold", "recoveryThreshold", "headers",
    "jsonAssertions", "tags"
  ],
  "monitor": {
    "type": "http",
    "name": "{{serviceName}} status",
    "target": "{{baseUrl}}/status",
    "method": "GET",
    "expectedStatus": 200,
    "intervalSec": 300,
    "timeoutMs": 10000,
    "failureThreshold": 2,
    "recoveryThreshold": 1,
    "headers": { "Authorization": "Bearer {{accessToken}}" },
    "jsonAssertions": [
      { "path": "$.ok", "op": "equals", "value": "true", "type": "boolean" }
    ],
    "tags": ["acme"]
  }
}
```

`privateReachability` marks a service that is commonly reachable only from a private network. `listOnly` marks a check that must not make an inference request or call an MCP tool.

The monitor object is validated by the real monitor-create schema. Every top-level setting must also be listed in `supportedSettings`. Inputs may be `string`, `number`, `boolean`, `url`, `secret` or `string-list`. A list input is entered as comma or newline separated text and must fill a whole non-array field. An array entry shaped as `{ "$when": "booleanInput", "$value": value }` is included only when that boolean input is true. When a placeholder fills a string completely, its JSON type is preserved.

Secrets may only be substituted into `headers` or `requestBody`. They cannot have defaults. An optional header whose credential is missing is omitted, even if the header text has a prefix such as `Bearer`.

## Guide

```ts
{
  id: "acme-status",
  behavior: {
    en: "This template sends one GET to /status. It does not create data or call inference.",
    zh: "此模板只向 /status 发送一次 GET，不会创建数据或调用推理接口。"
  },
  proves: {
    en: "A passing check means the endpoint answered and reported ok=true.",
    zh: "检查通过表示端点正常应答并报告 ok=true。"
  },
  setup: {
    en: [
      "Enter the Acme base URL.",
      "Add a read-only token when the endpoint requires authentication.",
      "Review the project and alert channels, then create the monitor explicitly."
    ],
    zh: [
      "填写 Acme 基础地址。",
      "如果端点需要认证，请添加只读令牌。",
      "检查项目和告警渠道，然后明确创建监控。"
    ]
  },
  permissions: {
    en: "Use a credential that can only read the status endpoint.",
    zh: "请使用只能读取状态端点的凭据。"
  },
  network: {
    en: "The checker needs outbound HTTPS to the endpoint.",
    zh: "检测端需要能通过出站 HTTPS 访问该端点。"
  }
}
```

Both languages are required. Explain what the check proves, the least privilege it needs, network constraints and the exact read-only behavior.

## Fixtures

Add example form inputs and sanitized responses:

```ts
"acme-status": {
  requestPath: "/status",
  inputs: {
    baseUrl: "https://acme.example.com",
    accessToken: "fixture-token"
  },
  passing: [
    http(200, { ok: true })
  ],
  failing: [
    http(200, { ok: false })
  ]
}
```

HTTP fixtures run the real checker against a local server. For a field-change template add `change: { path, before, after }`; include unrelated changed fields when useful so the test proves that only the watched path is reported.

MCP fixtures use the real MCP checker. A passing fixture lists sanitized tools:

```ts
mcp([
  { name: "lookup", inputSchema: { type: "object", properties: { id: { type: "string" } } } }
])
```

A failing MCP fixture may omit a required tool or set `invalidEnvelope: true`.

## Rules

- Use reserved example hosts such as `example.com`, `OWNER` and `REPO`. Never use real tokens, customer names or internal hostnames.
- Put credentials in headers or OAuth settings, never in the target URL or a share link.
- Supply at least one passing fixture and either a failing fixture or a change fixture.
- Keep list-only checks free of inference requests and MCP tool calls.
- Add a Community changelog entry only when the catalog changes for users; adding an internal template that is part of this feature can stay within the existing entry.

## Checks

```sh
pnpm --filter @openuptime/api exec vitest run src/monitor-templates.test.ts src/monitor-template-fixtures.test.ts
pnpm --filter @openuptime/web exec vitest run src/lib/monitor-templates.test.ts
pnpm -r typecheck
pnpm --filter @openuptime/web exec astro build
```
