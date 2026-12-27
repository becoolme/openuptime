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
    const authOptions = (await auth.json()) as { rpId: string; userVerification: string };
    expect(authOptions.rpId).toBe("localhost");
    // a passkey sign-in skips the second step, so the device must check a fingerprint, face or PIN
    expect(authOptions.userVerification).toBe("required");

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
    const options = (await reg.json()) as { rp: { id: string; name: string }; user: { name: string }; authenticatorSelection: { residentKey: string; userVerification: string } };
    expect(options.rp).toEqual({ id: "localhost", name: "OpenUptime" });
    expect(options.authenticatorSelection.userVerification).toBe("required");
    // sign-in takes no email, so only a passkey that knows its account (discoverable) can be used later
    expect(options.authenticatorSelection.residentKey).toBe("required");
    expect(options.user.name).toBe(email);

    const list = await raw("/api/auth/passkey/list-user-passkeys", { headers: { cookie, origin: WEB } });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([]);
  });

  it("refuses a passkey that does not verify the user, when added and when signing in", async () => {
    await raw("/internal/migrate", { method: "POST", headers: { "x-cron-secret": "cron" } });
    const email = `passkey-uv-${Date.now()}@example.com`;
    const up = await raw("/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json", origin: WEB },
      body: JSON.stringify({ email, password: "correct horse battery", name: "Ada" }),
    });
    const session = cookiesOf(up);
    const db = openDatabase(url!, { max: 1 });
    await db.query(`update "user" set email_verified = true where email = $1`, [email]);
    await db.close();

    const key = await SoftKey.create();
    const register = async (flags: number) => {
      const opts = await raw("/api/auth/passkey/generate-register-options", { headers: { cookie: session, origin: WEB } });
      const { challenge } = (await opts.json()) as { challenge: string };
      return raw("/api/auth/passkey/verify-registration", {
        method: "POST", headers: { "content-type": "application/json", origin: WEB, cookie: `${session}; ${cookiesOf(opts)}` },
        body: JSON.stringify({ response: await key.attest(challenge, flags) }),
      });
    };
    // a touch without a PIN or biometric (user present, not verified) is one factor only
    const bare = await register(UP);
    expect(bare.status).toBe(403);
    expect(((await bare.json()) as { code: string }).code).toBe("USER_VERIFICATION_REQUIRED");
    expect((await register(UP | UV)).status).toBe(200);

    const signIn = async (flags: number) => {
      const opts = await raw("/api/auth/passkey/generate-authenticate-options", { headers: { origin: WEB } });
      const { challenge } = (await opts.json()) as { challenge: string };
      return raw("/api/auth/passkey/verify-authentication", {
        method: "POST", headers: { "content-type": "application/json", origin: WEB, cookie: cookiesOf(opts) },
        body: JSON.stringify({ response: await key.assert(challenge, flags) }),
      });
    };
    const bareSignIn = await signIn(UP);
    expect(bareSignIn.status).toBe(401);
    expect(((await bareSignIn.json()) as { code: string }).code).toBe("USER_VERIFICATION_REQUIRED");
    expect(bareSignIn.headers.getSetCookie().some((c) => c.includes("session_token=") && !c.includes("Max-Age=0"))).toBe(false);
    const ok = await signIn(UP | UV);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { user: { email: string } }).user.email).toBe(email);
  });
});

const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

// authenticator data flags: user present, user verified (fingerprint, face or PIN), attested credential data included
const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

/** A software authenticator (ES256, "none" attestation), enough to drive the server's checks end to end. */
class SoftKey {
  private counter = 0;
  private constructor(private keys: CryptoKeyPair, private id: Uint8Array, private x: Uint8Array, private y: Uint8Array) {}

  static async create() {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
    return new SoftKey(keys, crypto.getRandomValues(new Uint8Array(16)), raw.slice(1, 33), raw.slice(33, 65));
  }

  async attest(challenge: string, flags: number) {
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, this.x], [-3, this.y]]));
    const credential = concat(new Uint8Array(16), new Uint8Array([0, this.id.length]), this.id, cose);
    const authData = concat(await this.authData(flags | AT), credential);
    const attestationObject = cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    return {
      id: b64url(this.id), rawId: b64url(this.id), type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64url(clientData("webauthn.create", challenge)), attestationObject: b64url(attestationObject), transports: ["internal"] },
    };
  }

  async assert(challenge: string, flags: number) {
    const data = clientData("webauthn.get", challenge);
    const authData = await this.authData(flags);
    const signed = concat(authData, new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.keys.privateKey, signed));
    return {
      id: b64url(this.id), rawId: b64url(this.id), type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64url(data), authenticatorData: b64url(authData), signature: b64url(der(sig)) },
    };
  }

  private async authData(flags: number) {
    const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("localhost")));
    const n = ++this.counter;
    return concat(rpIdHash, new Uint8Array([flags, n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]));
  }
}

const clientData = (type: string, challenge: string) => new TextEncoder().encode(JSON.stringify({ type, challenge, origin: WEB, crossOrigin: false }));
const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

/** WebCrypto signs ECDSA as r||s; WebAuthn carries it as an ASN.1 DER sequence. */
function der(sig: Uint8Array) {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const v = b.slice(i);
    return concat(new Uint8Array([2, v[0]! & 0x80 ? v.length + 1 : v.length]), v[0]! & 0x80 ? new Uint8Array([0]) : new Uint8Array(), v);
  };
  const body = concat(int(sig.slice(0, 32)), int(sig.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

/** Just enough CBOR for a COSE key and an attestation object: small integers, text, bytes and maps. */
function cbor(v: unknown): Uint8Array {
  const head = (major: number, n: number) =>
    n < 24 ? new Uint8Array([(major << 5) | n]) : n < 256 ? new Uint8Array([(major << 5) | 24, n]) : new Uint8Array([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") { const b = new TextEncoder().encode(v); return concat(head(3, b.length), b); }
  if (v instanceof Uint8Array) return concat(head(2, v.length), v);
  if (v instanceof Map) return concat(head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)]));
  throw new Error("unsupported CBOR value");
}
