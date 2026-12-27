import { openDatabase } from "@openuptime/db-pg";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";

const url = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:8787";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "matrix-test-secret-not-for-production", BETTER_AUTH_URL: origin, WEB_ORIGIN: origin };

describe.skipIf(!url)("authorization matrix behavior", () => {
  it("keeps structure and alert suppression owner/admin-only while members operate incidents and monitors", async () => {
    const db = openDatabase(url!, { max: 1 });
    await db.migrate();
    const app = createApp(openDatabase);
    const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${origin}${path}`, init), env as never);
    const call = async (cookie: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await raw(`/api${path}`, {
        method, headers: { cookie, origin, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) as any, cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
    };
    const signup = async (name: string) => {
      const email = `${name}-${crypto.randomUUID()}@example.com`;
      const r = await call("", "POST", "/auth/sign-up/email", { email, name, password: "correct horse battery" });
      expect(r.status).toBe(200);
      await db.query(`update "user" set email_verified = true where id = $1`, [r.body.user.id]);
      const login = await call("", "POST", "/auth/sign-in/email", { email, password: "correct horse battery" });
      expect(login.status).toBe(200);
      return { email, id: r.body.user.id, cookie: login.cookie };
    };
    try {
      const owner = await signup("matrix-owner");
      const invited = await signup("matrix-member");
      const orgId = (await call(owner.cookie, "GET", "/me")).body.organization.id;
      const invite = await call(owner.cookie, "POST", "/auth/organization/invite-member", { organizationId: orgId, email: invited.email, role: "member" });
      expect(invite.status).toBe(200);
      expect((await call(invited.cookie, "POST", "/auth/organization/accept-invitation", { invitationId: invite.body.id })).status).toBe(200);
      const active = await call(invited.cookie, "POST", "/auth/organization/set-active", { organizationId: orgId });
      expect(active.status).toBe(200);
      const member = { ...invited, cookie: active.cookie || invited.cookie };
      const projectId = (await call(member.cookie, "GET", "/me")).body.projectId as string;
      const startsAt = new Date(Date.now() + 3600_000).toISOString();
      const endsAt = new Date(Date.now() + 7200_000).toISOString();

      // Member sessions cannot create the structures a manager would later have to clean up.
      for (const [path, body] of [
        ["/projects", { name: "Member project" }],
        ["/status-pages", { slug: `member-${crypto.randomUUID().slice(0, 8)}`, title: "Member page" }],
        ["/maintenance", { name: "Member maintenance", startsAt, endsAt }],
      ] as const) {
        const denied = await call(member.cookie, "POST", path, body);
        expect([path, denied.status, denied.body?.error]).toEqual([path, 403, "Only workspace owners and admins can do this"]);
      }

      // Server mute is implemented as a maintenance window, so it follows the same role.
      const agentKey = (await call(owner.cookie, "GET", "/servers/agent-key")).body.key as string;
      const report = await raw("/api/agent/report", {
        method: "POST", headers: { authorization: `Bearer ${agentKey}`, "content-type": "application/json" },
        body: JSON.stringify({ version: "0.1.0", machineId: `matrix-${crypto.randomUUID().slice(0, 12)}`, hostname: "matrix-host", host: { os: "linux", cores: 2 }, metrics: { cpu: 2, memUsed: 1e9 } }),
      });
      expect(report.status).toBe(200);
      const serverId = (await call(owner.cookie, "GET", "/servers")).body.servers[0].id as string;
      expect((await call(member.cookie, "POST", `/servers/${serverId}/mute`, { minutes: 5 })).status).toBe(403);
      expect((await call(owner.cookie, "POST", `/servers/${serverId}/mute`, { minutes: 5 })).status).toBe(200);
      expect((await call(member.cookie, "DELETE", `/servers/${serverId}/mute`)).status).toBe(403);
      expect((await call(owner.cookie, "DELETE", `/servers/${serverId}/mute`)).status).toBe(200);

      // The same actions still work for the workspace owner.
      expect((await call(owner.cookie, "POST", "/projects", { name: "Owner project" })).status).toBe(201);
      expect((await call(owner.cookie, "POST", "/status-pages", { slug: `owner-${crypto.randomUUID().slice(0, 8)}`, title: "Owner page" })).status).toBe(201);
      expect((await call(owner.cookie, "POST", "/maintenance", { name: "Owner maintenance", startsAt, endsAt })).status).toBe(201);

      // Members remain trusted operators of existing monitoring and incident response.
      expect((await call(member.cookie, "POST", "/monitors", { name: "Member heartbeat", type: "heartbeat", intervalSec: 3600 })).status).toBe(201);
      expect((await call(member.cookie, "POST", "/incidents", { title: "Member investigation" })).status).toBe(201);

      // API keys inherit their owner's role; project scope narrows data access but never widens it.
      const createKey = async (cookie: string, name: string) => {
        const r = await call(cookie, "POST", "/auth/api-key/create", { name, metadata: { organizationId: orgId, projectIds: [projectId] } });
        expect(r.status).toBe(200);
        return r.body.key as string;
      };
      const keyCall = async (key: string, method: string, path: string, body?: unknown) => {
        const r = await raw(`/api${path}`, {
          method, headers: { "x-api-key": key, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: r.status, body: await r.json().catch(() => null) as any };
      };
      const ownerKey = await createKey(owner.cookie, "owner scoped");
      const memberKey = await createKey(member.cookie, "member scoped");
      expect((await keyCall(ownerKey, "POST", "/maintenance", { name: "Scoped owner maintenance", startsAt, endsAt })).status).toBe(201);
      const memberMaintenance = await keyCall(memberKey, "POST", "/maintenance", { name: "Scoped member maintenance", startsAt, endsAt });
      expect(memberMaintenance.status).toBe(403);
      const scopedProject = await keyCall(ownerKey, "POST", "/projects", { name: "Scoped project" });
      expect(scopedProject.status).toBe(403);
    } finally {
      await db.close(1);
    }
  });
});
