import type { Database, Repo, Scope, OpenDatabaseOptions } from "@openuptime/repo";
import type { Logger } from "@openuptime/kit/logger";
import type { createAuth } from "./auth";
import type { Entitlements } from "./entitlements";
import type { CheckQueue } from "./scheduler";

export type Bindings = {
  /** Deployment storage choice; omitted keeps the existing PostgreSQL backend. */
  DATABASE_PROVIDER?: "postgres" | "d1";
  /** Cloudflare D1 binding; required only when DATABASE_PROVIDER=d1. */
  DB?: D1Database;
  /** Cloudflare Hyperdrive binding (production). */
  HYPERDRIVE?: { connectionString: string };
  /** Direct connection string (local dev / non-Cloudflare). */
  DATABASE_URL?: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  /** Origin of the Astro app, allowed for CORS + cookies. */
  WEB_ORIGIN: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Cloudflare Queue the cron fans checks out to. Unset locally: checks then run inline. */
  CHECK_QUEUE?: CheckQueue;
  /** Cloudflare Email Service `send_email` binding. Unset (local dev): only a masked recipient and the subject are logged. */
  EMAIL?: { send(msg: { from: string | { email: string; name: string }; to: string; subject: string; html?: string; text?: string; headers?: Record<string, string> }): Promise<{ messageId?: string }> };
  /** Sender address on a domain onboarded to Email Sending, e.g. "alerts@example.com". */
  EMAIL_FROM?: string;
  /** "true" writes whole emails, links included, to the log while no mail transport is configured. For local development only. */
  EMAIL_LOG_BODY?: string;
  /** Node/Docker only: SMTP connection URL, e.g. smtps://user:pass@smtp.example.com. With EMAIL_FROM it enables outgoing mail. */
  SMTP_URL?: string;
  /** Alternative to SMTP_URL: host, port (default 587, or 465 with SMTP_SECURE=true), SMTP_USER/SMTP_PASS. */
  /** Shortcut for Resend: sends through smtp.resend.com:465 with this API key (also set EMAIL_FROM on a verified domain). */
  RESEND_API_KEY?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_SECURE?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  /** "true" closes registration: new accounts can only be created by someone with a pending invitation. */
  DISABLE_SIGNUP?: string;
  /** Cloudflare Turnstile: with both keys set, email sign-up shows the widget and the API verifies the token. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** "true" makes sign-up show "you agree to the Terms and Privacy Policy" (the bundled pages describe the hosted service, so off by default). */
  LEGAL_LINKS?: string;
  /** "true" when exactly one reverse proxy sits in front (Docker/Node): its x-forwarded-for is then trusted for rate limits. */
  TRUST_PROXY?: string;
  /** Days a team invitation stays valid. Default 7. */
  INVITE_TTL_DAYS?: string;
  /** "true" lets monitors and alert webhooks target private, loopback and link-local addresses (default: refused). */
  ALLOW_PRIVATE_TARGETS?: string;
  /** http(s)://[user:pass@]host:port of a proxy that HTTP checks and webhook alerts go through (Node/Docker only). Default: direct. */
  OUTBOUND_PROXY?: string;
  /** User-Agent of HTTP checks. Default: OpenUptime/0.1 (+https://github.com/becoolme/openuptime). */
  CHECK_USER_AGENT?: string;
  /** Ed25519 private key (JWK, JSON) that signs HTTP checks with Web Bot Auth, so bot filters can verify them. Needs CHECK_SIGNATURE_AGENT. Unset: checks are not signed. */
  CHECK_SIGNING_KEY?: string;
  /** https origin that serves this deployment's key directory (/.well-known/http-message-signatures-directory), e.g. https://status.example.com. */
  CHECK_SIGNATURE_AGENT?: string;
  /** Comma-separated URLs a failed network-level check fetches to tell "the target is down" from "this machine is offline". Unset: three well-known public URLs; empty: no self-check. */
  SELFCHECK_URLS?: string;
  /** Shared secret that lets an external cron hit POST /internal/run-checks. */
  CRON_SECRET?: string;
  /**
   * Remote check regions: JSON object of region id to a probe URL, `{"url", "name", "private"}`, or a list /
   * `instances` of several probe URLs, e.g. {"us-east":"https://probe.example.app/api/probe/us-east"}.
   * Unset: monitors can only run from `auto`.
   */
  PROBE_REGIONS?: string;
  /** Secret the probes in PROBE_REGIONS verify requests with (required for those regions to be usable). */
  PROBE_SECRET?: string;
  /**
   * iOS push notifications (APNs). All four must be set: the APNs Auth Key (.p8 file contents; literal `\n` is accepted),
   * its key id, the Apple team id and the app's bundle id.
   */
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_BUNDLE_ID?: string;
  /**
   * Browser push notifications (Web Push). Both keys must be set: a VAPID P-256 key pair as base64url (public key
   * uncompressed, 65 bytes; private key 32 bytes). `node scripts/gen-vapid-keys.mjs` prints a pair. VAPID_SUBJECT is a
   * `mailto:` or https URL the push services can reach you at; it defaults to APP_URL.
   */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
};

export type Auth = ReturnType<typeof createAuth>;

/** Verified credential metadata only: never contains a token, API-key value, cookie or session secret. */
export type RequestIdentity = { kind: "session"; sessionId: string } | { kind: "api-key"; credentialId: string } | { kind: "oauth"; clientId: string };
export type RequestPrincipal = Readonly<RequestIdentity & {
  userId: string;
  orgId: string;
  /** Selected project, or the middleware's fallback in the all-projects view. */
  projectId: string;
  allProjects: boolean;
  /** Effective allowed project IDs for this workspace, null for unrestricted membership. */
  projectScope: readonly string[] | null;
}>;

export type Variables = {
  /** Validated incoming `x-request-id`, or a generated one; echoed on the response and carried by every log line. */
  requestId: string;
  /** The structured logger bound to this request (its lines carry `requestId`). */
  log: Logger;
  /** Present only after requireOrg has successfully verified identity, membership and selected project access. */
  requestPrincipal?: RequestPrincipal;
  statusResponsePrivate?: boolean;
  repo: Repo;
  database: Database;
  auth: Auth;
  /** Usage allowance of workspaces: unmetered unless the hosted edition passes its own. */
  entitlements: Entitlements;
  userId: string;
  orgId: string;
  /** Active project inside the workspace (cookie `ou_project` / header `x-project-id`, else the oldest). */
  projectId: string;
  /**
   * The request asked for the "All projects" view (cookie `ou_project=all` / header `x-project-id: all`). `projectId` is
   * then only the fallback project; the monitor and incident lists read every project the caller may see, and writes
   * to project-scoped routes are refused (see rejectInAllProjects).
   */
  allProjects: boolean;
  /** Set for API keys limited to some projects: the only project ids this request may touch (null = no limit). */
  projectScope: Scope;
  /**
   * Workspaces a key or an OAuth grant may switch between with `x-workspace-id`, each with its project limit
   * (null = no limit); "all" = any workspace the user belongs to. null for a signed-in session.
   */
  workspaceGrant: null | "all" | Map<string, string[] | null>;
};

export type AppEnv = { Bindings: Bindings; Variables: Variables };

export function connectionString(env: Bindings): string {
  if (env.DATABASE_PROVIDER && env.DATABASE_PROVIDER !== "postgres") {
    throw new Error(env.DATABASE_PROVIDER === "d1" ? "D1 requires a Cloudflare Workers DB binding; Node and Docker use PostgreSQL" : "Unknown DATABASE_PROVIDER");
  }
  const cs = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!cs) throw new Error("No database configured: bind HYPERDRIVE or set DATABASE_URL");
  return cs;
}

/** Named statements are for Hyperdrive, which requires them; a plain DATABASE_URL may lead to a pgbouncer without them. */
export const databaseOptions = (env: Bindings, max: number): OpenDatabaseOptions => ({ max, prepare: Boolean(env.HYPERDRIVE?.connectionString) });
