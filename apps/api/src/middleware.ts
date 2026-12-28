import type { Repo, Scope } from "@openuptime/repo";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { AppEnv, RequestIdentity } from "./env";
import { currentSession } from "./auth";
import { verifyOAuthToken } from "./oauth";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Value of the `ou_project` cookie and the `x-project-id` header for the workspace-wide view. */
export const ALL_PROJECTS = "all";

/** Request bodies accepted by ordinary API routes. Monitor imports keep their own larger route limit. */
export const API_BODY_LIMIT_BYTES = 256 * 1024;

const importBodyRoute = /^\/api\/monitors\/import(?:\/preview)?$/;
const tooLarge = (c: Context<AppEnv>) => c.json({ error: "Request body too large" }, 413);
const ordinaryBodyLimit = bodyLimit({ maxSize: API_BODY_LIMIT_BYTES, onError: tooLarge });

/**
 * One cap for every API body, before zod or JSON parsing. The two monitor import routes are exempt here because they
 * already carry a 4 MB route limit; every other route (including auth and MCP transport) is held to 256 KB.
 */
export const apiBodyLimit = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.method === "POST" && importBodyRoute.test(c.req.path)) return next();
  return ordinaryBodyLimit(c, next);
});

export const API_RATE_WINDOW_SEC = 300;
export const API_READ_LIMIT = 300;
/** A signed-in dashboard polls several endpoints per page and often runs in more than one tab. */
export const API_SESSION_READ_LIMIT = 1200;
export const API_WRITE_LIMIT = 120;

const monitorTemplateDraftRoute = /^\/api\/monitor-templates\/[a-z0-9][a-z0-9-]{1,62}[a-z0-9]\/draft$/;

/**
 * POST routes whose success changes no stored state. OAuth read authorization and mutation auditing treat them as reads;
 * abuse limits can still classify them separately because validation cost is not the same thing as mutation cost.
 */
export const nonMutatingPost = (method: string, path: string) => method === "POST" && (path === "/api/monitors/import/preview" || monitorTemplateDraftRoute.test(path));

/**
 * Message previews: they render text and store nothing, and the channel editor asks for one after every pause in typing.
 * They keep their write scope (only managers may preview) but use the read allowance and are not audited as mutations.
 */
const channelPreviewRoute = /^\/api\/channels\/(?:[^/]+\/)?preview$/;
export const channelPreviewPost = (method: string, path: string) => method === "POST" && channelPreviewRoute.test(path);

/** Stable, non-secret identity of the credential a request was verified with. */
function credentialKey(c: Context<AppEnv>) {
  const p = c.get("requestPrincipal");
  if (!p) throw new Error("credentialRateLimit requires requireOrg");
  if (p.kind === "api-key") return `key:${p.credentialId}`;
  if (p.kind === "oauth") return `oauth:${p.clientId}:${p.userId}`;
  return `session:${p.sessionId}`;
}

/**
 * General abuse limit for the authenticated API. Reads and writes use separate fixed windows in the database; both are
 * per credential, so one leaked or runaway key cannot hammer list and rollup endpoints without affecting other keys.
 */
export const credentialRateLimit = createMiddleware<AppEnv>(async (c, next) => {
  const write = !["GET", "HEAD"].includes(c.req.method) && !(c.req.method === "POST" && monitorTemplateDraftRoute.test(c.req.path)) && !channelPreviewPost(c.req.method, c.req.path);
  const limit = write ? API_WRITE_LIMIT : c.get("requestPrincipal")?.kind === "session" ? API_SESSION_READ_LIMIT : API_READ_LIMIT;
  const key = `api:${write ? "write" : "read"}:${credentialKey(c)}`;
  if (!(await c.get("repo").withinLimit(key, limit, API_RATE_WINDOW_SEC))) {
    return c.json({ error: "Too many requests, try again later" }, 429);
  }
  await next();
});

/** Resolves the session and the active organization; 401 if there is none. */
export const requireOrg = createMiddleware<AppEnv>(async (c, next) => {
  const auth = c.get("auth");
  const session = await currentSession(auth, c.req.raw.headers);
  let userId = session?.user.id;
  let orgId = (session?.session as { activeOrganizationId?: string | null } | undefined)?.activeOrganizationId ?? undefined;

  let identity: RequestIdentity | undefined = session ? { kind: "session", sessionId: session.session.id } : undefined;
  let fromKey = false;
  let scope: Scope = null;
  let granted: AppEnv["Variables"]["workspaceGrant"] = null;
  if (!session) {
    // API-key access (Authorization: Bearer ou_… or x-api-key)
    const raw = c.req.header("x-api-key") ?? c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
    // an agent authorized through OAuth (MCP): a signed JWT for our MCP resource
    const grant = raw ? await verifyOAuthToken(auth, c.env, raw) : null;
    // the signature is valid, but the user may have withdrawn the grant since: no consent on file, no access
    if (grant && !(grant.clientId && (await c.get("repo").hasOAuthConsent(grant.userId, grant.clientId)))) {
      throw new HTTPException(401, { message: "This authorization was revoked" });
    }
    if (grant) {
      const write = !["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !nonMutatingPost(c.req.method, c.req.path);
      if (!grant.scopes.includes(write ? "mcp:write" : "mcp:read") && !(write ? false : grant.scopes.includes("mcp:write"))) {
        throw new HTTPException(403, { message: `This token lacks the ${write ? "mcp:write" : "mcp:read"} scope` });
      }
      identity = { kind: "oauth", clientId: grant.clientId! };
      userId = grant.userId;
      fromKey = true;
      // an agent may be given several workspaces (or all of them): it says which one it works in per request
      const workspaceHeader = c.req.header("x-workspace-id");
      const asked = workspaceHeader?.trim() || undefined;
      if (grant.all) {
        // listing and creating workspaces is how such an agent finds one to name, so those two need no header
        const discovery = c.req.path === "/api/workspaces" && (c.req.method === "GET" || c.req.method === "POST");
        if (!asked && !discovery) throw new HTTPException(403, { message: "This authorization covers every workspace; send the x-workspace-id header" });
        granted = "all";
        orgId = asked;
      } else {
        granted = new Map(grant.workspaces.map((w) => [w.id, w.projects?.length ? w.projects.filter((p) => UUID.test(p)) : null]));
        orgId = workspaceHeader === undefined ? grant.workspaces[0]?.id : asked;
        if (!orgId || !granted.has(orgId)) throw new HTTPException(403, { message: "This authorization does not include that workspace" });
        scope = granted.get(orgId) ?? null;
        if (scope && !scope.length) throw new HTTPException(403, { message: "This authorization has no valid projects" });
      }
    } else if (raw) {
      const res = await auth.api.verifyApiKey({ body: { key: raw } }).catch(() => null);
      if (res?.valid && res.key) {
        identity = { kind: "api-key", credentialId: res.key.id };
        userId = res.key.referenceId;
        fromKey = true;
        const meta = res.key.metadata as { organizationId?: string; projectIds?: unknown } | null;
        orgId = meta?.organizationId;
        // a key limited to some projects: only those, whatever the caller asks for
        if (Array.isArray(meta?.projectIds) && meta.projectIds.length) scope = meta.projectIds.filter((p): p is string => typeof p === "string" && UUID.test(p));
        if (scope && !scope.length) throw new HTTPException(403, { message: "API key has no valid projects" });
      }
    }
  }
  // identity is always set with userId; checking it here narrows its type for the principal below
  if (!userId || !identity) throw new HTTPException(401, { message: "Unauthorized" });

  const repo = c.get("repo");
  const asked = c.req.header("x-project-id") ?? cookieValue(c.req.header("cookie"), "ou_project");
  // "all" is the workspace-wide view: the project is then the usual fallback (a limited key: its first project)
  const allProjects = asked === ALL_PROJECTS;
  const wanted = (allProjects ? undefined : asked) ?? scope?.[0];
  // Sessions and grants can outlive membership; authorize the active workspace against current membership.
  if (orgId && !(await repo.isMember(userId, orgId))) throw new HTTPException(403, { message: "Not a member of this workspace" });
  if (!orgId) {
    orgId = (await repo.anyWorkspaceOf(userId)) ?? undefined;
    if (!orgId) throw new HTTPException(403, { message: "No workspace" });
  }
  const projectId = await cachedProject(repo, orgId, wanted);
  if (scope && !scope.includes(projectId)) throw new HTTPException(403, { message: "API key has no access to this project" });
  c.set("projectId", projectId);
  c.set("allProjects", allProjects);
  c.set("projectScope", scope);
  // a key sees only its own workspace
  c.set("workspaceGrant", granted ?? (fromKey ? new Map([[orgId, scope]]) : null));
  c.set("userId", userId);
  c.set("orgId", orgId);
  c.set("requestPrincipal", Object.freeze({
    ...identity, userId, orgId, projectId, allProjects,
    projectScope: scope ? Object.freeze([...scope]) : null,
  }));
  await next();
});

/** True for workspace owners and admins (by session, API key or agent alike). */
export async function isManager(c: Context<AppEnv>): Promise<boolean> {
  const role = await c.get("repo").memberRole(c.get("userId"), c.get("orgId"));
  return role === "owner" || role === "admin";
}

/**
 * Destructive and configuration-changing actions are for workspace owners and admins; a plain member gets 403.
 * The resource/action role matrix is documented at `/docs/api#permissions`.
 */
export const requireManager = createMiddleware<AppEnv>(async (c, next) => {
  if (!(await isManager(c))) throw new HTTPException(403, { message: "Only workspace owners and admins can do this" });
  await next();
});

/**
 * Writes to project-scoped routes need a project: in the "All projects" view the request would land in the fallback
 * project, which is never what the caller meant. Reads pass.
 */
export const rejectInAllProjects = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get("allProjects") && !["GET", "HEAD", "OPTIONS"].includes(c.req.method)) throw new HTTPException(400, { message: "Choose a project" });
  await next();
});

/** What a list route reads: the active project, or every project the caller may see in the "All projects" view. */
export async function listedProjects(c: Context<AppEnv>): Promise<string | string[]> {
  if (!c.get("allProjects")) return c.get("projectId");
  return (await c.get("repo").listProjects(c.get("orgId"), c.get("projectScope"))).map((p) => p.id);
}

/** Path ids are uuids: anything else is simply not found (instead of a database error surfacing as a 500). */
export const uuidParams = createMiddleware<AppEnv>(async (c, next) => {
  for (const key of ["id", "sid"]) {
    const v = c.req.param(key);
    if (v !== undefined && !UUID.test(v)) return c.json({ error: "Not found" }, 404);
  }
  await next();
});

export function cookieValue(header: string | undefined, name: string) {
  const m = header?.split(/;\s*/).find((p) => p.startsWith(`${name}=`));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : undefined;
}

// each lookup is a database round trip (~350ms to the origin): remember answers briefly per isolate
const projectCache = new Map<string, { id: string; until: number }>();
export const forgetProjects = (orgId: string) => {
  for (const k of projectCache.keys()) if (k.startsWith(orgId + "|")) projectCache.delete(k);
};
async function cachedProject(repo: Repo, orgId: string, wanted?: string) {
  const key = `${orgId}|${wanted ?? ""}`;
  const hit = projectCache.get(key);
  if (hit && hit.until > Date.now()) return hit.id;
  const id = await repo.resolveProject(orgId, wanted);
  projectCache.set(key, { id, until: Date.now() + 30_000 });
  return id;
}
