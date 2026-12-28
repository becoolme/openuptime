import type { OpenDatabaseOptions } from "@openuptime/repo";
import { openDatabase as openPostgres } from "@openuptime/db-pg";
import { openDatabase as openD1 } from "@openuptime/db-d1";
import { connectionString, type Bindings } from "./env";
import type { Edition } from "./edition";

/** One selection for fetch, scheduled and queue invocations; never fall back to a different database on errors. */
export function openWorkerDatabase(env: Bindings, opts: OpenDatabaseOptions, edition?: Edition) {
  if (env.DATABASE_PROVIDER === "d1") {
    if (!env.DB) throw new Error("DATABASE_PROVIDER=d1 requires the DB binding");
    if (edition?.id && edition.id !== "community") throw new Error("The hosted edition requires PostgreSQL");
    return openD1(env.DB);
  }
  return openPostgres(connectionString(env), opts);
}
