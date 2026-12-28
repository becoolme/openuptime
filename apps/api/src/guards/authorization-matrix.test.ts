// TypeScript 7 provides the tsc CLI. This guard still uses the classic compiler API.
import ts from "typescript-compiler-api";
import { describe, expect, it } from "vitest";
import { read, walk } from "./helpers";

/**
 * The authorization contract of authenticated REST routes. `member` means every workspace member may call the route
 * (subject to project scope, credential type and the route's own narrower checks); `manager` means owner/admin only. New routes
 * fail this test until they are classified here, and a manager route must actually run requireManager.
 * The same matrix is documented for users at /docs/api#permissions.
 */
const MATRIX = [
  ["GET", "/projects", "member"],
  ["GET", "/projects/overview", "member"],
  ["GET", "/projects/:id/alerting", "member"],
  ["POST", "/projects", "manager"],
  ["PATCH", "/projects/:id", "manager"],
  ["PUT", "/projects/:id/alerting", "manager"],
  ["DELETE", "/projects/:id", "manager"],

  ["GET", "/monitors", "member"],
  ["GET", "/monitors/export", "member"],
  ["GET", "/monitors/:id/time-coverage", "member"],
  ["GET", "/monitors/:id/metric-history", "member"],
  ["GET", "/monitors/:id", "member"],
  ["GET", "/monitors/:id/mcp-history", "manager"],
  ["POST", "/monitors", "member"],
  ["POST", "/monitors/mcp/preview", "manager"],
  ["POST", "/monitors/http/preview", "member"],
  ["POST", "/monitors/bulk", "member"],
  ["POST", "/monitors/import/preview", "member"],
  ["POST", "/monitors/import", "member"],
  ["GET", "/monitors/inventories", "member"],
  ["POST", "/monitors/inventories", "manager"],
  ["GET", "/monitors/inventories/:id", "member"],
  ["PATCH", "/monitors/inventories/:id", "manager"],
  ["DELETE", "/monitors/inventories/:id", "manager"],
  ["POST", "/monitors/inventories/:id/preview", "manager"],
  ["POST", "/monitors/inventories/:id/apply", "manager"],
  ["PATCH", "/monitors/:id", "member"],
  ["POST", "/monitors/:id/mcp-baseline/accept", "manager"],
  ["POST", "/monitors/:id/mcp-baseline/reset", "manager"],
  ["DELETE", "/monitors/:id", "manager"],
  ["POST", "/monitors/:id/check", "member"],

  ["GET", "/monitor-templates", "member"],
  ["GET", "/monitor-templates/:id", "member"],
  ["POST", "/monitor-templates/:id/draft", "member"],

  ["GET", "/incidents", "member"],
  ["GET", "/incidents/:id", "member"],
  ["GET", "/incidents/:id/investigation", "member"],
  ["POST", "/incidents", "member"],
  ["PATCH", "/incidents/:id", "member"],
  ["POST", "/incidents/:id/updates", "member"],
  ["POST", "/incidents/:id/ack", "member"],
  ["POST", "/incidents/:id/false-alarm", "manager"],
  ["DELETE", "/incidents/:id/false-alarm", "manager"],

  ["GET", "/channels", "member"],
  ["POST", "/channels", "manager"],
  ["POST", "/channels/preview", "manager"],
  ["POST", "/channels/:id/preview", "manager"],
  ["PATCH", "/channels/:id", "member"],
  ["POST", "/channels/:id/rotate-secret", "manager"],
  ["POST", "/channels/:id/test", "manager"],
  ["DELETE", "/channels/:id", "manager"],

  ["GET", "/inbound", "member"],
  ["POST", "/inbound", "manager"],
  ["GET", "/inbound/:id", "member"],
  ["PATCH", "/inbound/:id", "manager"],
  ["POST", "/inbound/:id/rotate-token", "manager"],
  ["POST", "/inbound/:id/revoke", "manager"],
  ["DELETE", "/inbound/:id", "manager"],

  ["GET", "/push/devices", "member"],
  ["PUT", "/push/devices", "member"],
  ["POST", "/push/devices/unsubscribe", "member"],
  ["DELETE", "/push/devices/:token", "member"],

  ["GET", "/alert-log", "member"],
  ["GET", "/settings", "member"],
  ["GET", "/settings/alerting", "member"],
  ["PATCH", "/settings", "manager"],
  ["PUT", "/settings/alerting", "manager"],

  ["GET", "/maintenance", "member"],
  ["POST", "/maintenance", "manager"],
  ["POST", "/maintenance/:id/end", "manager"],
  ["DELETE", "/maintenance/series/:id", "manager"],
  ["DELETE", "/maintenance/:id", "manager"],

  ["GET", "/status-pages", "member"],
  ["GET", "/status-pages/:id", "member"],
  ["GET", "/status-pages/:id/subscribers", "member"],
  ["POST", "/status-pages", "manager"],
  ["PATCH", "/status-pages/:id", "manager"],
  ["DELETE", "/status-pages/:id/subscribers/:sid", "manager"],
  ["DELETE", "/status-pages/:id", "manager"],

  ["GET", "/servers", "member"],
  ["GET", "/servers/agent-key", "manager"],
  ["GET", "/servers/:id", "member"],
  ["POST", "/servers/agent-key/rotate", "manager"],
  ["POST", "/servers/install", "manager"],
  ["PUT", "/servers/:id/alert-rules", "member"],
  ["POST", "/servers/:id/mute", "manager"],
  ["DELETE", "/servers/:id/mute", "manager"],
  ["PATCH", "/servers/:id", "member"],
  ["DELETE", "/servers/:id", "manager"],

  ["GET", "/probes", "member"],
  ["POST", "/probes", "manager"],
  ["POST", "/probes/:id/rotate", "manager"],
  ["DELETE", "/probes/:id", "manager"],

  ["GET", "/workspaces", "member"],
  ["GET", "/me", "member"],
  ["GET", "/me/export", "member"],
  ["GET", "/usage", "member"],
  ["GET", "/regions", "member"],
  ["GET", "/counts", "member"],
  ["POST", "/workspaces", "member"],
  ["PATCH", "/me/locale", "member"],
] as const;

type Role = (typeof MATRIX)[number][2];
type Found = { key: string; managerGuarded: boolean; memberGuarded: boolean; where: string };

const APPS = [
  { file: "apps/api/src/routes/projects.ts", owner: "projects" },
  { file: "apps/api/src/routes/monitors.ts", owner: "monitors" },
  { file: "apps/api/src/routes/inventories.ts", owner: "inventories" },
  { file: "apps/api/src/routes/monitor-templates.ts", owner: "monitorTemplates" },
  { file: "apps/api/src/routes/incidents.ts", owner: "incidents" },
  { file: "apps/api/src/routes/channels.ts", owner: "channels" },
  { file: "apps/api/src/routes/inbound.ts", owner: "inbound" },
  { file: "apps/api/src/routes/push.ts", owner: "push" },
  { file: "apps/api/src/routes/alert-log.ts", owner: "alertLog" },
  { file: "apps/api/src/routes/alert-log.ts", owner: "settings" },
  { file: "apps/api/src/routes/maintenance.ts", owner: "maintenance" },
  { file: "apps/api/src/routes/status.ts", owner: "statusPages" },
  { file: "apps/api/src/routes/servers.ts", owner: "servers" },
  { file: "apps/api/src/routes/probes.ts", owner: "probes" },
  { file: "apps/api/src/app.ts", owner: "authed" },
] as const;

const ROUTER_NAMES: Set<string> = new Set([...APPS.map((app) => app.owner), "app", "agent", "probeJobs", "publicStatus"]);
const METHODS = new Set(["get", "post", "put", "patch", "delete"]);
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

/** Follow a chained `new Hono().get(...).post(...)` receiver back to what it started from. */
function chainRoot(expression: ts.Expression): ts.Expression {
  let at = expression;
  while (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression)) at = at.expression.expression;
  return at;
}

/** The router a method call belongs to, excluding lookalikes such as `c.get("repo")` inside a handler. */
function routeOwner(node: ts.CallExpression, source: ts.SourceFile): string | undefined {
  if (!ts.isPropertyAccessExpression(node.expression)) return undefined;
  const root = chainRoot(node.expression.expression);
  if (ts.isNewExpression(root) && root.expression.getText(source) === "Hono") return declaringVariable(node);
  if (ts.isIdentifier(root) && ROUTER_NAMES.has(root.text)) return root.text;
  return undefined;
}

function routeRegistrations(file: string) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out: { method: string; local?: string; owner?: string; guards: string[] }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && METHODS.has(node.expression.name.text)) {
      const first = node.arguments[0];
      const local = first && ts.isExpression(first) ? routePath(first) : undefined;
      if (first) {
        out.push({
          method: node.expression.name.text.toUpperCase(),
          local,
          owner: routeOwner(node, source),
          guards: node.arguments.slice(1).map((arg) => arg.getText(source)),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** The routers mounted on `authed`, so a changed mount path cannot make the matrix stale. */
function authedMounts() {
  const file = "apps/api/src/app.ts";
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "route") {
      const [pathArg, routerArg] = node.arguments;
      const root = chainRoot(node.expression.expression);
      if (pathArg && routerArg && ts.isExpression(pathArg) && ts.isIdentifier(routerArg) && ts.isIdentifier(root) && root.text === "authed") {
        const path = routePath(pathArg);
        if (!path) throw new Error(`${file}: authed mount of ${routerArg.text} has no static path`);
        out.set(routerArg.text, path);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function scanRoutes(): Found[] {
  const found: Found[] = [];
  const mounts = authedMounts();
  for (const app of APPS) {
    const prefix = app.owner === "authed" ? "" : mounts.get(app.owner);
    if (prefix === undefined) throw new Error(`${app.owner} in ${app.file} is not mounted on authed`);
    for (const route of routeRegistrations(app.file)) {
      if (route.owner !== app.owner) continue;
      if (!route.local) throw new Error(`${app.file}: ${route.method} route of ${route.owner} has no static path`);
      const path = `${prefix}${route.local === "/" ? "" : route.local}`.replace(/\/+$/, "") || "/";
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

/** Public routers are outside the authenticated matrix; anything else with a route must be classified in APPS. */
const PUBLIC_ROUTE_OWNERS = new Set(["agent", "probeJobs", "publicStatus", "inboundWebhook", "app"]);

function unclassifiedRouteOwners() {
  const classified: Set<string> = new Set(APPS.map((app) => app.owner));
  const files = [...walk("apps/api/src/routes", (file) => file.endsWith(".ts")), "apps/api/src/app.ts"];
  const out: string[] = [];
  for (const file of files) {
    for (const route of routeRegistrations(file)) {
      if (route.owner && !classified.has(route.owner) && !PUBLIC_ROUTE_OWNERS.has(route.owner)) out.push(`${route.owner} in ${file}`);
    }
  }
  return [...new Set(out)].sort();
}

describe("authorization matrix", () => {
  const routes = scanRoutes();
  const byKey = new Map(routes.map((r) => [r.key, r]));

  it("classifies every authenticated route exactly once", () => {
    const duplicates = routes.filter((r, i) => routes.findIndex((x) => x.key === r.key) !== i).map((r) => r.where);
    expect(duplicates).toEqual([]);
    expect([...matrixKeys].sort()).toEqual([...byKey.keys()].sort());
  });

  it("does not leave a new router outside the matrix scan", () => {
    expect(unclassifiedRouteOwners()).toEqual([]);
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
    expect(read("apps/api/src/middleware.ts")).toContain("/docs/api#permissions");
  });
});
