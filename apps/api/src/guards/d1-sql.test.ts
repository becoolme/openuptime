import { describe, expect, it } from "vitest";
import { read, walk } from "./helpers";

const postgresOnly = /::(?:timestamptz|uuid|jsonb|int|numeric|float8)\b|\bpg_advisory_\w+|\bdate_trunc\s*\(|\bmake_interval\s*\(/;
describe("D1 SQL dialect", () => {
  it("detects SQL expressions SQLite cannot execute", () => {
    expect(postgresOnly.test("ts >= $1::timestamptz")).toBe(true);
    expect(postgresOnly.test("date_trunc('hour', now())")).toBe(true);
    expect(postgresOnly.test("checked_at >= ? order by checked_at desc limit 30")).toBe(false);
  });
  it("keeps PostgreSQL-only expressions out of the D1 implementation", () => {
    const files = walk("packages/db-d1/src", file => file.endsWith(".ts") && !file.endsWith(".test.ts"));
    expect(files.filter(file => postgresOnly.test(read(file)))).toEqual([]);
  });
});
