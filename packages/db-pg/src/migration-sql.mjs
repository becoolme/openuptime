// Splits drizzle migration SQL on its statement-breakpoint markers.
// A plain string split is wrong when the marker text occurs inside a string literal, a quoted
// identifier, a comment, or a dollar-quoted function body, so this scans the SQL the way Postgres
// lexes it and only treats the marker as a separator in ordinary SQL text. Joining the parts with
// STATEMENT_BREAKPOINT reproduces the input exactly, which the tests assert against the journal.

export const STATEMENT_BREAKPOINT = "--> statement-breakpoint";

const DOLLAR_QUOTE = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;
const IDENT_CHAR = /[A-Za-z0-9_$]/;

export function splitMigrationSql(sql) {
  const parts = [];
  let start = 0;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    // separator first: it starts like a line comment, but outside any string or comment it splits
    if (ch === "-" && sql.startsWith(STATEMENT_BREAKPOINT, i)) {
      parts.push(sql.slice(start, i));
      i += STATEMENT_BREAKPOINT.length;
      start = i;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? n : nl + 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql.startsWith("/*", i)) { depth++; i += 2; }
        else if (sql.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      if (depth > 0) throw new Error("Unterminated block comment in migration SQL");
      continue;
    }
    if (ch === "'") {
      // E'...' strings escape with backslash; plain strings escape a quote by doubling it
      const escape = i > 0 && (sql[i - 1] === "e" || sql[i - 1] === "E") && (i < 2 || !IDENT_CHAR.test(sql[i - 2]));
      i++;
      let closed = false;
      while (i < n) {
        if (escape && sql[i] === "\\") { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new Error("Unterminated string literal in migration SQL");
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new Error("Unterminated quoted identifier in migration SQL");
      continue;
    }
    if (ch === "$" && (i === 0 || !IDENT_CHAR.test(sql[i - 1]))) {
      DOLLAR_QUOTE.lastIndex = i;
      const m = DOLLAR_QUOTE.exec(sql);
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        if (end === -1) throw new Error("Unterminated dollar-quoted string in migration SQL");
        i = end + m[0].length;
        continue;
      }
    }
    i++;
  }
  parts.push(sql.slice(start));
  return parts;
}
