import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "./env";
import { rejectInAllProjects, requireManager, requireOrg, uuidParams } from "./middleware";

const call = async (role: string | null) => {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("repo", { memberRole: async () => role } as never);
    c.set("userId", "u");
    c.set("orgId", "o");
    await next();
  });
  app.delete("/x", requireManager, (c) => c.body(null, 204));
  app.onError((e, c) => c.json({ error: e.message }, (e as { status?: 403 }).status ?? 500));
  return (await app.request("/x", { method: "DELETE" })).status;
};

describe("requireManager", () => {
  it("lets owners and admins through, not members or outsiders", async () => {
    expect(await call("owner")).toBe(204);
    expect(await call("admin")).toBe(204);
    expect(await call("member")).toBe(403);
    expect(await call(null)).toBe(403);
  });
});

describe("uuidParams", () => {
  const app = new Hono<AppEnv>()
    .get("/m/:id", uuidParams, (c) => c.json({ id: c.req.param("id") }))
    .get("/p/:id/s/:sid", uuidParams, (c) => c.json({ ok: true }));
  const id = "7f1d2c4e-0b6a-4d5e-9a3f-1c2b3d4e5f60";

  it("answers 404 for ids that are not uuids instead of reaching the database", async () => {
    expect((await app.request(`/m/${id}`)).status).toBe(200);
    expect((await app.request("/m/not-a-uuid")).status).toBe(404);
    expect((await app.request("/m/1")).status).toBe(404);
    expect((await app.request(`/p/${id}/s/${id}`)).status).toBe(200);
    expect((await app.request(`/p/${id}/s/x`)).status).toBe(404);
  });
});

describe("rejectInAllProjects", () => {
  const run = async (all: boolean, method: string) => {
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("allProjects", all);
      await next();
    });
    app.use("/x/*", rejectInAllProjects);
    app.all("/x/y", (c) => c.body(null, 204));
    app.onError((e, c) => c.json({ error: e.message }, (e as { status?: 400 }).status ?? 500));
    const res = await app.request("/x/y", { method });
    return [res.status, ((await res.json().catch(() => null)) as { error?: string } | null)?.error];
  };
  it("refuses writes in the all view and lets reads and single-project writes through", async () => {
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(await run(true, m)).toEqual([400, "Choose a project"]);
    expect((await run(true, "GET"))[0]).toBe(204);
    for (const m of ["GET", "POST", "PATCH", "DELETE"]) expect((await run(false, m))[0]).toBe(204);
  });
});

describe("requireOrg with OAuth workspace grants", () => {
  const ORIGIN = "http://localhost:8787";

  async function fixture(claims: Record<string, unknown> = { scope: "mcp:read", all_workspaces: true, azp: "client-1" }) {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "middleware-test";
    jwk.alg = "RS256";
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "middleware-test" })
      .setSubject("user-1")
      .setIssuer(`${ORIGIN}/api/auth`)
      .setAudience(`${ORIGIN}/api/mcp`)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    const repoCalls: string[] = [];
    const repo = {
      hasOAuthConsent: async () => true,
      isMember: async () => true,
      anyWorkspaceOf: async () => {
        repoCalls.push("anyWorkspaceOf");
        return "fallback-workspace";
      },
      resolveProject: async () => "project-1",
    };
    const auth = { api: { getSession: async () => null, getJwks: async () => ({ keys: [jwk] }) } };
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("repo", repo as never);
      c.set("auth", auth as never);
      await next();
    });
    app.get("/x", requireOrg, (c) => c.json({ orgId: c.get("orgId"), grant: c.get("workspaceGrant") }));
    app.onError((e, c) => {
      const status = (e as { status?: number }).status;
      return c.json({ error: e.message }, status === 401 || status === 403 ? status : 500);
    });
    const request = (headers: Record<string, string>) =>
      app.fetch(new Request(`${ORIGIN}/x`, { headers: { ...headers, authorization: `Bearer ${token}` } }), { BETTER_AUTH_URL: ORIGIN } as never);
    return { request, repoCalls };
  }

  it("refuses to fall back to an arbitrary workspace when none is named", async () => {
    const { request, repoCalls } = await fixture();
    const res = await request({});
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "This authorization covers every workspace; send the x-workspace-id header" });
    expect(repoCalls).toEqual([]);
  });

  it("treats a blank workspace header as no choice", async () => {
    const { request } = await fixture();
    expect((await request({ "x-workspace-id": "  " })).status).toBe(403);
  });

  it("does not turn a blank explicit workspace into the fallback of a limited grant", async () => {
    const { request } = await fixture({ scope: "mcp:read", azp: "client-1", workspaces: [{ id: "workspace-1" }] });
    expect((await request({ "x-workspace-id": "  " })).status).toBe(403);
    const implicit = await request({});
    expect(implicit.status).toBe(200);
    expect(await implicit.json()).toMatchObject({ orgId: "workspace-1" });
  });

  it("uses the explicitly named workspace", async () => {
    const { request } = await fixture();
    const res = await request({ "x-workspace-id": "workspace-1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ orgId: "workspace-1", grant: "all" });
  });
});
