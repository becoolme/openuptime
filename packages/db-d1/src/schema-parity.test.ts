import { describe, expect, it } from "vitest";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import * as pg from "../../db-pg/src/schema";
import * as d1 from "./schema";

describe("provider schema contract", () => {
  it("keeps every application and authentication column available on D1", () => {
    const sqlite = new Map(Object.values(d1).filter(v => is(v, SQLiteTable)).map(t => [getTableName(t), t]));
    for (const table of Object.values(pg).filter(v => is(v, PgTable))) {
      const equivalent = sqlite.get(getTableName(table));
      expect(equivalent, getTableName(table)).toBeDefined();
      const original = getTableColumns(table); const alternative = getTableColumns(equivalent! as SQLiteTable);
      expect(Object.keys(alternative).sort(), getTableName(table)).toEqual(Object.keys(original).sort());
      for (const [key, column] of Object.entries(original)) {
        expect(alternative[key].name, `${getTableName(table)}.${key}`).toBe(column.name);
        expect(alternative[key].notNull, `${getTableName(table)}.${key}`).toBe(column.notNull);
      }
    }
  });
});
