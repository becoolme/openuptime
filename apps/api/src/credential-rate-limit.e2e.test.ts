import { openDatabase } from "@openuptime/db-pg";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { API_READ_LIMIT, API_SESSION_READ_LIMIT } from "./middleware";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "rate-limit-test-secret-not-for-production", BETTER_AUTH_URL: origin, WEB_ORIGIN: origin };

describe.skipIf(!url)("credentialRateLimit end to end", () => {
  it("enforces the read window for real session and API-key credentials independently", async () => {
    const db = openDatabase(url!, { max: 1 });
    await db.migrate();
    const app = createApp(openDatabase);
    const call = (path: string, options: RequestInit = {}) => app.fetch(new Request(`${origin}/api${path}`, options), env as never);
    const json = (cookie: string, body: unknown) => ({
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    try {
      const email = `rate-${crypto.randomUUID()}@example.com`;
      const signup = await call("/auth/sign-up/email", json("", { email, name: "Rate", password: "correct horse battery" }));
      expect(signup.status).toBe(200);
      const cookie = signup.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
      const me = await (await call("/me", { headers: { cookie } })).json() as { userId: string; organization: { id: string } };
      const seedCounter = (key: string, limit = API_READ_LIMIT) =>
        db.query("insert into rate_limit (key, window_start, count) values ($1, now(), $2) on conflict (key) do update set window_start = now(), count = $2", [key, limit - 1]);
      const sessions = await db.query<{ id: string }>(`select id from "session" where user_id = $1`, [me.userId]);
      expect(sessions).toHaveLength(1);
      await seedCounter(`api:read:session:${sessions[0].id}`, API_SESSION_READ_LIMIT);
      expect((await call("/monitors", { headers: { cookie } })).status).toBe(200);
      expect((await call("/monitors", { headers: { cookie } })).status).toBe(429);

      // previews run while someone types, so they must not use up the allowance for saving
      await seedCounter(`api:write:session:${sessions[0].id}`, 121);
      await db.query("update rate_limit set count = 0 where key = $1", [`api:read:session:${sessions[0].id}`]);
      expect((await call("/channels/preview", json(cookie, { type: "slack" }))).status).toBe(200);
      expect((await call("/projects", json(cookie, { name: "Over the limit" }))).status).toBe(429);
      await db.query("delete from rate_limit where key = $1", [`api:write:session:${sessions[0].id}`]);

      const createKey = async (name: string) => {
        const res = await call("/auth/api-key/create", json(cookie, { name, metadata: { organizationId: me.organization.id } }));
        expect(res.status).toBe(200);
        return await res.json() as { id: string; key: string };
      };
      const limited = await createKey("limited");
      const other = await createKey("other");
      await seedCounter(`api:read:key:${limited.id}`);

      expect((await call("/monitors", { headers: { "x-api-key": limited.key } })).status).toBe(200);
      const blocked = await call("/monitors", { headers: { "x-api-key": limited.key } });
      expect(blocked.status).toBe(429);
      expect(await blocked.json()).toEqual({ error: "Too many requests, try again later" });
      expect((await call("/monitors", { headers: { "x-api-key": other.key } })).status).toBe(200);
    } finally {
      await db.close(1);
    }
  });
});
