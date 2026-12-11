import { openDatabase } from "@openuptime/db-pg";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { passkeyOrigin } from "./auth";

// Runs only when TEST_DATABASE_URL points at a database (shared with the other end-to-end tests).
const url = process.env.TEST_DATABASE_URL;
const API = "http://localhost:8787";
const WEB = "http://localhost:4321";
const env = { DATABASE_URL: url, BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123", BETTER_AUTH_URL: API, WEB_ORIGIN: WEB, CRON_SECRET: "cron" };

describe("passkeyOrigin", () => {
  it("uses the web origin, and the API's own when none is set", () => {
    expect(passkeyOrigin({ WEB_ORIGIN: "https://app.example.test", BETTER_AUTH_URL: "https://api.example.test" }).hostname).toBe("app.example.test");
    expect(passkeyOrigin({ WEB_ORIGIN: "", BETTER_AUTH_URL: "https://api.example.test" }).origin).toBe("https://api.example.test");
  });
});

describe.skipIf(!url)("passkeys", () => {
  const app = createApp(openDatabase);
  const raw = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${API}${path}`, init), env as never);

  it("offers registration and sign-in for the web origin, and only to a signed-in user for registration", async () => {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });

    // anyone may start a passkey sign-in; the relying party is the web app's host, not the API's
    const auth = await raw("/api/auth/passkey/generate-authenticate-options", { headers: { origin: WEB } });
    expect(auth.status).toBe(200);
    expect(((await auth.json()) as { rpId: string }).rpId).toBe("localhost");

    // registering a passkey needs a session
    expect((await raw("/api/auth/passkey/generate-register-options", { headers: { origin: WEB } })).status).toBe(401);

    const email = `passkey-${Date.now()}@example.com`;
    const up = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json", origin: WEB },
      body: JSON.stringify({ email, password: "correct horse battery", name: "Ada" }),
    });
    expect(up.status).toBe(200);
    const cookie = up.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    // until the email is verified, no passkey can be added: a pre-registered address must not keep a key to the account
    const early = await raw("/api/auth/passkey/generate-register-options", { headers: { cookie, origin: WEB } });
    expect(early.status).toBe(403);
    expect(((await early.json()) as { code: string }).code).toBe("EMAIL_NOT_VERIFIED");
    const db = openDatabase(url!, { max: 1 });
    await db.query(`update "user" set email_verified = true where email = $1`, [email]);
    await db.close();

    const reg = await raw("/api/auth/passkey/generate-register-options", { headers: { cookie, origin: WEB } });
    expect(reg.status).toBe(200);
    const options = (await reg.json()) as { rp: { id: string; name: string }; user: { name: string } };
    expect(options.rp).toEqual({ id: "localhost", name: "OpenUptime" });
    expect(options.user.name).toBe(email);

    const list = await raw("/api/auth/passkey/list-user-passkeys", { headers: { cookie, origin: WEB } });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([]);
  });
});
