import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

type UnsafeOptions = { prepare?: boolean; simple?: boolean };
type Query = (text: string, params?: unknown[], options?: UnsafeOptions) => unknown;

/**
 * Drizzle sends every query that has no explicit name with `prepare: false`, whatever the client's own option says,
 * so the option alone changes nothing. This view of the client turns the named form on for each query that has
 * parameters, including those inside transactions and savepoints. Text without parameters keeps the simple protocol.
 */
function withNamedStatements<T extends object>(sql: T): T {
  return new Proxy(sql, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key === "unsafe") {
        return (text: string, params?: unknown[], options?: UnsafeOptions) =>
          (value as Query).call(target, text, params ?? [], params?.length ? { ...options, prepare: true } : options);
      }
      // both take an optional first string, then the callback that receives the transaction's own client
      if (key === "begin" || key === "savepoint") {
        return (...args: unknown[]) =>
          value.apply(target, args.map((arg) => (typeof arg === "function" ? (tx: object) => arg(withNamedStatements(tx)) : arg)));
      }
      return value;
    },
  });
}

/**
 * Works on Cloudflare Workers (pass the Hyperdrive connection string) and in Node.
 * `prepare` is off by default because a pgbouncer in front of a self-hosted database may not support named statements.
 * Hyperdrive needs it on: without names it cannot tell when a query is over and keeps the database connection
 * reserved, until new requests find none free (developers.cloudflare.com/hyperdrive/observability/troubleshooting).
 * `fetch_types: false` skips a pg_type lookup that would cost one extra round trip on every new connection (one per
 * request on Workers).
 * One client per request on Workers — Hyperdrive does the real pooling.
 * The application name marks the app's own sessions, the only ones the scheduler may end when they are stuck.
 */
export function createDb(connectionString: string, opts: { max?: number; applicationName?: string; prepare?: boolean } = {}) {
  const prepare = opts.prepare ?? false;
  const sql = postgres(connectionString, {
    prepare, fetch_types: false, max: opts.max ?? 5, connection: { application_name: opts.applicationName ?? "openuptime" },
  });
  const client = prepare ? withNamedStatements(sql) : sql;
  return Object.assign(drizzle(client, { schema }), { $client: client });
}
export type Db = ReturnType<typeof createDb>;

/** Query surface shared by a root Drizzle database and its transaction-bound executor. */
export type DbExecutor = Omit<Db, "$client">;
