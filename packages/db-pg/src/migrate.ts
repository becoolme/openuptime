import { createHash } from "node:crypto";
import type { Db } from "./client";
import { validateMigrationHistory } from "./migration-history.mjs";
import { splitMigrationSql } from "./migration-sql.mjs";
import { MIGRATIONS } from "./migrations.generated";

/** How long a migrator waits for the advisory lock before giving up, so the caller can retry. */
export const MIGRATION_LOCK_TIMEOUT = "30s";
/** How long one migration statement may run before Postgres cancels it: a stuck statement must not hold the lock forever. */
export const MIGRATION_STATEMENT_TIMEOUT = "300s";

/**
 * Applies the embedded drizzle migrations, using the same bookkeeping table as `migrate-plain.mjs`
 * (and no CREATE SCHEMA, so it works for hosted Postgres users without database-level CREATE).
 * Idempotent: already-applied migrations are skipped. Runs in one transaction behind an advisory lock, so instances that
 * start at the same time (or a second /internal/migrate call) wait for each other instead of colliding. The lock wait and
 * each statement are bounded (`lock_timeout` / `statement_timeout`, set local to the transaction): without them a stuck
 * migration would block every other migrator indefinitely and the whole transaction would hang instead of failing.
 * Statements are split with `splitMigrationSql`, which ignores breakpoint markers inside strings and function bodies.
 */
export async function migrate(db: Db, migrations = MIGRATIONS) {
  const sql = db.$client;
  return sql.begin(async (tx) => {
    await tx`select set_config('lock_timeout', ${MIGRATION_LOCK_TIMEOUT}, true), set_config('statement_timeout', ${MIGRATION_STATEMENT_TIMEOUT}, true)`;
    await tx`select pg_advisory_xact_lock(hashtext('openuptime:migrate'))`;
    await tx`create table if not exists public.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`;
    const history = await tx<{ created_at: string; hash: string }[]>`select created_at, hash from public.__drizzle_migrations order by id`;
    const pending = validateMigrationHistory(migrations, history);
    const applied: string[] = [];
    for (const m of pending) {
      for (const stmt of splitMigrationSql(m.sql)) if (stmt.trim()) await tx.unsafe(stmt);
      await tx`insert into public.__drizzle_migrations (hash, created_at) values (${createHash("sha256").update(m.sql).digest("hex")}, ${m.when})`;
      applied.push(m.tag);
    }
    return applied;
  });
}
