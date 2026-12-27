import { log } from "@openuptime/kit/logger";
import type { Database } from "@openuptime/repo";
import type { Tool } from "@openuptime/mcp-rest";
import type { Hono, MiddlewareHandler } from "hono";
import { unmetered, type Entitlements } from "./entitlements";
import type { AppEnv, Bindings } from "./env";

/**
 * One authenticated mutation the core is telling the edition about. Built after `requireOrg` has verified the
 * caller and the handler has succeeded, so `userId`/`workspaceId` name the verified actor — unlike
 * `requestMiddleware`, which runs before authentication and must not be treated as an audit store.
 */
export interface AuditEvent {
  kind: "mutation";
  method: string;
  /** The request path (no query string, which can carry tokens). */
  path: string;
  /** The handler's successful (2xx) response status. */
  status: number;
  userId: string | null;
  workspaceId: string | null;
  projectId: string | null;
  at: Date;
}

/**
 * The seam between this open-source core and a hosted edition. Everything a hosted build adds (plans, billing, usage
 * tables) plugs in through these hooks, so it lives in files of its own and never edits the core.
 */
export interface Edition {
  /** Reported by `GET /api/config` so clients can label the deployment. Absent means "community". */
  id?: string;
  /**
   * Allowances for a request or a scheduler run. Built from the database in hand because Workers open one per
   * request; an implementation keeps its state in tables, not in memory.
   */
  entitlements(ctx: { database: Database; env: Bindings }): Entitlements;
  /**
   * Optional request middleware, registered after per-request database/auth setup and CORS, and before every route.
   * Await next() to observe the final response and authenticated context when the route establishes one.
   * Await all database work before returning: request cleanup closes the connection after this middleware unwinds.
   * Runs for public/auth routes and nested MCP REST calls too. No authentication is implied at entry.
   * This is an extension seam, not an audit store or an atomic mutation/audit transaction.
   */
  requestMiddleware?: MiddlewareHandler<AppEnv>;
  /**
   * Periodic housekeeping, run after each scheduler tick (Workers cron, the Node server's tick, an external
   * `POST /internal/run-checks`). Awaited while the tick's database is still open; a failure is logged and does not
   * stop the tick, so an edition that needs a step to be atomic or retried must keep that state in its own tables
   * and claim work from them. How often this runs is the deployment's tick cadence; throttle inside by stored times.
   */
  periodic?(ctx: { database: Database; env: Bindings }): Promise<void>;
  /**
   * Audit sink for security-relevant mutations: called after `requireOrg` succeeds and the handler answers 2xx,
   * while the request database is still open. Awaited before the response returns, but not in the mutation's
   * transaction, so a sink that must never lose an event keeps its own outbox/retries. A failure is logged and
   * never fails the (already committed) mutation. Never receives bodies, headers or credentials.
   */
  audit?(ctx: { database: Database; env: Bindings }, event: AuditEvent): Promise<void>;
  /**
   * Extra routes. `app` is the root (public ones such as a payment webhook); `authed` sits under `/api` behind the
   * normal session / API key check.
   */
  mount?(routes: { app: Hono<AppEnv>; authed: Hono<AppEnv> }): void;
  /** Extra MCP tools, listed after the core ones. Each is a thin call into a REST route the edition mounts. */
  mcpTools?: Tool[];
  /**
   * Schema of the edition's own tables, applied by `/internal/migrate` after ours and at Node server startup.
   * Returns the tags applied.
   */
  migrate?(database: Database): Promise<string[]>;
}

/** Run an edition's periodic hook, isolating its failure from the scheduler tick that hosts it. */
export async function runPeriodic(edition: Edition, ctx: { database: Database; env: Bindings }): Promise<void> {
  try {
    await edition.periodic?.(ctx);
  } catch (e) {
    log.error("edition periodic work failed", { err: e });
  }
}

/** The open-source edition: nothing is counted and nothing is refused. */
export const community: Edition = {
  entitlements: () => unmetered,
  periodic: async () => {},
  audit: async () => {},
};
