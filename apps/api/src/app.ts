import type { Database, OpenDatabase, OpenDatabaseOptions } from "@openuptime/repo";
import { isLang } from "./mail-i18n";
import { pingAvailable } from "./ping";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { createAuth, currentSession, NATIVE_CALLBACK, signupDisabled, slugify, turnstile } from "./auth";
import { connectionString, databaseOptions, type AppEnv, type Bindings } from "./env";
import { lazy } from "./lazy";
import { mountMcp } from "./mcp-route";
import { apiBodyLimit, channelPreviewPost, credentialRateLimit, listedProjects, nonMutatingPost, rejectInAllProjects, requireOrg } from "./middleware";
import { alertLog, settings } from "./routes/alert-log";
import { channels } from "./routes/channels";
import { inbound, inboundWebhook, redactInboundPath } from "./routes/inbound";
import { push } from "./routes/push";
import { probes } from "./routes/probes";
import { probeJobs } from "./routes/probe-jobs";
import { incidents } from "./routes/incidents";
import { maintenance } from "./routes/maintenance";
import { monitors } from "./routes/monitors";
import { inventories } from "./routes/inventories";
import { monitorTemplates } from "./routes/monitor-templates";
import { projects } from "./routes/projects";
import { publicStatus, statusPages } from "./routes/status";
import { configureEmail, emailEnabled } from "./email";
import { apnsConfigured, configureApns } from "./apns";
import { configureWebPush, webPushConfigured, webPushPublicKey } from "./webpush";
import { configureNetGuard } from "./netguard";
import { DIRECTORY_PATH, directoryResponse } from "@openuptime/kit/webbotauth";
import { configureProbes } from "./probes";
import { allow, clientIp, safeEqual } from "./ratelimit";
import { community, runPeriodic, type Edition } from "./edition";
import { idempotency } from "./idempotency";
import { availableRegions, availableRegionsFor } from "./probes";
import { PROBE_TYPES } from "./regions";
import { runDueChecks } from "./scheduler";
import { acceptHeartbeat } from "./heartbeat";
import { agent, servers } from "./routes/servers";
import { currentRequestId, log, newRequestId, validRequestId, withRequestId } from "@openuptime/kit/logger";
import { renderMetrics, schedulerStatus } from "./metrics";

/** How long readiness waits for the database answer before it calls the database unreachable. */
const READY_TIMEOUT_MS = 2000;

const CSP_REPORT_MAX_BYTES = 8192;

/** The request body as text, or null once it passes `max` bytes (the rest is never read). */
export async function readCapped(req: Request, max: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(all);
}

export function createApp(openDatabase: OpenDatabase, options: { edition?: Edition; resolveDatabase?: (env: Bindings, opts: OpenDatabaseOptions) => Database } = {}) {
  const edition = options.edition ?? community;
  const app = new Hono<AppEnv>();

  // Outermost: every request gets an id (a validated incoming one, else a fresh one), echoed back as
  // `x-request-id` and carried by every structured log line this request causes, so an error can be followed
  // from the response to the log. The header is set before downstream handlers run, so error and preflight
  // responses carry it too.
  app.use("*", async (c, next) => {
    // Nested internal calls (MCP tools call the REST routes in-process) inherit the ambient id when they bring none.
    const requestId = validRequestId(c.req.header("x-request-id")) ?? currentRequestId() ?? newRequestId();
    c.set("requestId", requestId);
    c.set("log", log.child({ requestId }));
    c.header("x-request-id", requestId);
    await withRequestId(requestId, next);
  });

  // Web Bot Auth key directory: needs no database, so it is answered before one is opened
  app.get(DIRECTORY_PATH, async (c) => {
    configureNetGuard(c.env);
    return (await directoryResponse(new URL(c.req.url).host)) ?? c.notFound();
  });

  // CSP violation reports from the report-only policy the web pages carry. Machine traffic that needs no database,
  // so it is answered before one is opened. Never stores or logs query strings: page URLs can carry tokens
  // (password reset, OAuth), and non-http(s) blocked URIs are logged as their scheme only.
  app.post("/api/csp-report", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > CSP_REPORT_MAX_BYTES) return c.json({ error: "Report too large" }, 413);
    // a chunked body carries no length: read it under the same cap instead of buffering whatever arrives
    const text = await readCapped(c.req.raw, CSP_REPORT_MAX_BYTES);
    if (text === null) return c.json({ error: "Report too large" }, 413);
    let body: { "csp-report"?: Record<string, unknown> } | null = null;
    try { body = JSON.parse(text); } catch { /* malformed reports are dropped */ }
    const report = body?.["csp-report"];
    if (!report) return c.body(null, 204);
    const safe = (u: unknown) => {
      if (typeof u !== "string" || !u) return "";
      try {
        const x = new URL(u);
        if (x.protocol !== "http:" && x.protocol !== "https:") return x.protocol;
        return `${x.host}${x.pathname}`.slice(0, 120);
      } catch {
        return u.replace(/\?.*$/, "").slice(0, 120);
      }
    };
    // reports are attacker-controlled text: keep control characters out of the log line
    const clean = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, " ");
    console.log(clean(`csp-report: ${String(report["violated-directive"] ?? "?").slice(0, 60)} on ${safe(report["document-uri"])} blocked ${safe(report["blocked-uri"]) || "(inline)"}`));
    return c.body(null, 204);
  });

  // the database and auth are created per request: required on Workers (no cross-request I/O objects).
  app.use("*", async (c, next) => {
    configureEmail(c.env);
    configureNetGuard(c.env);
    configureProbes(c.env);
    configureApns(c.env);
    configureWebPush(c.env);
    const opts = databaseOptions(c.env, 1);
    const database = options.resolveDatabase ? options.resolveDatabase(c.env, opts) : openDatabase(connectionString(c.env), opts);
    c.set("repo", database.repo);
    c.set("database", database);
    // most requests (heartbeats, public status pages, API keys) never touch the session library: build it on first use
    c.set("auth", lazy(() => createAuth(database, c.env)));
    c.set("entitlements", edition.entitlements({ database, env: c.env }));
    try {
      await next();
    } finally {
      const close = database.close(1);
      try {
        c.executionCtx.waitUntil(close); // Workers
      } catch {
        await close; // Node has no ExecutionContext
      }
    }
  });

  const privateCors = cors({
    origin: (origin, c) => (origin === c.env.WEB_ORIGIN ? origin : null),
    credentials: true,
    allowHeaders: ["content-type", "authorization", "x-api-key", "x-project-id", "x-workspace-id", "x-captcha-response", "idempotency-key", "mcp-protocol-version", "mcp-session-id"],
    exposeHeaders: ["idempotency-replayed"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });
  // status summaries and badges are public reads meant to be embedded on any site
  const publicCors = cors({ origin: "*", allowMethods: ["GET", "OPTIONS"], maxAge: 86400 });
  app.use("/api/*", (c, next) => (c.req.path.startsWith("/api/public/status/") && c.req.method !== "POST" ? publicCors(c, next) : privateCors(c, next)));

  // discovery documents are public and read by browser-based agent clients too
  app.use("/.well-known/*", cors({ origin: "*", allowMethods: ["GET"] }));

  // ordinary JSON bodies are small; imports carry their own larger route limit. Register after CORS so the 413 carries
  // CORS headers, and before edition hooks, auth handlers and MCP transport so none of them parses an unbounded body.
  app.use("*", apiBodyLimit);

  // Register after CORS and before the routes (auth and MCP included), so a response or exception from the hook still
  // carries CORS headers. CORS answers preflights itself, so they never reach the hook. Request cleanup remains the
  // outermost middleware. The hook also sees /live, /ready, /health and /internal/* requests.
  if (edition.requestMiddleware) app.use("*", edition.requestMiddleware);

  // Liveness is process-only: it answers even with the database down, so an orchestrator does not restart a
  // process whose dependency is gone.
  app.get("/live", (c) => c.json({ ok: true }));
  app.get("/api/live", (c) => c.json({ ok: true }));
  // Readiness needs the database (a `select 1` bounded by READY_TIMEOUT_MS) and, where this process runs the
  // scheduler loop itself, a fresh scheduler tick. `/health` keeps its old process-only answer: public uptime
  // monitors poll it, and each of their requests must not cost a database round trip.
  const readiness = async (c: Context<AppEnv>) => {
    const scheduler = schedulerStatus();
    let databaseOk = true;
    let dbError: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const query = c.get("database").query("select 1 as ok");
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("database query timed out")), READY_TIMEOUT_MS); });
      await Promise.race([query, timeout]);
    } catch (e) {
      databaseOk = false;
      dbError = e;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const body = { ok: databaseOk && !scheduler.stale, database: databaseOk, scheduler: { lastTickAt: scheduler.lastTickAt, ageMs: scheduler.ageMs, stale: scheduler.stale } };
    if (!body.ok) {
      log.warn("readiness check failed", { databaseOk, schedulerStale: scheduler.stale, ...(dbError ? { err: dbError } : {}) });
      return c.json(body, 503);
    }
    return c.json(body);
  };
  app.get("/ready", readiness);
  app.get("/api/ready", readiness);
  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/api/health", (c) => c.json({ ok: true }));
  const authInfo = (env: AppEnv["Bindings"]) => ({
    github: !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    signup: !signupDisabled(env),
    turnstileSiteKey: turnstile(env)?.siteKey ?? null,
    legal: env.LEGAL_LINKS === "true",
  });
  app.get("/api/auth-providers", (c) => c.json(authInfo(c.env)));
  // what this deployment can do, for clients that must adapt before anyone has signed in (the mobile app). Clients
  // read capabilities, never the edition name, so a hosted build only changes the values here.
  app.get("/api/config", (c) =>
    c.json({
      apiVersion: 1,
      edition: edition.id ?? "community",
      auth: { emailPassword: true, ...authInfo(c.env), emailDelivery: emailEnabled(), nativeHandoff: true },
      features: { multiRegion: availableRegions().length > 2, statusPages: true },
      push: { apns: apnsConfigured(), web: webPushConfigured(), webKey: webPushPublicKey() },
    }),
  );
  // password guessing, sign-up floods and mail bombing: the library's own limiter is per isolate on Workers, so the
  // endpoints that matter are counted in the database. A client address is used when it can be told; the email address
  // in the body always counts, so one account cannot be hammered from many addresses either.
  const AUTH_LIMITS: Record<string, { limit: number; windowSec: number; perEmail?: number }> = {
    "/api/auth/sign-in/email": { limit: 30, windowSec: 600, perEmail: 15 },
    "/api/auth/sign-up/email": { limit: 10, windowSec: 3600 },
    "/api/auth/two-factor/verify-totp": { limit: 30, windowSec: 600 },
    "/api/auth/two-factor/verify-backup-code": { limit: 30, windowSec: 600 },
    "/api/auth/request-password-reset": { limit: 5, windowSec: 3600, perEmail: 3 },
    "/api/auth/forget-password": { limit: 5, windowSec: 3600, perEmail: 3 },
    "/api/auth/reset-password": { limit: 20, windowSec: 3600 },
    "/api/auth/one-time-token/verify": { limit: 30, windowSec: 600 },
    "/api/auth/passkey/verify-authentication": { limit: 30, windowSec: 600 },
    "/api/auth/unlink-account": { limit: 20, windowSec: 600 },
    "/api/auth/send-verification-email": { limit: 5, windowSec: 3600, perEmail: 3 },
  };
  app.post("/api/auth/*", async (c, next) => {
    const rule = AUTH_LIMITS[c.req.path.replace(/\/+$/, "")];
    if (rule) {
      const repo = c.get("repo");
      const ip = clientIp(c);
      let ok = !ip || (await allow(repo, `auth:ip:${ip}:${c.req.path}`, rule.limit, rule.windowSec));
      if (ok && rule.perEmail) {
        const email = ((await c.req.raw.clone().json().catch(() => null)) as { email?: unknown } | null)?.email;
        if (typeof email === "string" && email) ok = await allow(repo, `auth:mail:${email.trim().toLowerCase()}:${c.req.path}`, rule.perEmail, rule.windowSec);
      }
      if (!ok) return c.json({ error: "Too many attempts, try again later" }, 429);
    }
    await next();
  });
  // Start of the native GitHub sign-in. The OAuth state lives in a cookie of whichever browser starts the flow, so the
  // app must not start it with its own HTTP client: it opens this URL inside ASWebAuthenticationSession, which is
  // redirected to GitHub with the state cookie set, and back through the callback to openuptime://auth?token=...
  app.get("/api/auth/native/github", async (c) => {
    if (!(c.env.GITHUB_CLIENT_ID && c.env.GITHUB_CLIENT_SECRET)) return c.json({ error: "GitHub sign-in is not configured" }, 404);
    const ip = clientIp(c);
    if (ip && !(await allow(c.get("repo"), `auth:ip:${ip}:/api/auth/native/github`, 30, 600))) return c.json({ error: "Too many attempts, try again later" }, 429);
    const res = await c.get("auth").api.signInSocial({ body: { provider: "github", callbackURL: NATIVE_CALLBACK, errorCallbackURL: NATIVE_CALLBACK, disableRedirect: true }, headers: c.req.raw.headers, asResponse: true });
    const url = ((await res.json().catch(() => null)) as { url?: string } | null)?.url;
    if (!res.ok || !url) return c.json({ error: "Could not start GitHub sign-in" }, 502);
    const headers = new Headers({ location: url, "cache-control": "no-store" });
    for (const cookie of res.headers.getSetCookie()) headers.append("set-cookie", cookie);
    return new Response(null, { status: 302, headers });
  });
  app.on(["GET", "POST"], "/api/auth/*", (c) => c.get("auth").handler(c.req.raw));

  // public
  app.route("/api/public/status", publicStatus);
  app.on(["GET", "POST"], "/api/heartbeat/:token", async (c) => {
    const repo = c.get("repo");
    // a flood of pings (or guesses at a token) is refused before any lookup. The limits sit well above any real cadence
    // (a job pinging every few seconds, or sending start and finish pings, from a host that runs many jobs), so a
    // healthy monitor is never refused; the address is checked first so guesses do not each leave a token row.
    // the token is hashed into the limit key, so the limit table never holds a usable token of its own.
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(c.req.param("token"))))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const ip = clientIp(c);
    if ((ip && !(await allow(repo, `hbip:${ip}`, 1200, 60))) || !(await allow(repo, `hb:${digest}`, 300, 600))) {
      return c.json({ error: "Too many heartbeat pings, try again later" }, 429);
    }
    const m = await repo.monitorByHeartbeatToken(c.req.param("token"));
    if (!m) return c.json({ error: "Unknown token" }, 404);
    // a paused monitor stays paused: the ping is acknowledged but changes nothing
    if (!(await acceptHeartbeat(repo, m, c.get("entitlements")))) return c.json({ ok: true, paused: true });
    return c.json({ ok: true });
  });

  // external alert sources post here with one project-scoped, source-bound credential
  app.route("/api/inbound/webhook", inboundWebhook);

  // server agents report here with their project's install key; it can do nothing else
  app.route("/api/agent", agent);

  // enrolled outbound probes poll here with their project's probe token; inbound connections are never needed
  app.route("/api/probe", probeJobs);

  // Prometheus text exposition of the in-process funnel counters (docs/reference.md): gated like the other
  // internal routes, because counts and probe regions are operational detail, not public information.
  app.get("/internal/metrics", (c) => {
    if (!c.env.CRON_SECRET || !safeEqual(c.req.header("x-cron-secret"), c.env.CRON_SECRET)) return c.json({ error: "Forbidden" }, 403);
    return c.text(renderMetrics(), 200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
  });

  // trigger checks from an external scheduler when Workers Cron is not available
  app.post("/internal/run-checks", async (c) => {
    if (!c.env.CRON_SECRET || !safeEqual(c.req.header("x-cron-secret"), c.env.CRON_SECRET)) return c.json({ error: "Forbidden" }, 403);
    const checked = await runDueChecks(c.get("repo"), c.env.CHECK_QUEUE, c.get("entitlements"));
    await runPeriodic(edition, { database: c.get("database"), env: c.env });
    return c.json({ checked });
  });

  // applies pending migrations over HTTP, for deployments that cannot run `pnpm db:migrate` from a shell
  app.post("/internal/migrate", async (c) => {
    if (!c.env.CRON_SECRET || !safeEqual(c.req.header("x-cron-secret"), c.env.CRON_SECRET)) return c.json({ error: "Forbidden" }, 403);
    const database = c.get("database");
    return c.json({ applied: [...(await database.migrate()), ...((await edition.migrate?.(database)) ?? [])] });
  });

  mountMcp(app, edition.mcpTools);

  // the authorization screen's picker: the signed-in user's workspaces with their projects (before any workspace is active)
  app.get("/api/oauth/picker", async (c) => {
    const session = await currentSession(c.get("auth"), c.req.raw.headers);
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const repo = c.get("repo");
    const spaces = await repo.workspacesOf(session.user.id);
    const active = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
    return c.json({
      active: active && spaces.some((w) => w.id === active) ? active : (spaces[0]?.id ?? null),
      workspaces: await Promise.all(spaces.map(async (w) => ({ ...w, projects: (await repo.listProjects(w.id, null)).map((p) => ({ id: p.id, name: p.name })) }))),
    });
  });

  // authenticated
  const authed = new Hono<AppEnv>();
  authed.use("*", requireOrg);
  authed.use("*", credentialRateLimit);
  // routes that act on the active project: in the "All projects" view only their reads work (channels are workspace-wide and are guarded in their own route)
  for (const path of ["/monitors", "/incidents", "/alert-log", "/maintenance", "/status-pages", "/servers", "/probes"]) authed.use(`${path}/*`, rejectInAllProjects);
  // a creation carrying an Idempotency-Key replays its first response instead of creating a second record
  authed.use("*", idempotency);
  // the edition's audit sink sees only authenticated mutations that succeeded (a replayed create is not one, so
  // this sits inside the idempotency middleware); its failure is logged, never turning a committed mutation into an error
  if (edition.audit) {
    authed.use("*", async (c, next) => {
      await next();
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method) || nonMutatingPost(c.req.method, c.req.path) || channelPreviewPost(c.req.method, c.req.path)) return;
      const status = c.res.status;
      if (status < 200 || status >= 300) return;
      const principal = c.get("requestPrincipal");
      try {
        await edition.audit?.({ database: c.get("database"), env: c.env }, {
          kind: "mutation", method: c.req.method, path: c.req.path, status,
          userId: principal?.userId ?? null, workspaceId: principal?.orgId ?? null, projectId: principal?.projectId ?? null, at: new Date(),
        });
      } catch (e) {
        log.error("edition audit failed", { err: e });
      }
    });
  }
  authed.route("/projects", projects);
  // inventories live under /monitors/inventories and must match before /monitors/:id
  authed.route("/monitors/inventories", inventories);
  authed.route("/monitors", monitors);
  authed.route("/monitor-templates", monitorTemplates);
  authed.route("/incidents", incidents);
  authed.route("/channels", channels);
  authed.route("/inbound", inbound);
  authed.route("/push", push);
  authed.route("/alert-log", alertLog);
  authed.route("/settings", settings);
  authed.route("/maintenance", maintenance);
  authed.route("/status-pages", statusPages);
  authed.route("/servers", servers);
  authed.route("/probes", probes);
  // what this credential may reach: a session sees every workspace of the user, a key or an agent only what it was given
  authed.get("/workspaces", async (c) => {
    const repo = c.get("repo");
    const granted = c.get("workspaceGrant");
    let spaces = await repo.workspacesOf(c.get("userId"));
    if (granted instanceof Map) spaces = spaces.filter((w) => granted.has(w.id));
    const workspaces = await Promise.all(
      spaces.map(async (w) => ({
        id: w.id,
        name: w.name,
        projects: (await repo.listProjects(w.id, granted instanceof Map ? (granted.get(w.id) ?? null) : null)).map((p) => ({ id: p.id, name: p.name })),
      })),
    );
    return c.json({ current: { workspace: c.get("orgId"), project: c.get("projectId") }, workspaces });
  });
  // a new workspace (with its first project): for sessions and for agents authorized for every workspace, never for
  // keys or agents that were given specific workspaces
  authed.post("/workspaces", async (c) => {
    const granted = c.get("workspaceGrant");
    if (granted !== null && granted !== "all") return c.json({ error: "This API key or authorization is limited to specific workspaces" }, 403);
    const name = String(((await c.req.json().catch(() => null)) as { name?: unknown } | null)?.name ?? "").trim();
    if (!name || name.length > 60) return c.json({ error: "name must be 1 to 60 characters" }, 400);
    const repo = c.get("repo");
    const userId = c.get("userId");
    if ((await repo.ownedWorkspaces(userId)).length >= 10) return c.json({ error: "You can own at most 10 workspaces" }, 400);
    const id = crypto.randomUUID();
    await repo.createPersonalWorkspace({ id, name, slug: slugify(name), ownerId: userId });
    return c.json({ id, name, projects: (await repo.listProjects(id, null)).map((p) => ({ id: p.id, name: p.name })) }, 201);
  });
  authed.get("/me", async (c) => {
    const repo = c.get("repo");
    const [organization, user] = await Promise.all([repo.organization(c.get("orgId")), repo.userProfile(c.get("userId"))]);
    return c.json({ userId: c.get("userId"), user, organization, projectId: c.get("projectId") });
  });
  // everything we hold about this user (GDPR export); workspace contents only for workspaces they own or administer
  // interactive sessions only: an API key or agent token (even a project-limited one) never gets the whole account
  authed.get("/me/export", async (c) => {
    if (c.get("workspaceGrant") !== null) return c.json({ error: "Account export needs a signed-in session, not an API key or agent authorization" }, 403);
    c.header("content-disposition", 'attachment; filename="openuptime-account-export.json"');
    return c.json({ exportedAt: new Date().toISOString(), ...(await c.get("repo").exportAccount(c.get("userId"))) });
  });
  // preferred language for emails sent to this user
  authed.patch("/me/locale", async (c) => {
    if (c.get("workspaceGrant") !== null) return c.json({ error: "This needs a signed-in session, not an API key or agent authorization" }, 403);
    const body = (await c.req.json().catch(() => null)) as { locale?: unknown } | null;
    if (!isLang(body?.locale)) return c.json({ error: "Unsupported language" }, 400);
    await c.get("repo").setUserLocale(c.get("userId"), body.locale);
    return c.json({ locale: body.locale });
  });
  // plan, allowances and usage of the active workspace; `metered: false` when this deployment has no plans or limits
  authed.get("/usage", async (c) => {
    const e = c.get("entitlements");
    const orgId = c.get("orgId");
    const repo = c.get("repo");
    const [credits, emails, plan, activeMonitors, servers] = await Promise.all([e.creditBalance(orgId), e.emailBalance(orgId), e.plan(orgId), repo.activeMonitorCount(orgId), repo.serverCount(orgId)]);
    if (!credits && !emails && !plan) return c.json({ metered: false });
    return c.json({ metered: true, ...credits, credits, emails, plan, activeMonitors, servers });
  });
  // where checks can run from on this deployment, and how many of those one monitor may use under the workspace's plan (null: no limit)
  authed.get("/regions", async (c) => {
    const plan = await c.get("entitlements").plan(c.get("orgId"));
    const regions = await availableRegionsFor(c.get("repo"), c.get("orgId"), await listedProjects(c));
    // ping: whether this deployment itself can send ICMP, so the form offers ping monitors only where they can run
    return c.json({ regions, types: PROBE_TYPES, maxPerMonitor: plan?.maxRegions ?? null, ping: await pingAvailable() });
  });
  // sidebar badges: one round trip, four counts
  authed.get("/counts", async (c) => {
    const repo = c.get("repo");
    const counts = await repo.counts(c.get("orgId"), c.get("projectId"));
    if (!c.get("allProjects")) return c.json(counts);
    // the all-projects view: the two badges that have a merged list add up over every project the caller may see
    const overview = await repo.projectOverview(c.get("orgId"), c.get("projectScope"));
    return c.json({ ...counts, monitors: overview.reduce((n, p) => n + p.monitors, 0), incidents: overview.reduce((n, p) => n + p.openIncidents, 0) });
  });
  edition.mount?.({ app, authed });
  app.route("/api", authed);

  app.onError((err, c) => {
    // The log line carries the request id (ambient context and the response header agree), the method and path;
    // the response itself never carries internals beyond the client's own HTTPException message.
    const fields = { err, method: c.req.method, path: redactInboundPath(c.req.path) };
    const requestLog = c.get("log") ?? log;
    if (err instanceof HTTPException) {
      if (err.status >= 500) requestLog.error("request failed", fields);
      return c.json({ error: err.message }, err.status);
    }
    requestLog.error("request failed", fields);
    return c.json({ error: "Internal error" }, 500);
  });
  return app;
}

export type AppType = ReturnType<typeof createApp>;
