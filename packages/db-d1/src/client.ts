import { drizzle } from "drizzle-orm/d1";
import { SQLiteSyncDialect, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { getTableColumns, getTableName, sql, SQL, inArray as drizzleInArray, type SQLWrapper } from "drizzle-orm";
import * as schema from "./schema";

export const createDb = (binding: D1Database) => drizzle(binding, { schema });
export type Db = ReturnType<typeof createDb>;
export const clock = sql`(cast(unixepoch('subsec') * 1000 as integer))`;
/** A random version 4 UUID built in SQL from a hex column `h` holding hex(randomblob(16)), for INSERT … SELECT rows. */
export const uuidFromHex = sql.raw(`lower(substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-4' || substr(h, 14, 3) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(h, 18, 3) || '-' || substr(h, 21, 12))`);
const dialect = new SQLiteSyncDialect();
export function statement(db: Db, query: SQL) {
  const compiled = dialect.sqlToQuery(query);
  return db.$client.prepare(compiled.sql).bind(...compiled.params);
}
/** Every statement in a D1 batch commits or rolls back together. */
export async function batch(db: Db, queries: SQL[]) {
  if (!queries.length) return [];
  return (await db.$client.batch<Record<string, unknown>>(queries.map(query => statement(db, query)))).map(result => result.results);
}
export function decode<T extends SQLiteTable>(table: T, rows: Record<string, unknown>[]): T["$inferSelect"][] {
  const columns = getTableColumns(table);
  return rows.map(row => Object.fromEntries(Object.entries(columns).map(([key, col]) => [key, row[col.name] == null ? null : col.mapFromDriverValue(row[col.name])])));
}
/** INSERT … SELECT allows a write to depend on a condition inside the same batch. */
export function insertWhere<T extends SQLiteTable>(table: T, input: { [K in keyof T["$inferInsert"]]: T["$inferInsert"][K] | SQL }, condition: SQL = sql`1`, conflict = sql``): SQL {
  const cols = getTableColumns(table);
  const values: [string, SQL][] = [];
  for (const [key, col] of Object.entries(cols)) {
    let value = (input as Record<string, unknown>)[key];
    if (value === undefined && col.defaultFn) value = col.defaultFn();
    if (value === undefined) continue;
    values.push([col.name, value instanceof SQL ? value : sql`${sql.param(value, col)}`]);
  }
  return sql`insert into ${sql.identifier(getTableName(table))} (${sql.join(values.map(([name]) => sql.identifier(name)), sql`, `)})
    select ${sql.join(values.map(([, value]) => value), sql`, `)} where ${condition} ${conflict} returning *`;
}
/** A failed precondition aborts the entire batch, including all dependent writes. */
export const assertion = (condition: SQL) => sql`insert into d1_assertion (ok) values (case when ${condition} then 1 else 0 end)`;
export const clearAssertion = sql`delete from d1_assertion`;
export const isConflict = (error: unknown) => String(error instanceof Error ? `${error.message} ${error.cause}` : error).includes("CHECK constraint failed: ok");

/** One JSON parameter keeps bulk ID/scope filters inside D1's statement parameter limit. */
export function inArray(column: SQLWrapper, values: readonly string[] | SQLWrapper): SQL {
  if (Array.isArray(values)) return values.length ? sql`${column} in (select value from json_each(${JSON.stringify(values)}))` : sql`0`;
  return drizzleInArray(sql`${column}`, values as SQLWrapper);
}

export const notInArray = (column: SQLWrapper, values: readonly string[]) => sql`not (${inArray(column, values)})`;
