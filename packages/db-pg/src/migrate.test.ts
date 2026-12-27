import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDb } from "./client";
import { migrate } from "./migrate";
import { MIGRATIONS } from "./migrations.generated";
import { STATEMENT_BREAKPOINT, splitMigrationSql } from "./migration-sql.mjs";

describe("embedded migrations", () => {
  it("cover every drizzle SQL file, in journal order", () => {
    const files = readdirSync(new URL("../drizzle/", import.meta.url)).filter((f) => f.endsWith(".sql"));
    expect(MIGRATIONS.map((m) => m.tag).sort()).toEqual(files.map((f) => f.replace(/\.sql$/, "")).sort());
    const whens = MIGRATIONS.map((m) => m.when);
    expect([...whens].sort((a, b) => a - b)).toEqual(whens);
    // the journal is the authority for order and timestamps, not just the file names
    const journal = JSON.parse(readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8")) as { entries: { tag: string; when: number }[] };
    expect(MIGRATIONS.map((m) => ({ tag: m.tag, when: m.when }))).toEqual(journal.entries.map((e) => ({ tag: e.tag, when: e.when })));
  });

  it("split on breakpoint markers that the lexer sees, and rejoined they are the journal SQL", () => {
    for (const m of MIGRATIONS) {
      const parts = splitMigrationSql(m.sql);
      expect(parts.join(STATEMENT_BREAKPOINT), m.tag).toBe(m.sql);
      // the lexer may find fewer markers than a naive string split (one inside a string or comment
      // is data, not a separator), but never more
      expect(parts.length, m.tag).toBeLessThanOrEqual(m.sql.split(STATEMENT_BREAKPOINT).length);
      expect(parts.filter((s) => s.trim()).length, m.tag).toBeGreaterThan(0);
    }
  });
});

describe("migrate against a fake database", () => {
  it("sets lock and statement timeouts before taking the advisory lock, and does not split inside strings", async () => {
    const calls: string[] = [];
    const statements: string[] = [];
    type FakeTx = ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) & { unsafe: (stmt: string) => Promise<unknown[]> };
    const tx: FakeTx = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push([...strings].join("?") + " | " + values.join(","));
        return Promise.resolve([]);
      },
      {
        unsafe: (stmt: string) => {
          statements.push(stmt);
          calls.push("unsafe: " + stmt);
          return Promise.resolve([]);
        },
      },
    );
    const db = { $client: { begin: (cb: (tx: FakeTx) => Promise<unknown>) => cb(tx) } };
    const sql = `select 'keep ${STATEMENT_BREAKPOINT} together';${STATEMENT_BREAKPOINT} select 2;`;
    const applied = await migrate(db as never, [{ tag: "0000_fake", when: 1, sql }]);
    expect(applied).toEqual(["0000_fake"]);
    const timeoutAt = calls.findIndex((c) => c.includes("lock_timeout") && c.includes("statement_timeout"));
    const lockAt = calls.findIndex((c) => c.includes("pg_advisory_xact_lock"));
    expect(timeoutAt).toBeGreaterThanOrEqual(0);
    expect(lockAt).toBeGreaterThan(timeoutAt);
    expect(calls[timeoutAt]).toContain("30s");
    expect(calls[timeoutAt]).toContain("300s");
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain(`'keep ${STATEMENT_BREAKPOINT} together'`);
    expect(statements[1]).toContain("select 2");
  });
});

const url = process.env.DATABASE_URL;

// In CI (GitHub Actions, or OPENUPTIME_REQUIRE_TEST_DB=1 as ci.yml sets) a missing DATABASE_URL must fail loudly:
// the suites below skip without a database, so a misconfigured CI job would otherwise be a green run that tested nothing.
const requireDatabase = process.env.GITHUB_ACTIONS === "true" || process.env.OPENUPTIME_REQUIRE_TEST_DB === "1";
describe("database in CI", () => {
  it("is configured instead of silently skipping every database suite", () => {
    if (!requireDatabase) return;
    expect(url, "DATABASE_URL is required in CI: without it the db-pg database suites skip and pass having tested nothing").toBeTruthy();
  });
});

describe.skipIf(!url)("migrate", () => {
  it("serialises concurrent runs instead of colliding", async () => {
    const db = createDb(url!, { max: 4 });
    const runs = await Promise.allSettled([migrate(db), migrate(db), migrate(db)]);
    expect(runs.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    await db.$client.end();
  });
});
