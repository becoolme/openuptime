import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import type { AppEnv } from "./env";
import { API_BODY_LIMIT_BYTES, API_READ_LIMIT, API_SESSION_READ_LIMIT, API_WRITE_LIMIT, apiBodyLimit, credentialRateLimit, rejectInAllProjects, requireManager, requireOrg, uuidParams } from "./middleware";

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

describe("apiBodyLimit", () => {
  const build = () => {
    const hits: string[] = [];
    const app = new Hono<AppEnv>();
    app.use("*", apiBodyLimit);
    app.post("/api/ordinary", async (c) => {
      hits.push("ordinary");
      await c.req.json();
      return c.json({ ok: true });
    });
    app.post("/api/monitors/import", async (c) => {
      hits.push("import");
      await c.req.json();
      return c.json({ ok: true });
    });
    const send = (path: string, size: number, method = "POST") =>
      app.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(size) }) });
    return { hits, post: send, send, app };
  };

  it("rejects an oversized ordinary JSON body with 413 before the handler parses it", async () => {
    const { hits, post } = build();
    const res = await post("/api/ordinary", API_BODY_LIMIT_BYTES);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Request body too large" });
    expect(hits).toEqual([]);
  });

  it("accepts ordinary bodies within the cap and leaves monitor imports to their larger route limit", async () => {
    const { hits, post } = build();
    expect((await post("/api/ordinary", 100)).status).toBe(200);
    expect((await post("/api/monitors/import", API_BODY_LIMIT_BYTES)).status).toBe(200);
    expect(hits).toEqual(["ordinary", "import"]);
  });

  it("exempts only exact POST import paths", async () => {
    const { hits, send } = build();
    expect((await send("/api/monitors/import/", API_BODY_LIMIT_BYTES)).status).toBe(413);
    expect((await send("/api/monitors/import", API_BODY_LIMIT_BYTES, "PUT")).status).toBe(413);
    expect(hits).toEqual([]);
  });

  it("caps a streamed body when no content-length header is present", async () => {
    const { hits, app } = build();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ pad: "x".repeat(API_BODY_LIMIT_BYTES) })));
        controller.close();
      },
    });
    const req = new Request("http://localhost/api/ordinary", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(req.headers.has("content-length")).toBe(false);
    const res = await app.request(req);
    expect(res.status).toBe(413);
    expect(hits).toEqual([]);
  });

  it("is wired in front of the real auth handler", async () => {
    const close = vi.fn(async () => {});
    const database = {
      repo: {},
      authDatabase: {},
      migrate: async () => [],
      query: async () => [],
      close,
    };
    const app = createApp((() => database) as never);
    const res = await app.fetch(new Request("http://localhost/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(API_BODY_LIMIT_BYTES) }),
    }), { DATABASE_URL: "postgres://unused", BETTER_AUTH_SECRET: "x".repeat(32), BETTER_AUTH_URL: "http://localhost", WEB_ORIGIN: "http://localhost" } as never);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Request body too large" });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("applies through the Node request listener too", async () => {
    const app = new Hono<AppEnv>();
    let hit = false;
    app.use("*", apiBodyLimit);
    app.post("/api/ordinary", async (c) => {
      hit = true;
      await c.req.json();
      return c.json({ ok: true });
    });
    const listener = getRequestListener((req) => app.fetch(req, {} as never));
    const server = createServer(listener);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/ordinary`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(API_BODY_LIMIT_BYTES) }),
      });
      expect(res.status).toBe(413);
      expect(hit).toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("credentialRateLimit", () => {
  const build = () => {
    const counts = new Map<string, number>();
    const repo = {
      withinLimit: async (key: string, limit: number) => {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return count <= limit;
      },
    };
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("repo", repo as never);
      c.set("userId", "user-1");
      const askedKind = c.req.header("x-test-kind");
      const kind = askedKind === "session" || askedKind === "oauth" ? askedKind : "api-key";
      const credential = c.req.header("x-test-key") ?? "key-a";
      const userId = c.req.header("x-test-user") ?? "user-1";
      c.set("requestPrincipal", {
        ...(kind === "session" ? { kind, sessionId: credential } : kind === "oauth" ? { kind, clientId: credential } : { kind, credentialId: credential }),
        userId,
        orgId: "org",
        projectId: "project",
        allProjects: false,
        projectScope: null,
      } as never);
      await next();
    });
    app.use("/api/*", credentialRateLimit);
    app.get("/api/monitors", (c) => c.json([]));
    app.post("/api/monitors", (c) => c.json({ ok: true }, 201));
    return { app, counts };
  };

  it("limits expensive authenticated GETs per API key credential", async () => {
    const { app, counts } = build();
    for (let i = 0; i < API_READ_LIMIT; i++) expect((await app.request("/api/monitors")).status).toBe(200);
    expect((await app.request("/api/monitors")).status).toBe(429);
    expect([...counts.keys()]).toEqual(["api:read:key:key-a"]);
    expect((await app.request("/api/monitors", { headers: { "x-test-key": "key-b" } })).status).toBe(200);
  });

  it("keys browser sessions by their session credential, not only by the shared user", async () => {
    const { app, counts } = build();
    const session = (id: string) => app.request("/api/monitors", { headers: { "x-test-kind": "session", "x-test-key": id } });
    expect((await session("session-a")).status).toBe(200);
    expect((await session("session-b")).status).toBe(200);
    expect([...counts.keys()]).toEqual(["api:read:session:session-a", "api:read:session:session-b"]);
  });

  it("gives a browser session the larger dashboard read window", async () => {
    const { app } = build();
    const session = () => app.request("/api/monitors", { headers: { "x-test-kind": "session", "x-test-key": "session-a" } });
    for (let i = 1; i < API_SESSION_READ_LIMIT; i++) await session();
    expect((await session()).status).toBe(200);
    expect((await session()).status).toBe(429);
  });

  it("keys authorized agents by OAuth client and user", async () => {
    const { app, counts } = build();
    const agent = (client: string, user = "user-1") => app.request("/api/monitors", { headers: { "x-test-kind": "oauth", "x-test-key": client, "x-test-user": user } });
    expect((await agent("client-a")).status).toBe(200);
    expect((await agent("client-b")).status).toBe(200);
    expect((await agent("client-a", "user-2")).status).toBe(200);
    expect([...counts.keys()]).toEqual(["api:read:oauth:client-a:user-1", "api:read:oauth:client-b:user-1", "api:read:oauth:client-a:user-2"]);
  });

  it("uses a separate write window for the same credential", async () => {
    const { app } = build();
    for (let i = 0; i < API_READ_LIMIT; i++) expect((await app.request("/api/monitors")).status).toBe(200);
    expect((await app.request("/api/monitors")).status).toBe(429);
    expect((await app.request("/api/monitors", { method: "POST" })).status).toBe(201);
    for (let i = 1; i < API_WRITE_LIMIT; i++) expect((await app.request("/api/monitors", { method: "POST" })).status).toBe(201);
    expect((await app.request("/api/monitors", { method: "POST" })).status).toBe(429);
  });
});
