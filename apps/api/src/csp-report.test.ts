import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app";

// The report endpoint answers before the database middleware runs, so the tests use an openDatabase
// that fails the test if it is ever called.
const app = createApp((() => {
  throw new Error("csp-report must not open a database");
}) as never);
const env = { DATABASE_URL: "postgres://unused", BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123" };
const ORIGIN = "http://localhost:8787";
const post = (body: string | object, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`${ORIGIN}/api/csp-report`, {
    method: "POST",
    headers: { "content-type": "application/csp-report", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }), env as never);

describe("/api/csp-report", () => {
  it("accepts a report and logs it without query strings", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await post({ "csp-report": { "document-uri": "https://app.example/reset-password?token=secret123", "violated-directive": "script-src", "blocked-uri": "https://evil.example/x.js?tracking=1" } });
    expect(res.status).toBe(204);
    expect(log).toHaveBeenCalledOnce();
    const line = log.mock.calls[0][0] as string;
    expect(line).toContain("script-src");
    expect(line).toContain("app.example/reset-password");
    expect(line).not.toContain("secret123");
    expect(line).not.toContain("tracking=1");
    log.mockRestore();
  });
  it("logs non-http(s) blocked URIs as their scheme only", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await post({ "csp-report": { "document-uri": "https://app.example/docs", "violated-directive": "img-src", "blocked-uri": "data:text/html;base64,PGgxPnNlY3JldDwvaDE+" } });
    const line = log.mock.calls[0][0] as string;
    expect(line).toContain("data:");
    expect(line).not.toContain("base64");
    log.mockRestore();
  });
  it("answers 204 to malformed bodies and 413 to oversized ones", async () => {
    expect((await post("not json")).status).toBe(204);
    expect((await post({})).status).toBe(204);
    expect((await post("{}", { "content-length": "9999" })).status).toBe(413);
  });
  it("refuses an oversized body that arrives without a length", async () => {
    const chunk = new TextEncoder().encode("x".repeat(4096));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({ pull(ctl) { if (sent++ < 4) ctl.enqueue(chunk); else ctl.close(); } });
    const res = await app.fetch(new Request(`${ORIGIN}/api/csp-report`, {
      method: "POST", headers: { "content-type": "application/csp-report" }, body, duplex: "half",
    } as RequestInit), env as never);
    expect(res.status).toBe(413);
  });
});
