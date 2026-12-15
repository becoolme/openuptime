import ts from "typescript";
import { describe, expect, it } from "vitest";
import { read, walk } from "./helpers";
import { join } from "node:path";

/**
 * The authorization contract of authenticated REST writes. `member` means every workspace member may call the route
 * (subject to project scope and the route's own narrower checks); `manager` means owner/admin only. New write routes
 * fail this test until they are classified here, and a manager route must actually run requireManager.
 * The same matrix is documented for users at /docs/api#permissions.
 */
const MATRIX = [
  ["POST", "/projects", "manager"],
  ["PATCH", "/projects/:id", "manager"],
  ["PUT", "/projects/:id/alerting", "manager"],
  ["DELETE", "/projects/:id", "manager"],

  ["POST", "/monitors", "member"],
  ["POST", "/monitors/mcp/preview", "manager"],
  ["POST", "/monitors/bulk", "member"],
  ["POST", "/monitors/import/preview", "member"],
  ["POST", "/monitors/import", "member"],
  ["PATCH", "/monitors/:id", "member"],
  ["POST", "/monitors/:id/mcp-baseline/accept", "manager"],
  ["POST", "/monitors/:id/mcp-baseline/reset", "manager"],
  ["DELETE", "/monitors/:id", "manager"],
  ["POST", "/monitors/:id/check", "member"],

  ["POST", "/incidents", "member"],
  ["PATCH", "/incidents/:id", "member"],
  ["POST", "/incidents/:id/updates", "member"],
  ["POST", "/incidents/:id/ack", "member"],
  ["POST", "/incidents/:id/false-alarm", "manager"],
  ["DELETE", "/incidents/:id/false-alarm", "manager"],

  ["POST", "/channels", "member"],
  ["PATCH", "/channels/:id", "member"],
  ["POST", "/channels/:id/rotate-secret", "manager"],
  ["POST", "/channels/:id/test", "member"],
  ["DELETE", "/channels/:id", "manager"],

  ["PUT", "/push/devices", "member"],
  ["POST", "/push/devices/unsubscribe", "member"],
  ["DELETE", "/push/devices/:token", "member"],

  ["PATCH", "/settings", "manager"],
  ["PUT", "/settings/alerting", "manager"],

  ["POST", "/maintenance", "manager"],
  ["POST", "/maintenance/:id/end", "manager"],
  ["DELETE", "/maintenance/series/:id", "manager"],
  ["DELETE", "/maintenance/:id", "manager"],

  ["POST", "/status-pages", "manager"],
  ["PATCH", "/status-pages/:id", "manager"],
  ["DELETE", "/status-pages/:id/subscribers/:sid", "manager"],
  ["DELETE", "/status-pages/:id", "manager"],

  ["POST", "/servers/agent-key/rotate", "manager"],
  ["POST", "/servers/install", "manager"],
  ["POST", "/servers/:id/mute", "manager"],
  ["DELETE", "/servers/:id/mute", "manager"],
  ["PATCH", "/servers/:id", "member"],
  ["DELETE", "/servers/:id", "manager"],

  ["POST", "/workspaces", "member"],
  ["PATCH", "/me/locale", "member"],
] as const;

type Role = (typeof MATRIX)[number][2];
type Found = { key: string; managerGuarded: boolean; memberGuarded: boolean; where: string };

const APPS = [
  { file: "apps/api/src/routes/projects.ts", owner: "projects", prefix: "/projects" },
  { file: "apps/api/src/routes/monitors.ts", owner: "monitors", prefix: "/monitors" },
  { file: "apps/api/src/routes/incidents.ts", owner: "incidents", prefix: "/incidents" },
  { file: "apps/api/src/routes/channels.ts", owner: "channels", prefix: "/channels" },
  { file: "apps/api/src/routes/push.ts", owner: "push", prefix: "/push" },
  { file: "apps/api/src/routes/alert-log.ts", owner: "settings", prefix: "/settings" },
  { file: "apps/api/src/routes/maintenance.ts", owner: "maintenance", prefix: "/maintenance" },
  { file: "apps/api/src/routes/status.ts", owner: "statusPages", prefix: "/status-pages" },
  { file: "apps/api/src/routes/servers.ts", owner: "servers", prefix: "/servers" },
  { file: "apps/api/src/app.ts", owner: "authed", prefix: "" },
] as const;

const WRITE = new Set(["post", "put", "patch", "delete"]);
const keyOf = (method: string, path: string) => `${method} ${path}`;
const matrixKeys = new Set(MATRIX.map(([method, path]) => keyOf(method, path)));

/** The variable declaration a node belongs to (the route chain's `export const monitors = ...`). */
function declaringVariable(node: ts.Node): string | undefined {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name)) return at.name.text;
  }
  return undefined;
}

function routePath(arg: ts.Expression): string | undefined {
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
  return undefined;
}

function writeRegistrations(file: string) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out: { method: string; local?: string; owner?: string; guards: string[] }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITE.has(node.expression.name.text)) {
      const first = node.arguments[0];
      const local = first && ts.isExpression(first) ? routePath(first) : undefined;
      if (first) {
        out.push({
          method: node.expression.name.text.toUpperCase(),
          local,
          owner: declaringVariable(node) ?? (ts.isIdentifier(node.expression.expression) ? node.expression.expression.text : undefined),
          guards: node.arguments.slice(1).map((arg) => arg.getText(source)),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function scanWrites(): Found[] {
  const found: Found[] = [];
  for (const app of APPS) {
    for (const route of writeRegistrations(app.file)) {
      if (route.owner !== app.owner) continue;
      if (!route.local) throw new Error(`${app.file}: ${route.method} route of ${route.owner} has no static path`);
      const path = `${app.prefix}${route.local === "/" ? "" : route.local}`.replace(/\/+$/, "") || "/";
      const managerAt = route.guards.findIndex((arg) => arg === "requireManager");
      found.push({
        key: keyOf(route.method, path),
        managerGuarded: managerAt >= 0 && managerAt < route.guards.length - 1,
        memberGuarded: managerAt >= 0,
        where: `${app.file} (${route.method} ${path})`,
      });
    }
  }
  return found;
}

/** Public routers are outside the authenticated matrix; anything else with a write route must be classified in APPS. */
const PUBLIC_WRITE_OWNERS = new Set(["agent", "publicStatus", "app"]);

function unclassifiedWriteOwners() {
  const classified: Set<string> = new Set(APPS.map((app) => app.owner));
  const files = [...walk("apps/api/src/routes", (file) => file.endsWith(".ts")), "apps/api/src/app.ts"];
  const out: string[] = [];
  for (const file of files) {
    for (const route of writeRegistrations(file)) {
      if (route.owner && !classified.has(route.owner) && !PUBLIC_WRITE_OWNERS.has(route.owner)) out.push(`${route.owner} in ${file}`);
    }
  }
  return [...new Set(out)].sort();
}

describe("authorization matrix", () => {
  const writes = scanWrites();
  const byKey = new Map(writes.map((r) => [r.key, r]));

  it("classifies every authenticated write route exactly once", () => {
    const duplicates = writes.filter((r, i) => writes.findIndex((x) => x.key === r.key) !== i).map((r) => r.where);
    expect(duplicates).toEqual([]);
    expect([...matrixKeys].sort()).toEqual([...byKey.keys()].sort());
  });

  it("does not leave a new write router outside the matrix scan", () => {
    expect(unclassifiedWriteOwners()).toEqual([]);
  });

  it.each(MATRIX)("%s %s uses the documented minimum role", (method, path, role: Role) => {
    const route = byKey.get(keyOf(method, path));
    expect(route, `${method} ${path} is not registered`).toBeDefined();
    if (role === "manager") expect(route!.managerGuarded, `${method} ${path} must run requireManager before its final handler`).toBe(true);
    else expect(route!.memberGuarded, `${method} ${path} is documented as member-open but runs requireManager`).toBe(false);
  });

  it("documents the same matrix in the API guide", () => {
    const doc = read("apps/web/src/pages/docs/api.astro");
    for (const anchor of ["id=\"permissions\"", "id=\"permissions-zh\"", "Projects", "Status pages", "Maintenance windows", "项目", "状态页", "维护窗口"]) {
      expect(doc).toContain(anchor);
    }
    expect(read(join("apps/api/src/middleware.ts"))).toContain("/docs/api#permissions");
  });
});
