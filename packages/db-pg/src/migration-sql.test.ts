import { describe, expect, it } from "vitest";
import { STATEMENT_BREAKPOINT, splitMigrationSql } from "./migration-sql.mjs";

const MARKER = "--> statement-breakpoint";
const real = (sql: string) => splitMigrationSql(sql).filter((s) => s.trim());

describe("splitMigrationSql", () => {
  it("splits on the breakpoint marker outside strings, comments and function bodies", () => {
    const sql = [
      `insert into t values ('a ${MARKER} b');${MARKER}`,
      `insert into t values ("quoted ${MARKER} ident");${MARKER}`,
      `-- a comment mentioning ${MARKER} in passing`,
      `select 1;${MARKER}`,
      `/* block ${MARKER} /* nested ${MARKER} */ still comment */ select 2;${MARKER}`,
      `create function f() returns void as $$ begin perform '${MARKER}'; end $$ language plpgsql;${MARKER}`,
      `create function g() returns void as $body$ begin perform 1; -- ${MARKER}\n end $body$ language plpgsql;`,
    ].join("\n");
    const parts = real(sql);
    expect(parts).toHaveLength(6);
    expect(parts[0]).toContain(`'a ${MARKER} b'`);
    expect(parts[1]).toContain(`"quoted ${MARKER} ident"`);
    expect(parts[2]).toContain(`-- a comment mentioning ${MARKER} in passing`);
    expect(parts[3]).toContain("still comment");
    expect(parts[4]).toContain(`perform '${MARKER}'`);
    expect(parts[5]).toContain("-- " + MARKER);
    // joining the parts with the marker reproduces the input exactly
    expect(splitMigrationSql(sql).join(MARKER)).toBe(sql);
  });

  it("handles escaped quotes and E-strings", () => {
    const sql = `select 'it''s ${MARKER}';${MARKER}select E'a\\' ${MARKER} b';${MARKER}select 3;`;
    const parts = real(sql);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toContain("'it''s " + MARKER + "'");
    expect(parts[1]).toContain(MARKER);
    expect(parts[2]).toContain("select 3");
    expect(splitMigrationSql(sql).join(MARKER)).toBe(sql);
  });

  it("does not treat a positional parameter as a dollar quote", () => {
    const sql = `select $1, 'x';${MARKER}select $2;`;
    expect(real(sql)).toHaveLength(2);
  });

  it("rejects unterminated lexical constructs instead of splitting blindly", () => {
    for (const sql of [`select 'oops`, `select "oops`, `select $$oops`, `/* oops`, `select $body$oops`]) {
      expect(() => splitMigrationSql(sql), sql).toThrow("Unterminated");
    }
  });

  it("keeps the exported marker the one drizzle writes", () => {
    expect(STATEMENT_BREAKPOINT).toBe(MARKER);
  });
});
