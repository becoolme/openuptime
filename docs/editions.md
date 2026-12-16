# Editions: open core and the hosted build

OpenUptime is MIT-licensed and everything in this repository works without limits. The hosted service at openuptime.app
adds plans and billing on top **without editing the core**: it plugs in through one interface, `Edition`
(`apps/api/src/edition.ts`).

```ts
interface Edition {
  entitlements(ctx: { database; env }): Entitlements;   // what a workspace may use
  requestMiddleware?: MiddlewareHandler;                // observes requests before routes (not an audit store)
  periodic?(ctx: { database; env }): Promise<void>;     // housekeeping after each scheduler tick
  audit?(ctx: { database; env }, event): Promise<void>; // successful authenticated mutations, after the fact
  mount?({ app, authed }): void;                         // extra routes (billing, webhooks)
  migrate?(database): Promise<string[]>;                 // the edition's own tables
}
```

`community` (the default) returns `unmetered`: nothing is counted and nothing is refused.

## What the core enforces

The core asks the edition's `Entitlements` and acts on the answer; it knows nothing about prices or payment.

| Question | Where it is asked | Refusal |
| --- | --- | --- |
| `spendCredits` — one credit per check that makes an outbound request | scheduler, manual check | check skipped / `402 credits_exhausted` |
| `plan().maxActiveMonitors` | create, import, resume | `402 monitor_limit` (counted and written in one transaction, so racing requests cannot both pass) |
| `plan().minIntervalSec` | create, interval change | `402 interval_not_allowed` |
| `spendEmails` — alert emails and status-page subscriber emails | alert dispatch, incident updates | email skipped and logged as `skipped:`; other channels are unaffected |

System mail (verification, password reset, invitations, channel test) is never counted.

`GET /api/usage` returns `{ metered: false }` on a deployment with no plans, and the web app then hides *Plan & usage*.

## Writing an edition

Entry points: `worker.ts` exports `createWorker(edition)`; a hosted build adds its own entry file that calls it, and
its own `wrangler` config. `Database.query` runs SQL against the same connection, so an edition can keep its tables
next to ours without touching `Repo`.

## Request middleware extensions

An edition may supply `requestMiddleware`, a standard `MiddlewareHandler<AppEnv>`. It is registered after the per-request database, repository, auth and entitlements are created, and after CORS, and before every route. This placement covers existing public routes, Better Auth routes, authenticated REST routes, edition routes and MCP transport routes, and also `/live`, `/ready`, `/health` and the `/internal/*` scheduler, migration and metrics routes; check `c.req.path` and return early or call `next()` for the ones you do not want to touch, because a refusal there would block health checks and cron. A response or exception from the hook carries CORS headers; CORS preflight (`OPTIONS`) requests are answered by CORS and never reach the hook. Without the hook, Community behavior is unchanged.

The hook must leave request and response streams usable by downstream handlers. Do not consume `c.req.raw` directly; any strictly necessary, bounded inspection must use a clone and respect the route’s body limits. Prefer route-level validated fields rather than recording raw bodies.

Await `next()` to run downstream middleware and the handler. Afterwards `c.res.status` is the final status produced by Hono's error handling, and `c.get("userId")` / `c.get("orgId")` are available only when the downstream route established that authenticated context. The hook does **not** authenticate callers: public requests and Better Auth's own handlers may have no such context. Never infer identity or authority from arbitrary request headers or path parameters.

Routes that do not run `requireOrg` (including OAuth workspace picking and authorization setup) intentionally have no `requestPrincipal`; a session alone does not establish an authorized workspace.

After `requireOrg` succeeds, `c.get("requestPrincipal")` is a frozen snapshot of verified attribution: `kind` (`session`, `api-key`, or `oauth`), `userId`, the effective `orgId`, `projectId`, `allProjects`, and `projectScope`. Sessions include only their non-secret database `sessionId`, API keys only their non-secret database `credentialId`, and OAuth the verified `clientId`. No token, key value or session secret is included. Identity, workspace membership and project access must all succeed before this snapshot is set. A later business validation failure can still have a verified principal; an authentication/scope refusal cannot. This records the effective workspace selection, not an untrusted caller-supplied workspace header. In the all-projects view the project ID is a fallback; use `allProjects` and `projectScope` to interpret it.

The outer request middleware closes the database only after this hook returns. Await database writes inside the hook; do not launch detached promises against the request database, including through `waitUntil`, because cleanup may close that connection first. Worker cleanup retains its existing `waitUntil` behavior; Node awaits close normally. Middleware may return early or throw, and request cleanup still runs.

MCP dispatches its tools through nested REST requests, each with its own context, connection and hook invocation. The outer MCP transport's HTTP 200 is not proof of a successful mutation. A future audit implementation must select the actual authorized REST operation, distinguish attempts from committed results, avoid double-counting the transport wrapper, and define what happens if persistence fails. This hook is neither an audit store nor an atomic transaction with domain mutations.

Use route/field allowlists for any logging. Raw URLs can contain heartbeat or subscription tokens; request/response bodies, cookies, authorization headers and arbitrary error strings can contain secrets. This extension adds no request-body capture, logging store, billing or retention policy.

### 请求中间件扩展

版本可以提供标准的 `MiddlewareHandler<AppEnv>` 类型 `requestMiddleware`。它在请求级数据库、仓库、认证及额度对象初始化之后、CORS 之后、所有路由之前注册，因此覆盖公开、Better Auth、已认证 REST、版本扩展及 MCP 路由，也包括 `/live`、`/ready`、`/health` 和 `/internal/*` 定时任务、迁移与指标路由；不想处理的路径请检查 `c.req.path` 后直接调用 `next()`，否则在这些路由上拒绝请求会阻断健康检查和定时任务。接口返回的响应或抛出的异常会带上 CORS 头；CORS 预检（`OPTIONS`）请求由 CORS 直接应答，不会进入该接口。不配置时 Community 行为保持不变。

接口必须保持请求及响应流可供后续处理器读取，不能直接消耗 `c.req.raw`；确需有限度检查时使用副本并遵守路由正文大小限制，优先读取路由已经验证的字段，不记录原始正文。

未执行 `requireOrg` 的路由（包括 OAuth 工作区选择和授权准备）有意不提供 `requestPrincipal`；仅有登录会话不等于已经验证工作区访问权限。

通过 `await next()` 执行后续处理，再读取 Hono 错误处理后的最终 `c.res.status`。只有后续路由完成认证上下文设置时，`userId` / `orgId` 才存在；公开请求及 Better Auth 自身的处理器可能不设置这些字段。此接口不替代认证，不能根据任意请求头或路径参数认定身份与权限。

`requireOrg` 验证成功后，`requestPrincipal` 是冻结的已验证归因快照，包含认证方式（session/API key/OAuth）、用户、实际工作区、项目、全部项目标记和有效项目范围。会话只包含非密钥的数据库 sessionId，API key 只包含非密钥的数据库 credentialId，OAuth 只包含已验证的 clientId，不包含 token、key 值或 session 密钥。身份、成员资格及项目范围必须全部验证成功才会设置；业务校验失败可以保留已验证主体，认证或范围校验失败不会伪造主体。工作区取实际生效的选择，而非未经验证的请求头。全部项目视图的 projectId 只是回退项目，需结合 allProjects 和 projectScope 理解。

外层中间件在此接口返回后才关闭数据库。数据库写入必须在接口内等待完成，不能对请求数据库启动未等待的 Promise，也不能把这类操作交给 `waitUntil` 后提前返回，否则连接可能已经被关闭。接口提前返回或抛错时仍执行连接清理。

MCP 工具通过内部 REST 请求执行，每次请求都有独立的上下文、连接和接口调用。外层 MCP 的 HTTP 200 不证明变更成功。未来审计应识别实际获授权的 REST 操作、区分尝试与结果、防止重复记录外层传输，并规定持久化失败的行为。此扩展本身不是审计存储，也不与业务变更处于同一原子事务。

日志应使用路由及字段白名单。原始 URL 可能包含心跳或订阅 token；请求/响应正文、Cookie、认证头及任意错误字符串可能包含密钥。此扩展不增加正文采集、日志存储、计费或保留策略。
## Periodic work and audit

An edition may supply `periodic(ctx)`, run after each scheduler tick (Workers cron, the Node server's tick, or an external `POST /internal/run-checks`) while that tick's database is still open. It is the place for an edition's own scheduled housekeeping — synchronising billing state, settling usage, releasing lapsed resources. The tick cadence is the deployment's (a minute on Workers cron, 30 seconds on the Node server); throttle inside the hook by times stored in the edition's tables. A failure is logged and never stops the tick or the checks, and the hook is not in a transaction with them: work that must happen exactly once has to claim itself in the edition's own tables, as the core's reminders and reports do. Coarser cadences already exist on `Entitlements`: `hourly()` runs once an hour right before expired data is purged, and `everyFiveMinutes()` with the reminders and reports.

An edition may supply `audit(ctx, event)`, a sink for security-relevant mutations. Unlike `requestMiddleware`, it runs only on the authenticated (`requireOrg`) routes, after the handler has succeeded (2xx), and the event names the verified actor: `userId`, `workspaceId`, `projectId`, plus `method`, `path` (no query string), `status` and `at`. It is awaited before the response returns, while the request database is still open, but it is not in the mutation's transaction: if the sink must never lose an event, it keeps its own outbox and retries. A sink failure is logged and never fails the already-committed mutation. Reads, refusals and unauthenticated calls are not audited, and a create replayed from its `Idempotency-Key` is not audited twice. The Community edition's `periodic` and `audit` are no-ops.

### 周期任务与审计

版本可以提供 `periodic(ctx)`，它在每次调度 tick 之后运行（Workers cron、Node 服务器 tick，或外部 `POST /internal/run-checks`），此时该 tick 的数据库仍然打开。它适合做版本自身的周期性维护，例如同步计费状态、结算用量、释放到期资源。运行频率由部署的 tick 决定（Workers cron 为一分钟，Node 服务器为 30 秒），应在钩子内按版本表里保存的时间自行限频。钩子失败只记录日志，不会中断 tick 或检测，也不在同一事务内：必须恰好执行一次的工作，要像核心的提醒和报告一样，在版本自己的表里先认领。`Entitlements` 上已有更粗的频率：`hourly()` 每小时运行一次，恰好在过期数据清除之前；`everyFiveMinutes()` 与提醒和报告一起运行。

版本可以提供 `audit(ctx, event)` 作为安全相关变更的审计接收端。与 `requestMiddleware` 不同，它只在已认证（`requireOrg`）路由上、处理成功（2xx）之后运行，事件包含已验证的操作者：`userId`、`workspaceId`、`projectId`，以及 `method`、不带查询串的 `path`、`status` 和 `at`。它在响应返回前被等待，此时请求数据库仍然打开，但不在变更的同一事务内：如果审计不容丢失，接收端应保留自己的发件箱并重试。接收端失败只记录日志，不会让已提交的变更报错。读取、拒绝和未认证的调用不会被审计，按 `Idempotency-Key` 重放的创建也不会重复审计。Community 版本的 `periodic` 和 `audit` 都是空操作。

## Routed email recovery

When an edition supplies `allowAlertChannel`, pending routing authorization is stored before delivery starts. Orphaned and interrupted deliveries recheck the policy at their original routing time. Before attempting email quota, the current delivery attempt persists a separate checkpoint. Recovery still authorizes routing but does not spend quota again, so interruption after spending the last email credit cannot turn an unsent alert into a quota skip. A checkpoint failure sends nothing and retries authorization; a stale worker cannot checkpoint a newer claim.

The checkpoint precedes the quota call. A crash in between can leave one email uncharged; an interrupted quota call may also have an unknown result. Recovery favors delivery without a second charge, consistent with the existing fail-open email ledger policy. This is not exactly-once accounting or exactly-once email delivery. Deployments needing exact quota accounting must implement a transactional, delivery-ID-based reservation in their ledger.

### 路由邮件恢复

版本提供 `allowAlertChannel` 时，发送前会持久化待校验的路由状态。孤立或中断的投递恢复时，使用原路由时间重新授权。调用邮件额度服务前，当前投递尝试会单独记录扣额阶段；恢复仍校验路由，但不重复扣额，因此用掉最后一封额度后中断，不会让尚未发送的告警因额度不足而被跳过。阶段写入失败时不发送，并保留授权重试；旧任务不能修改新领取任务的阶段。

阶段记录先于扣额调用，两者之间中断可能少计一封邮件；扣额调用中断时，其结果也可能未知。恢复优先避免再次扣额并继续投递，这与现有邮件账本异常时继续发送的策略一致，不保证精确一次计费或精确一次投递。需要严格额度一致性的部署，应在账本中按投递 ID 实现事务化、幂等的额度预留。
