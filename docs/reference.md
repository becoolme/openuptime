# Reference

Details that do not fit the README. For deployment guides see the [docs](https://openuptime.app/docs/self-host).

## Email

Email (invitations, password reset, alerts, status page subscriptions) is optional. Set `EMAIL_FROM` plus one of:
`RESEND_API_KEY` (Resend, sender on a verified domain), `SMTP_URL` (`smtps://user:pass@host:465`; URL-encode special
characters) or `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` (`SMTP_SECURE=true` for implicit TLS on 465,
otherwise STARTTLS). The connection is verified at startup and logged. Without it, only a masked recipient and the subject of each email are written to the log; message bodies and the links they carry are not.
On Cloudflare Workers, email goes through Cloudflare Email Sending: onboard the sending domain, then set `EMAIL_FROM`
in `apps/api/wrangler.jsonc`.

## Docker

- **Scaling**: checks are leased with `FOR UPDATE SKIP LOCKED`, so several containers can run against one database.
- **Prebuilt image**: tagged releases are published to `ghcr.io/becoolme/openuptime` by `.github/workflows/docker.yml`.
  To use one, set `OPENUPTIME_IMAGE` in `.env` (for example `ghcr.io/becoolme/openuptime:0.1.0`, or `:latest`), then
  run `docker compose pull && docker compose up -d`. Without it the compose file builds from source.

## Observability

Health, logs and metrics, for operators (and for the hosted edition's own monitoring):

- **Liveness** `GET /live` (also `/api/live`, and `/health` / `/api/health`, kept as before): answers `{ok:true}` when the process is up. It never touches the database.
- **Readiness** `GET /ready` (also `/api/ready`): runs `select 1` against
  Postgres with a 2-second timeout and, where the process itself runs the scheduler loop (Docker/Node), also
  requires a scheduler tick to have completed within the last 5 minutes. When either fails it answers HTTP 503
  with `{ok:false, database:…, scheduler:{lastTickAt, ageMs, stale}}` instead of the old unconditional ok. The
  Docker image's `HEALTHCHECK` points at `/ready`. On Workers the tick check does not apply (each isolate may
  serve HTTP without running the cron tick), so the database answer is the readiness signal there. A probe
  answers the same pair: `GET /live` for liveness and `GET /ready` only when it has a `PROBE_SECRET` and can
  therefore accept signed checks; its plain `GET /` capability answer also reports `ready` on the same condition.
- **Logs** are one JSON object per line (`ts`, `level`, `msg`, plus fields; errors under `err` as name, message
  and stack). Every HTTP request gets an id — a validated incoming `x-request-id`, else a generated one — echoed
  in the `x-request-id` response header and carried by every log line the request causes, so an API error in the
  log (`msg:"request failed"`, with method and path) can be matched to the response. Scheduler, delivery and
  probe failures log the same way. When no mail transport is configured, an outgoing email is logged whole
  (`to`, `subject`, `body`).
- **Metrics** `GET /internal/metrics` returns Prometheus text exposition, gated by the `x-cron-secret` header
  with `CRON_SECRET` like the other `/internal/*` routes. The counters and gauges describe the
  claim → queue → check → deliver funnel, among others:

  | Series | Meaning |
  | --- | --- |
  | `openuptime_checks_claimed_total` | monitors leased by scheduler ticks |
  | `openuptime_checks_queued_total` | monitors handed to the check queue (queue mode) |
  | `openuptime_check_outcomes_total{type,outcome}` | accepted checks by monitor type; outcome `ok`, `failed` or `inconclusive` |
  | `openuptime_check_errors_total{type}` | checks that threw instead of producing an outcome |
  | `openuptime_check_queue_depth` | checks waiting or running in this process (Node server) |
  | `openuptime_delivery_retries_total{kind}` | failed deliveries claimed for retry by the retry sweep |
  | `openuptime_delivery_exhausted_total{kind}` | deliveries given up on after their attempt budget |
  | `openuptime_delivery_skipped_total{kind}` | deliveries deliberately not sent (allowance or policy said no) |
  | `openuptime_credit_denials_total` | checks skipped because a workspace's credit allowance was used up |
  | `openuptime_email_denials_total{reason}` | emails not sent; reason `quota` or `policy` |
  | `openuptime_probe_unreachable_total{region}` | region runs a probe could not answer; every outbound private probe counts under `region="outbound"` |
  | `openuptime_probe_last_seen_timestamp_seconds{region}` | when a probe last answered a check |
  | `openuptime_scheduler_ticks_total{outcome}` | scheduler ticks by `ok`/`error` |
  | `openuptime_scheduler_last_tick_timestamp_seconds`, `openuptime_scheduler_tick_age_seconds`, `openuptime_scheduler_expected` | last completed tick and its age; `expected` is 1 where this process runs the scheduler loop |

  A probe serves its own counters (`openuptime_probe_checks_total{type,outcome}`,
  `openuptime_probe_refused_total{reason}`) at `GET /metrics`, with the probe secret as a bearer token. All counters are in memory: they reset when the
  process restarts (per isolate on Workers), so scrape them into your metrics store rather than treating the
  endpoint itself as the record.

- **Probe health** `GET /api/probes` (and the dashboard's **Probes** page) reports each configured remote probe's
  live readiness, version when known, advertised capabilities, last successful and attempted contact, recent
  workload and concise blocker reasons. It reads `/ready` and the capability GET only, never a target check, changes
  no verdict and sends no alert. Contact history is stored in the bounded `probe_status` table, one merged row per
  probe (keyed by a digest of its URL), so restarts and multiple workers keep the newest observation; an unchanged
  contact is written at most every 30 seconds. Live answers are reused for 15 seconds and workload counts for a minute.
  A region with several probes lists each one, and is `degraded` when some fail while another still works; a monitor is
  blocked only when none of the working probes can run it. A probe that answers as ready again is no longer unreachable
  a minute after its last failure, except after a refused signature (401), which only a later check can clear sooner.
  Missing history and old probes without a version are unknown. Contact is stale after five minutes, or after twice the
  shortest check interval of the region's monitors when that is longer. Endpoint URLs, credentials and
  target payloads are never returned; workload is scoped to the active project or the caller's permitted projects.

## Cloudflare Free plan

The Queue needs the Workers Paid plan. To run on the Free plan, delete the `queues` block from `apps/api/wrangler.jsonc`
and skip `wrangler queues create`: the minute cron then runs up to 40 monitors inline.

## How checks run

1. A Cron Trigger fires every minute (`* * * * *`, minimum interval: 60s).
2. It atomically leases due monitors (`UPDATE … FOR UPDATE SKIP LOCKED`), so overlapping runs never duplicate work. A monitor with an interval longer than a minute is checked at a fixed offset within that interval,
   derived from its id, so monitors created at the same time are spread over the interval instead of running in one tick.
3. Leased monitors are packed 25 per message into the `openuptime-checks` Queue.
4. The queue consumer (same Worker) runs each pack with its own invocation budget, writes results, opens and resolves incidents, and fans out alerts (Slack, Discord, Microsoft Teams, Telegram, Lark / Feishu, ntfy, Bark, Apprise, PagerDuty, webhook, email, phone push and browser notifications).

Without a bound queue (local dev, or `POST /internal/run-checks` with `x-cron-secret`), checks run inline.

### Which targets a check may reach

Monitors and alert webhooks may only point at public addresses. Literal IPs in private, loopback, link-local (cloud
metadata) and other reserved ranges, names that can only be internal (`localhost`, `*.local`, `*.internal`, single-label
names such as a compose service) and, on Node, names that resolve to such an address are refused: when a monitor or
channel is saved (HTTP 400, `target_not_allowed`) and again on every check, including each redirect hop. Set
`ALLOW_PRIVATE_TARGETS=true` to monitor internal services; do it only when you trust every account on the instance.
Cloudflare Workers cannot reach private ranges in any case. `CHECK_USER_AGENT` overrides the User-Agent of HTTP checks. `CHECK_SIGNING_KEY` (an Ed25519 private key as a one-line JWK) with `CHECK_SIGNATURE_AGENT` (the https origin that serves the key directory) signs HTTP checks with Web Bot Auth. `SELFCHECK_URLS` (comma-separated URLs) replaces the public
sites a failed check fetches to tell a down target from an offline checker; an empty value turns that check off. Targets
that resolve to private addresses skip it.

Sign-in, sign-up, two-step and password-reset endpoints are rate limited per client address and per email address. On
Cloudflare the client address is the edge's; in Docker it is known only with `TRUST_PROXY=true` (exactly one reverse
proxy in front, appending `X-Forwarded-For`); without it only the per-email limits apply.

Ordinary API request bodies are capped at 256 KB before JSON or form parsing; the monitor import endpoints keep their
own 4 MB limit. Larger bodies are refused with HTTP 413. Authenticated API access is also limited per credential: one
session, API key or authorized agent may make 120 write requests in five minutes, and 300 read requests (1,200 for a browser
session, whose dashboard polls several endpoints, often from more than one tab). These fixed-window
counters cover list, report and rollup endpoints as well as mutations, so a runaway or leaked credential cannot repeat
expensive reads without bound. Sessions are checked against the database on every request rather than served from a
signed cookie cache, so password resets and other session revocation take effect immediately.

## Accounts & teams

- Workspaces with projects, members and roles; invitations expire after `INVITE_TTL_DAYS` (default 7). Set `DISABLE_SIGNUP=true` to close registration (invited people can still join).
- Set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (a [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/) widget) to require a verified challenge on email sign-up: the form shows the widget and the API checks the token. Both must be set; GitHub sign-in is not covered.
- Email verification is requested at sign-up (it never blocks sign-in), optional TOTP two-step verification with backup codes, account deletion and a JSON data export under **Account**.
- Legal pages live at `/privacy` and `/terms`; the REST reference is at `/docs/api`.

## API keys

Create one under **API keys** in the app, then send `x-api-key: <key>` or `Authorization: Bearer <key>` to `/api/*`.
Keys share the per-credential read and write limits described above; the key value itself is never used in those counters.

## Stored credentials

OpenUptime treats Postgres as the trust boundary for reversible integration credentials. Alert channel destinations and
signing secrets, bot tokens, monitor request headers, bodies and check credentials such as MCP OAuth secrets, push device
tokens and status-page subscriber tokens are stored in a form the service can use. They are masked in API responses where
appropriate, but they are not encrypted by the application at rest. This is an explicit Community-edition decision:
envelope encryption protects a database dump only when its key is managed outside the database. A master key in the
service environment can do that, but every self-hosted install would then have to preserve and rotate another secret;
losing it irreversibly destroys the credentials alerting depends on, and there is no key-management service every install
can assume.

Treat database read access, replicas, backups and dumps as credential access. Keep Postgres on a private network,
require TLS for remote connections, use a least-privilege database role, encrypt disks and backup storage, and do not hand
out read access to operators who may not use the connected integrations. Managed Postgres transparent encryption or a
volume/database KMS adds storage-layer protection, but neither replaces the access boundary above. Lookup-only tokens
should be hashed in new schema designs; changing the existing heartbeat and subscriber token columns needs a dedicated
migration.

## MCP (agents)

`POST /api/mcp` is an MCP server (Streamable HTTP) with tools for monitors, incidents, status pages, channels and maintenance windows. Every tool calls the REST API with the caller's credentials.

```bash
claude mcp add --transport http openuptime https://<your-host>/api/mcp
```

Clients authorize with OAuth 2.1 (dynamic client registration + PKCE; discovery at `/.well-known/oauth-protected-resource`). The user chooses what the agent may reach (every workspace, selected workspaces, or only selected projects) and approves `mcp:read` / `mcp:write`; the grant can be revoked under **API keys → Authorized agents**. An API key (`Authorization: Bearer ou_…`) works too. An agent with several workspaces calls `list_workspaces` and passes `workspace` / `project` ids to the other tools (REST: `x-workspace-id` / `x-project-id` headers). `create_project` works in any workspace where the grant covers all projects; `create_workspace` only for agents authorized for every workspace. Tokens are JWTs for the resource `<BETTER_AUTH_URL>/api/mcp`, so clients must send the RFC 8707 `resource` parameter (the MCP spec requires it).

## Monitoring features

- **HTTP** checks: GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS; optional request bodies up to 16 KiB UTF-8 for methods other than GET/HEAD; expected status (one code, or a list of codes, ranges and classes such as `200-299,401`, with `!` to exclude), optional keyword (must contain / must not contain, as plain text or as an RE2 regular expression), custom request headers (use for bearer/basic auth).
- **TCP**, **DNS**, **WebSocket** (opening handshake, optionally a sent message and the reply it expects) and **Heartbeat** (with a grace period before a missed ping counts as a failure).
- **PostgreSQL**, **MySQL / MariaDB**, **Redis** reachability probes (handshake / `PING`; no credentials are sent).
- **Domain expiry** through RDAP, **MCP server** checks (initialization and tool discovery; tool calls and schema drift are optional), **EVM** (`eth_syncing`) and **Solana** (`getHealth`) node health.
- **Ping (ICMP)** on self-hosted installs and your own probes only: the Workers runtime cannot send ICMP, so the monitor type is not offered there.
- **Servers**: the [agent](../apps/agent/README.md) reports CPU, memory, swap, load, disks, disk I/O and network interfaces; a server that stops reporting raises an alert.
- **Response-time alerts**: per-monitor "slow" threshold (default 1500 ms) marks a monitor degraded; optionally open a minor incident after N consecutive slow checks.
- **Tags** to group and filter monitors, plus **JSON import / export** (`GET /api/monitors/export`, `POST /api/monitors/import`).
- **Stats** come from an hourly rollup (`check_rollup`), so uptime stays cheap as history grows. Raw check results are kept 90 days by default (Settings → Check history); rollups for a year.
- **Per-monitor alert routing**: pick which channels a monitor notifies; none selected = all.
- **Maintenance windows**: checks continue, but no incidents or alerts for covered monitors.
- **Multi-region checks** (HTTP, TCP, WebSocket, MCP and ping; a ping probe must support ICMP): run `apps/probe` in several places (the Docker image or any Node host, or Vercel functions) and set `PROBE_REGIONS` (JSON of region id → URL, or an array/`instances` list of several URLs for one region) and `PROBE_SECRET` on the API. A monitor checks from its own location (`auto`) unless you pick regions for it, up to the plan's limit. A run fails when most of the regions that answered failed; an unreachable probe is left out of the vote, and when none answers the check runs locally, unless a private region is selected or a request that may change something might already have run; that run is inconclusive. Each region counts as one check. A region with several probes picks one ready, capable instance per run using least in-flight work and spreads successive runs across them; a probe that is unreachable before dispatch or explicitly declines work is replaced only within the same region and network scope. Real target failures are never retried elsewhere, and an uncertain mutating HTTP or MCP call after a timeout is not replayed. A private region never falls back to a public probe or `auto`, and reports an inconclusive result with the reason when no private probe is eligible. `GET /api/regions` lists what is available, and `POST /api/monitors/:id/check` with `{ "region": "…" }` sends one unrecorded request from that region. See `apps/probe/README.md` and the docs page at `/docs/regions`.
- **Outbound private probes**: enroll a probe in a project with `POST /api/probes` (manager only; the `oup_…` token is returned once), pick its private region on HTTP GET and TCP monitors, then run the probe with `OPENUPTIME_URL` and `PROBE_TOKEN`. It polls `POST /api/probe/claim` and submits to `POST /api/probe/jobs/:id/result` over HTTPS only, so no inbound connection is needed. A project's probe only claims its own project's jobs; revoked probes are refused immediately; stale, expired and duplicate answers are rejected. A disconnected private probe leaves the check inconclusive without retrying the private target from the coordinator, while a genuine target failure from a connected probe follows the normal thresholds. Operators can restrict targets locally with `PROBE_ALLOWED_TARGETS` and bound concurrency with `PROBE_CONCURRENCY` (default and maximum 16). A check waits up to 35 seconds for a free slot, and its timeout starts when the probe claims it. Region ids are unique per project. Rotate with `POST /api/probes/:id/rotate`, revoke with `DELETE /api/probes/:id`. Setup, rotation, upgrade and removal are documented in `apps/probe/README.md`.
- Not supported on Workers: TLS certificate expiry (the runtime does not expose certificates).

### Idempotent creates

`POST /api/monitors`, `/api/projects`, `/api/incidents`, `/api/channels`, `/api/status-pages`, `/api/workspaces` and `/api/maintenance` accept an `Idempotency-Key` header (1–128 letters, digits, `.`, `_`, `:` or `-`). Send the same key with the same body when retrying after a dropped connection or timeout: the first response is replayed (with an `Idempotency-Replayed: true` header) instead of creating a second record. The same key with a different body is refused with `422 idempotency_key_mismatch`; a duplicate that arrives while the first request is still running gets `409 idempotency_in_progress` and should be retried. Keys are scoped to the calling credential and workspace and are kept for a day. Only a successful creation is stored: a refused request (a validation error, a plan cap) releases its key, so the same key can be retried once the reason is gone. Without the header, creates behave as before. Monitor import needs no key: it is already retry-safe through its source identity (below).

### Monitor import identity

`POST /api/monitors/import/preview` validates the same array or `{source, monitors}` envelope as execution, without creating monitors. Review per-row warnings, capacity and duplicate status, then send the same data to `POST /api/monitors/import`, with the returned `destination` to guard against changing workspace/project. Each item should have a stable `sourceId` (or `id`) within a source namespace; missing IDs are derived from type/name/target. Import identity is unique within organization/project/source. Repeated and concurrent executions skip identities instead of updating existing monitors. Deletion removes the identity so the row may be imported again. Exports carry provenance, including native monitor IDs. Preview reserves no capacity and execution revalidates. Invalid rows are skipped; plan over-capacity rejects the whole batch. Source channels and dependencies cannot be mapped and produce warnings. Masked credentials and unsupported authentication/body configuration (any field whose name suggests a credential, such as `basic_auth_user` or `oauth_token`) are rejected. A duplicate row reports the monitor that already holds the identity and warns when its name or target differs. Over plan capacity returns 402 with the same `error`, numeric `limit`, `active` and `plan` as creating one monitor, and the batch detail under `capacity`; the destination includes the project name.

### JSON monitor inventories

A project manager can connect a bounded HTTPS JSON inventory (`POST /api/monitors/inventories`) and preview/apply it. Each connection has its own source namespace and entries carry a stable `id`; only fields present in the feed are managed. Preview compares additions, edits, missing targets, conflicts and skipped rows before applying. Applying is idempotent, renames keep monitor history, local fields and manually created monitors stay untouched, and removals require an explicit `remove` list. Inventory retrieval is HTTPS-only on allowed public destinations (including each redirect hop), bounded to 10 seconds and 256 KiB, and drops credentials on cross-origin redirects. A workspace can have up to 20 connections. Opt-in periodic refresh spends at most 30 seconds fetching and comparing one inventory, applies valid additions and managed fields, never removals, and records readable failures while keeping the last successful sync. See `/docs/inventories` for the format and a sanitized example.

## Status page subscriptions

Each public status page offers email subscriptions (double opt-in, one-click unsubscribe link in every mail) and an RSS feed at `/api/public/status/<slug>/rss`. Subscribers are emailed when an incident opens or resolves on a monitor shown on that page. Email goes through the Cloudflare Email Service `send_email` binding (`EMAIL`) and needs `EMAIL_FROM`; without them only a masked recipient and the subject are logged, never the body. Past incidents are paginated on the page (`?before=<cursor>`, also `GET /api/public/status/<slug>/incidents`).

## Alert channels

| Type | Config |
| --- | --- |
| Slack | incoming webhook URL; optional opening and recovery message templates with `{{project}}`, `{{monitor}}`, `{{state}}`, `{{time}}`, `{{duration}}` and `{{incident.url}}` placeholders (`{{project.name}}` and `{{monitor.name}}` also work). `{{time}}` is the incident start or resolution time and `{{duration}}` is filled on recovery. The incident link is kept whole, long messages are cut to the channel limit, and substituted names cannot trigger mentions. Reminders, escalations, tests and other events use the built-in wording. |
| Discord | channel webhook URL; create it in the channel’s Integrations settings. Alerts do not trigger mentions. |
| Microsoft Teams | Workflow webhook URL accepting an Adaptive Card message envelope. Use “When a Teams webhook request is received” with “Anyone” authentication; authenticated tenant/user triggers and legacy MessageCard connectors are not supported. A successful delivery means the workflow accepted the request, not that its later posting action completed. |
| Bark | optional Bark server origin URL (default `https://api.day.app`; a self-hosted server needs `https://`), device key (6–64 letters, digits, `_` or `-`; masked in API responses). Redirects are refused and the public-target network policy applies to self-hosted servers. Outage alerts are sent as time-sensitive notifications, recovery alerts as normal ones. |
| Apprise | Apprise API URL of a saved configuration (`https://host/notify/<key>`; the stateless `/notify` endpoint is refused), optional tags, optional bearer access token (needs `https://`). Redirects are refused and the public-target network policy applies, so an Apprise server on a private address is refused unless private targets are allowed. Recovery is sent as type `success`, slow-response and schema-drift alerts as `warning`, other alerts as `failure`. |
| ntfy | server origin URL (for example `https://ntfy.sh`), topic, optional bearer access token, priority string `1`–`5` (default `3`). Topic: 1–64 letters, digits, `_` or `-`. Redirects are refused; the public-target network policy applies to self-hosted servers too, so a server on a private address is refused unless private targets are allowed. An access token requires an `https://` server and printable ASCII; an empty token removes it. The topic is masked in API responses. Long messages are truncated below 4096 UTF-8 bytes. Receives outage, recovery and escalation alerts; periodic incident reminders intentionally remain limited to push, browser notifications and project-opted-in email, as with other webhook channels. |
| Lark / Feishu | custom bot webhook URL (`open.larksuite.com` or `open.feishu.cn`), optional signing secret, and the same optional opening and recovery message templates as Slack (unknown placeholders are refused before saving). |
| Webhook | URL (receives a JSON POST) and a `whsec_` signing secret, generated when the channel is created. Requests carry `webhook-id` (the same on every retry of a delivery), `webhook-timestamp` and `webhook-signature` (`v1,` + base64 HMAC-SHA256 of `{id}.{timestamp}.{body}`) in the Standard Webhooks format. Owners and admins rotate the secret with `POST /api/channels/:id/rotate-secret`; channels created before signing stay unsigned until they get one. Optional: `method` (`POST`, `PUT` or `PATCH`), up to 10 custom `headers` (values masked for members; `Host`, `Content-Type`, `Content-Length` and `webhook-*` are reserved), an `events` subset of `incident.opened` / `incident.resolved` / `incident.escalated` / `monitor.changed` / `server.resource` / `server.resource.recovered`, and a `template` body (up to 8000 characters, `contentType` default `application/json`) with `{{placeholders}}`, validated on save. |
| Telegram | bot token + chat ID |
| PagerDuty | Events API v2 routing key (trigger on open, resolve on recovery) |
| Email | recipient address (sent via Cloudflare Email Service; without the `EMAIL` binding / `EMAIL_FROM`, only a masked recipient and the subject are logged) |

## Inbound alert sources

Prometheus Alertmanager, Grafana Alerting and custom JSON events can post to `POST /api/inbound/webhook/<source>/<token>`.
Create a project-scoped integration with `POST /api/inbound` and the `generic`, `alertmanager` or `grafana` source plus the
channels it may use; the token is returned once and stored only as a SHA-256 hash. Rotate it with
`POST /api/inbound/:id/rotate-token` or revoke it permanently with `POST /api/inbound/:id/revoke`. A token only works at
its own source path and for its own project, and payloads cannot choose channels. Requests are limited to 64 KiB and 100
alerts each, 60 requests per minute per token and 240 per minute per client address. External events create internal
automatic incidents (no monitor, uptime or public status page impact); replays are ignored and an older event cannot
reopen a resolved alert. They use the selected channels, routing policy, maintenance windows and delivery
log like monitor alerts, without reminders or escalation. An alert first seen during project-wide maintenance is sent on
its first repeat after the window. Revoking or deleting a source closes its open incidents without a recovery alert, and `GET /api/inbound/:id` shows current state and delivery results without credentials. Setup
and fixtures are at `/docs/inbound-alerts` and in `examples/inbound-alerts/`.

## Analytics (Plausible)

Off by default. Set these on the web Worker (`vars` in `apps/web/wrangler.jsonc`, or the process environment in Docker) and every page — landing, docs, app, status pages — starts reporting, no rebuild needed:

| Variable | Meaning |
|---|---|
| `PLAUSIBLE_DOMAIN` | the site to report to (`data-domain`; several may be comma-separated). Unset = no script is loaded. |
| `PLAUSIBLE_SRC` | where the script comes from. Defaults to `https://plausible.io/js/script.js`; for self-hosted Plausible use e.g. `https://stats.example.com/js/script.js`. |

Pages load `/ou-analytics.js`, which injects the Plausible script only when `PLAUSIBLE_DOMAIN` is set. If you turn it on, say so in your privacy page: the bundled `/privacy` text describes the hosted service at openuptime.app, so replace it with your own anyway.

## Language & theme

The app ships English and 简体中文 (switcher in the sidebar; stored in the `ou_lang` cookie, defaults to the browser language).
Light/dark is toggled from the same place. To add strings, wrap them with `t()` and add the translation to `apps/web/src/lib/zh.ts`.

## Upgrade notes

Behaviour that changed and can surprise an existing install. Run `pnpm db:migrate` (Docker applies migrations on start) before deploying.

- **Private targets are refused.** Monitors and alert webhooks that resolve to private, loopback or link-local addresses fail unless `ALLOW_PRIVATE_TARGETS=true`. Docker users who monitor services on their own network need that setting.
- **API abuse limits apply.** Ordinary request bodies over 256 KB are refused with HTTP 413 (monitor imports keep a 4 MB limit), and each authenticated session, API key or agent is limited to 300 reads (1,200 for a browser session) and 120 writes in five minutes.
- **Session revocation is immediate.** Sessions are checked in the database on every request rather than through a short-lived signed cookie cache.
- **Unsent email bodies stay out of logs.** Without an email binding or SMTP transport, logs contain only a masked recipient and the subject, not reset links or message bodies.
- **Credentials are masked for members.** Channel configs and monitor headers show `••••••••` to non-admins; owners and admins see the real values.
- **Stored request headers and bodies are protected.** Changing a monitor's target, method, headers or body while retaining a stored header value or body requires an owner or admin; members can replace all headers with their own values or remove them.
- **Authentication endpoints are rate limited** per client address and per email (HTTP 429). Behind a reverse proxy set `TRUST_PROXY=true`, otherwise every visitor shares one address.
- **Secrets are validated at start** in Docker: `BETTER_AUTH_SECRET` and `CRON_SECRET` must not be the `change-me…` placeholder and need at least 16 characters.
- **One automatic incident per monitor and kind.** Migration `0016` merges duplicate open incidents and adds a unique index.
- **iOS push (APNs):** `APNS_KEY` (the `.p8` contents; `\n` accepted), `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`; all four enable the `push` channel type and `push.apns` in `GET /api/config`. Devices register through `PUT /api/push/devices`. On Node the sender speaks HTTP/2 through `node:http2`; on Workers `fetch` does.
- **Browser push (Web Push):** `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (a P-256 pair, base64url; `node scripts/gen-vapid-keys.mjs` prints one), optional `VAPID_SUBJECT`; both keys enable the `browser` channel type (alerts to browsers; the `push` channel reaches phones only) and `push.web` / `push.webKey` in `GET /api/config`. Browsers register through `PUT /api/push/devices` with `platform: "web"` and a `PushSubscription` (`endpoint`, `keys`), and unsubscribe through `POST /api/push/devices/unsubscribe`.
- **Optional:** `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` (sign-up challenge) and `LEGAL_LINKS` (terms and privacy consent line on sign-up).

## Tests & CI

```bash
pnpm typecheck
pnpm --filter @openuptime/web test                                  # web unit tests (routes, i18n dictionary, redirect safety)
DATABASE_URL=postgres://… pnpm db:migrate                           # a disposable database
DATABASE_URL=postgres://… pnpm --filter @openuptime/db-pg test      # storage tests against that database
TEST_DATABASE_URL=postgres://…/empty_db pnpm --filter @openuptime/api test   # API + scheduler + OAuth/MCP end-to-end tests
```

The API tests that need a database are skipped when `TEST_DATABASE_URL` is unset; it must point at an **empty** database
because the OAuth/MCP end-to-end test applies the migrations itself. Its user needs the right to create databases: the
alert grouping test creates one of its own and drops it afterwards. In CI the workflow sets `OPENUPTIME_REQUIRE_TEST_DB=1`
(and `DATABASE_URL` for the db-pg suite), so a missing database URL fails the run instead of skipping it.

GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, the web build, migrations and the tests against a Postgres service.

## Migration history and concurrent schema PRs

Schema PRs must be merged one at a time. After another schema PR merges, rebase the remaining PR, preserve its schema changes, remove only its unapplied generated SQL/journal/snapshot additions, then run `pnpm db:generate` and `node scripts/gen-migrations.mjs`. Renaming a SQL file or editing a timestamp is insufficient: the snapshot `prevId` chain and timestamp order must follow the current base. Test both a fresh database and an upgrade from the previously deployed version.

Both migration entry points validate that the database's applied timestamps and SQL SHA-256 hashes form an exact prefix of the build's migrations, under the same transaction advisory lock. A divergent or newer history is an error, not a skipped migration. SQL identity is byte-exact, including line endings: do not edit or normalize previously applied SQL. Restore the matching historical files and regenerate only pending migrations; never bypass this error by deleting or manually marking migration history rows.

### Checking a database before deploying

`DATABASE_URL=… pnpm --filter @openuptime/db-pg exec node migrate-plain.mjs --check` runs `validateMigrationHistory` in a read-only transaction. It creates nothing and executes no migration SQL; it prints `would apply <tag>` for each pending migration and `history ok`, or fails with the divergence error. Run it against a copy or restore of production (or production itself with a read-only role) before a deploy. Because the check compares timestamps and SQL hashes in row order, historical rows that were applied out of order will fail it; fix that on a copy first, never by editing the history table on production.

### Transaction limits

`migrate-plain.mjs` and `migrate.ts` apply all pending migrations in one transaction. Consequently `CREATE INDEX CONCURRENTLY` (and other statements that cannot run in a transaction) is not supported, and an enum value added with `ALTER TYPE … ADD VALUE` cannot be used by a later migration in the same run. Ship such changes as separate deploys. Inside that transaction both entry points set `lock_timeout` to 30 seconds and `statement_timeout` to 300 seconds, so a migrator waiting on another one, or a stuck statement, fails instead of blocking every later start indefinitely; callers that start together can simply retry.

### 迁移历史与并行开发

含数据库变更的 PR 必须逐个合并。每合并一个，其余 PR 应更新到最新基线，保留 schema 修改，仅移除自己尚未部署的生成产物，再执行 `pnpm db:generate` 和 `node scripts/gen-migrations.mjs`。仅改文件编号或时间戳不够，snapshot 的 prevId 链和时间戳顺序必须衔接最新基线；同时验证空库安装与已部署版本升级。

两个迁移入口在同一事务锁下验证数据库历史的时间戳和 SQL SHA-256 是否为当前版本的精确前缀。分叉或数据库历史超前时明确报错，不能静默跳过。SQL 校验包含换行等字节，不能修改已部署的历史文件；应恢复匹配的历史文件并重新生成待部署迁移，不得通过删除或手工标记历史记录绕过错误。

### 部署前检查数据库

`DATABASE_URL=… pnpm --filter @openuptime/db-pg exec node migrate-plain.mjs --check` 在只读事务中运行 `validateMigrationHistory`，不创建任何对象，也不执行迁移 SQL；它会列出 `would apply <tag>` 和 `history ok`，或报告分叉错误。部署前请对生产库的副本（或使用只读角色连接生产库）运行。该检查按行顺序比较时间戳和 SQL 哈希，历史上乱序执行的记录会导致失败；请先在副本上排查，不要直接修改生产库的历史表。

### 事务限制

两个迁移入口都在同一个事务中执行所有待执行迁移，因此不支持 `CREATE INDEX CONCURRENTLY` 等不能在事务内运行的语句，同一次运行中也不能使用 `ALTER TYPE … ADD VALUE` 刚新增的枚举值。这类变更请拆成单独的部署。两个入口都会在事务内设置 `lock_timeout` 为 30 秒、`statement_timeout` 为 300 秒，等待另一场升级或卡住的语句会失败退出，而不是无限阻塞后续启动；同时启动的调用方重新尝试即可。

### Status distribution policies

Edition implementations may supply `Entitlements.statusPageAccess(page, request)` and `canNotifySubscriber(workspaceId, subscriber)`. The default has neither hook and keeps public behavior. The access hook runs before board/history cache reads on all slug routes, including feeds, badges and subscription creation. Denials return 404; exceptions do not allow access. Deployments with a policy bypass shared caches and use private/no-store responses even for publicly allowed pages. The server-rendered status page forwards the visitor's `cookie` and `authorization` headers and their host in `x-forwarded-host`; the request URL a policy sees is internal (`https://openuptime.internal/...`), so read the host from that header. If the policy itself fails, the page answers 503 `Unavailable` (private, no-store) rather than 404. Token confirmation/unsubscribe routes remain available; subscriber eligibility is rechecked before incident/update/maintenance emails and before spending quota.

These are extension interfaces, not a private-status product. A deployment adding access controls must handle identity/invitations, authorize subscriber email ownership, purge any already-cached public response when enabling the policy, and apply the same policy to its own custom-domain proxies.

The public MCP tools (`/api/mcp/public`, `?via=mcp`) send no credentials, so an access policy sees an anonymous request: a page it protects is refused to those tools unless the policy admits anonymous requests marked `via=mcp`.

Policy approvals must be the boolean `true`; truthy objects or strings are denied. Subscriber checks run in batches of at most eight, and the complete eligibility pass finishes before quota is spent or mail is sent. Automatic incident notification denials and policy failures produce skipped/failed alert-history entries; policy exceptions are logged only as fixed diagnostic categories, never their raw message.

### 状态分发策略

版本实现可以提供 `Entitlements.statusPageAccess(page, request)` 和 `canNotifySubscriber(workspaceId, subscriber)`。默认两者都不设置，保持公开行为。访问策略在所有 slug 路由（包括订阅源、徽章和创建订阅）读取看板或历史缓存之前执行；拒绝返回 404，异常不会放行。启用策略的部署绕过共享缓存，即使页面允许访问也使用 private/no-store。服务端渲染的状态页会转发访客的 `cookie` 和 `authorization` 请求头，以及访客访问的主机（`x-forwarded-host`）；策略看到的请求 URL 是内部地址（`https://openuptime.internal/...`），请从该请求头读取主机。策略本身出错时页面返回 503 `Unavailable`（private, no-store），而不是 404。确认和退订令牌路由仍可使用；发送事件、更新或维护邮件前，以及消耗额度前，会重新检查订阅者资格。

公开 MCP 工具（`/api/mcp/public`，`?via=mcp`）不携带任何凭据，访问策略看到的是匿名请求：除非策略放行带 `via=mcp` 的匿名请求，否则受策略保护的页面对这些工具一律拒绝。

这些只是扩展接口，不是私有状态页产品。增加访问控制的部署需要自行处理身份与邀请、验证订阅邮箱归属、启用策略时清除已缓存的公开响应，并对自己的自定义域名代理应用同一策略。

策略的批准值必须是布尔 `true`，真值对象或字符串一律视为拒绝。订阅者检查每批最多八个，全部资格检查完成后才消耗额度或发送邮件。事件自动通知被拒绝或策略出错时，告警历史会记录为跳过/失败；策略异常只记录固定类别的诊断信息，不记录原始消息。
### Alert routing policies

An edition may implement `Entitlements.allowAlertChannel(workspaceId, input)`. It receives one already-eligible channel ID, project, monitor, incident, event kind and the original delivery time. Return true to deliver or false to record a skipped delivery. A policy cannot add another channel or enable a disabled one. This applies to initial incident/recovery delivery and the existing reminder/escalation paths, after their normal eligibility rules (reminders remain push and browser notifications, plus opted-in email).

Policy exceptions retain a failed delivery and retry every two minutes without using up the normal three-attempt budget, so an outage of the policy does not fail alerts permanently; a delivery older than six hours is given up. The cause of a policy exception is written to the server log only. If a delivery row cannot be created at all there is nothing to retry: the alert is not sent, the loss is logged as `ALERT NOT SENT` and a failed row is recorded when the database allows it. Retries reevaluate pending decisions at the original delivery time and do not send while the policy is unavailable; once authorized, provider retries retain the original recipient without reevaluating routing. Routing failures use a generic reason without provider details. A routing failure is charged no email quota. Subscriber email and direct channel tests are separate. As with existing delivery, if the database cannot create a delivery row there is no durable retry; even the direct-send fallback still checks the policy.

The default has no policy. This is a general interface, not an on-call scheduler; an integration must validate membership/ownership and present empty or unavailable coverage to operators.

Ending a maintenance window and cancelling a series are idempotent: an already ended, missing, or out-of-scope resource is a successful no-op. Success does not imply a row was changed.

结束维护或取消系列是幂等操作：已结束、不存在或不在权限范围内的资源均不作修改并返回成功，成功响应不表示一定修改了记录。

### Domain registration expiry

Community `domain` monitors accept an explicit registered domain and `domainExpiryWarnDays` (1–365, default 30). Use a daily interval; intervals are bounded to one hour–one day. RDAP uses IANA bootstrap and registry expiration events, not registrar billing or website availability. Unknown registry dates fail explicitly; confirmed probe-side network faults are inconclusive and never cached or counted. Shared PostgreSQL cache fills serialize by key. Known dates expire after 26 hours but refresh when fewer than 24 hours remain, so effective reuse is about two hours and daily checks normally refetch; unknown registry results cache for fifteen minutes, bootstrap data for 24 hours. Expired entries are never reused as healthy. Calls require public HTTPS, refuse redirects, and cap bodies at 1 MiB. Domain incidents distinguish unknown, near-expiry and passed registration dates and recover after verified renewal. Public status projects unknown dates as unknown and expiry warnings as degraded, excludes registration checks from uptime percentages, and never uses them to suppress dependent service alerts.
