import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_BODY_BYTES, MAX_EXCHANGE_BYTES, runCheck, type CheckInput } from "./checker";
import { configureNetGuard } from "./netguard";

// these tests talk to servers on 127.0.0.1; the guard has its own tests in netguard.test.ts
beforeAll(() => configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" }));
afterAll(() => configureNetGuard({}));

describe("unknown check types", () => {
  it("fails closed instead of reporting the target up", async () => {
    const r = await runCheck({ type: "bogus" as never, target: "https://93.184.216.34/", method: "GET", expectedStatus: 200, timeoutMs: 1000 });
    expect(r).toMatchObject({ ok: false, error: "unsupported type" });
    expect(typeof r.latencyMs).toBe("number");
  });
});

describe("http keyword checks", () => {
  const server = createServer((req, res) => {
    if (req.url === "/echo") return res.end(JSON.stringify(req.headers["x-token"] ?? ""));
    res.end("<h1>hello world</h1>");
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  const check = (over: Partial<CheckInput> & { path?: string }) =>
    runCheck({ type: "http", target: base + (over.path ?? "/"), method: "GET", expectedStatus: 200, timeoutMs: 3000, ...over });

  it("passes when the keyword is present", async () => expect((await check({ keyword: "hello" })).ok).toBe(true));
  it("fails when the keyword is missing", async () => {
    const r = await check({ keyword: "goodbye" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not found/);
  });
  it("supports absent mode", async () => {
    expect((await check({ keyword: "hello", keywordMode: "absent" })).ok).toBe(false);
    expect((await check({ keyword: "goodbye", keywordMode: "absent" })).ok).toBe(true);
  });
  it("supports pattern modes", async () => {
    expect((await check({ keyword: "h[aeiou]llo", keywordMode: "matches" })).ok).toBe(true);
    expect(await check({ keyword: "^goodbye", keywordMode: "matches" })).toMatchObject({ ok: false, error: "No match for /^goodbye/ in response" });
    expect((await check({ keyword: "h.llo", keywordMode: "not_matches" })).ok).toBe(false);
    expect((await check({ keyword: "(?i)GOODBYE", keywordMode: "not_matches" })).ok).toBe(true);
  });
  it("sends custom headers", async () => {
    const r = await check({ path: "/echo", keyword: "secret-1", headers: { "x-token": "secret-1" } });
    expect(r.ok).toBe(true);
  });
});

describe("http JSON assertions", () => {
  const server = createServer((req, res) => {
    if (req.url === "/big") return res.end(JSON.stringify({ pad: "x".repeat(MAX_BODY_BYTES), status: "ok" }));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ status: "ok", count: 3 }));
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());
  const check = (over: Partial<CheckInput> & { path?: string }) =>
    runCheck({ type: "http", target: base + (over.path ?? "/"), method: "GET", expectedStatus: 200, timeoutMs: 3000, ...over });

  it("passes and fails on the body's values", async () => {
    expect((await check({ jsonAssertions: [{ path: "$.status", op: "equals", value: "ok" }, { path: "$.count", op: "greater_than", value: "2" }] })).ok).toBe(true);
    const r = await check({ jsonAssertions: [{ path: "$.count", op: "less_than", value: "2" }] });
    expect(r).toMatchObject({ ok: false, error: 'Expected JSON $.count to be less than "2", got 3' });
  });
  it("fails a HEAD check that has assertions, since there is no body to read", async () => {
    const r = await check({ method: "HEAD", jsonAssertions: [{ path: "$.status", op: "equals", value: "ok" }] });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/need a response body/) });
    expect((await check({ method: "HEAD" })).ok).toBe(true);
  });
  it("says a body was too large rather than malformed", async () => {
    const r = await check({ path: "/big", jsonAssertions: [{ path: "$.status", op: "exists", value: "" }] });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/larger than 1 MB/) });
  });
});

describe("database probes", () => {
  type Handler = (s: import("node:net").Socket) => void;
  const servers: import("node:net").Server[] = [];
  async function fake(h: Handler) {
    const { createServer: tcp } = await import("node:net");
    const s = tcp((socket) => {
      socket.on("error", () => {});
      h(socket);
    });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    servers.push(s);
    return `127.0.0.1:${(s.address() as AddressInfo).port}`;
  }
  afterAll(() => servers.forEach((s) => s.close()));
  const probe = (type: CheckInput["type"], target: string) =>
    runCheck({ type, target, method: "GET", expectedStatus: 200, timeoutMs: 2000 });

  it("tcp: leaves no timeout timer behind after a quick answer", async () => {
    const t = await fake((s) => s.end());
    const before = (process as unknown as { getActiveResourcesInfo(): string[] }).getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    expect((await probe("tcp", t)).ok).toBe(true);
    const after = (process as unknown as { getActiveResourcesInfo(): string[] }).getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    expect(after).toBeLessThanOrEqual(before);
  });
  it("postgres: answers the SSLRequest", async () => {
    const t = await fake((s) => s.once("data", () => s.end("N")));
    expect((await probe("postgres", t)).ok).toBe(true);
  });
  it("postgres: rejects a server that speaks something else", async () => {
    const t = await fake((s) => s.once("data", () => s.end("HTTP/1.1 400 Bad Request\r\n\r\n")));
    expect((await probe("postgres", t)).ok).toBe(false);
  });
  it("mysql: accepts a protocol 10 handshake", async () => {
    const t = await fake((s) => s.write(Buffer.from([0x20, 0, 0, 0, 0x0a, 0x38, 0x2e, 0x30, 0])));
    expect((await probe("mysql", t)).ok).toBe(true);
  });
  it("mysql: reports an error packet", async () => {
    const t = await fake((s) => s.write(Buffer.concat([Buffer.from([0x20, 0, 0, 0, 0xff, 0x6a, 0x04, 0x23]), Buffer.from("Host is blocked")])));
    const r = await probe("mysql", t);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/blocked/);
  });
  it("redis: PONG and NOAUTH are up, anything else is down", async () => {
    const pong = await fake((s) => s.once("data", () => s.write("+PONG\r\n")));
    const noauth = await fake((s) => s.once("data", () => s.write("-NOAUTH Authentication required.\r\n")));
    const bad = await fake((s) => s.once("data", () => s.write("-DENIED protected mode\r\n")));
    expect((await probe("redis", pong)).ok).toBe(true);
    expect((await probe("redis", noauth)).ok).toBe(true);
    expect((await probe("redis", bad)).ok).toBe(false);
  });

  it("redis: stops a newline-free stream at the byte cap", async () => {
    const t = await fake((s) => {
      const timer = setInterval(() => {
        if (!s.destroyed) s.write("x".repeat(4096));
      }, 1);
      s.once("close", () => clearInterval(timer));
      s.once("error", () => clearInterval(timer));
    });
    const started = Date.now();
    const r = await probe("redis", t);
    expect(r.ok).toBe(false);
    expect(r.error).toBe(`Reply is larger than ${MAX_EXCHANGE_BYTES / 1024} KiB`);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("fails when nothing listens", async () => {
    expect((await probe("redis", "127.0.0.1:1")).ok).toBe(false);
  });
});

describe("response body budget", () => {
  const server = createServer((req, res) => {
    if (req.url === "/big") {
      // 3 MB, with the keyword only after the first megabyte
      res.write("a".repeat(MAX_BODY_BYTES));
      res.end("b".repeat(2_000_000) + "needle");
      return;
    }
    if (req.url === "/edge") return res.end("x".repeat(MAX_BODY_BYTES - 6) + "needle");
    res.end("x");
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());
  const check = (path: string, keyword: string) => runCheck({ type: "http", target: base + path, method: "GET", expectedStatus: 200, timeoutMs: 3000, keyword });

  it("does not read past the budget when looking for a keyword", async () => {
    const r = await check("/big", "needle");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not found/);
  });
  it("finds a keyword that ends exactly at the budget", async () => expect((await check("/edge", "needle")).ok).toBe(true));
});

describe("redirect checks", () => {
  const server = createServer((req, res) => {
    const redirect = (status: number, location?: string) => { res.writeHead(status, location ? { location } : {}); res.end(); };
    if (req.url === "/old") return redirect(301, "/new");
    if (req.url === "/abs") return redirect(308, `http://127.0.0.1:${(server.address() as AddressInfo).port}/new`);
    if (req.url === "/temp") return redirect(307, "/new");
    if (req.url === "/bare") return redirect(302);
    if (req.url === "/new") return res.end("landed");
    res.statusCode = 404;
    res.end();
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  const check = (path: string, over: Partial<CheckInput> = {}) =>
    runCheck({ type: "http", target: base + path, method: "GET", expectedStatus: 301, timeoutMs: 3000, ...over });

  it("passes on the redirect itself, without following it", async () => {
    const r = await check("/old");
    expect(r).toMatchObject({ ok: true, statusCode: 301 });
  });
  it("still follows redirects when a normal status is expected", async () => {
    expect(await check("/old", { expectedStatus: 200 })).toMatchObject({ ok: true, statusCode: 200 });
  });
  it("fails when the page does not redirect", async () => {
    const r = await check("/new");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Expected 301, got 200/);
  });
  it("tells 301 from 307 and 308", async () => {
    expect((await check("/temp")).error).toMatch(/Expected 301, got 307/);
    expect((await check("/temp", { expectedStatus: 307 })).ok).toBe(true);
    expect((await check("/abs", { expectedStatus: 308 })).ok).toBe(true);
  });
  it("matches the destination given as a path or as a full URL", async () => {
    expect((await check("/old", { expectedLocation: "/new" })).ok).toBe(true);
    expect((await check("/old", { expectedLocation: `${base}/new` })).ok).toBe(true);
    expect((await check("/abs", { expectedStatus: 308, expectedLocation: "/new" })).ok).toBe(true);
  });
  it("fails when the destination differs, naming both", async () => {
    const r = await check("/old", { expectedLocation: "/elsewhere" });
    expect(r.ok).toBe(false);
    expect(r.statusCode).toBe(301);
    expect(r.error).toBe(`Redirects to ${base}/new, expected ${base}/elsewhere`);
  });
  it("fails when the redirect has no Location", async () => {
    const r = await check("/bare", { expectedStatus: 302, expectedLocation: "/new" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no Location header/);
  });
  it("accepts any destination when none is given, and ignores one when no redirect is expected", async () => {
    expect((await check("/old", { expectedLocation: null })).ok).toBe(true);
    expect((await check("/new", { expectedStatus: 200, expectedLocation: "/nowhere" })).ok).toBe(true);
  });
});

describe("status lists", () => {
  const server = createServer((req, res) => {
    if (req.url === "/old") { res.writeHead(301, { location: "/new" }); return res.end(); }
    res.statusCode = req.url === "/new" ? 200 : Number(req.url!.slice(1)) || 404;
    res.end("body");
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  const check = (path: string, acceptedStatuses: string, over: Partial<CheckInput> = {}) =>
    runCheck({ type: "http", target: base + path, method: "GET", expectedStatus: 200, acceptedStatuses, timeoutMs: 3000, ...over });

  it("passes on any listed status and names the list when it fails", async () => {
    expect((await check("/401", "200-299,401")).ok).toBe(true);
    const r = await check("/403", "200-299,401");
    expect(r).toMatchObject({ ok: false, statusCode: 403, error: "Expected 200-299,401, got 403" });
  });
  it("applies exclusions", async () => {
    expect((await check("/404", "!5xx")).ok).toBe(true);
    expect((await check("/503", "!5xx")).ok).toBe(false);
    expect((await check("/404", "200-499,!404")).ok).toBe(false);
  });
  it("follows redirects unless the list accepts one", async () => {
    expect(await check("/old", "2xx")).toMatchObject({ ok: true, statusCode: 200 });
    expect(await check("/old", "2xx,301")).toMatchObject({ ok: true, statusCode: 301 });
    expect((await check("/old", "2xx,3xx", { expectedLocation: "/elsewhere" })).error).toMatch(/expected .*\/elsewhere/);
    // a 2xx answer is not a redirect, so there is no destination to compare
    expect((await check("/new", "2xx,3xx", { expectedLocation: "/elsewhere" })).ok).toBe(true);
  });
});

describe("HTTP response previews", () => {
  const server = createServer((req, res) => {
    if (req.url === "/json") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ token: "server-token", nested: { secret: "hidden", ok: false, count: 0, deleted: null }, message: "Bearer server-token" }));
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/json", "content-type": "application/json" });
      return res.end(JSON.stringify({ via: "redirect" }));
    }
    if (req.url === "/big") return res.end("x".repeat(40 * 1024));
    if (req.url === "/large-json") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ pad: "x".repeat(40 * 1024), status: "ok" })); }
    if (req.url === "/missing") { res.statusCode = 404; return res.end(JSON.stringify({ error: "missing", token: "server-token" })); }
    res.end("plain server-token");
  });
  let base = "";
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  const check = (path: string, over: Partial<CheckInput> = {}) =>
    runCheck({ type: "http", target: base + path, method: "GET", expectedStatus: 200, timeoutMs: 3000, captureResponse: true, ...over });

  it("captures a bounded redacted body and preserves false, zero and null values", async () => {
    const r = await check("/json", { headers: { authorization: "Bearer server-token" } });
    expect(r.ok).toBe(true);
    expect(r.responsePreview).toMatchObject({ truncated: false });
    expect(r.responsePreview!.body).not.toContain("server-token");
    expect(r.responsePreview!.body).not.toContain("hidden");
    const parsed = JSON.parse(r.responsePreview!.body);
    expect(parsed.token).toBe("[redacted]");
    expect(parsed.nested).toMatchObject({ secret: "[redacted]", ok: false, count: 0, deleted: null });
  });

  it("captures redirect responses while checking their destination", async () => {
    const wrong = await check("/redirect", { expectedStatus: 302, expectedLocation: "/elsewhere" });
    expect(wrong).toMatchObject({ ok: false, statusCode: 302 });
    expect(wrong.error).toMatch(/Redirects to .*\/json, expected .*\/elsewhere/);
    expect(JSON.parse(wrong.responsePreview!.body)).toEqual({ via: "redirect" });
    const right = await check("/redirect", { expectedStatus: 302, expectedLocation: "/json" });
    expect(right).toMatchObject({ ok: true, statusCode: 302 });
    expect(JSON.parse(right.responsePreview!.body)).toEqual({ via: "redirect" });
  });

  it("captures a failing response body too", async () => {
    const r = await check("/missing", { headers: { authorization: "Bearer server-token" } });
    expect(r).toMatchObject({ ok: false, statusCode: 404 });
    expect(r.responsePreview!.body).toContain("missing");
    expect(r.responsePreview!.body).not.toContain("server-token");
  });

  it("redacts request credentials echoed by an assertion failure", async () => {
    const r = await check("/json", {
      headers: { authorization: "Bearer server-token" },
      jsonAssertions: [{ path: "$.message", op: "equals", value: "something else" }],
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("[redacted]");
    expect(r.error).not.toContain("server-token");
  });

  it("keeps long URLs readable in the error of an ordinary check", async () => {
    const path = "/missing/reports/quarterly/financial-summary/regions/europe/current";
    const r = await check("/redirect", { captureResponse: undefined, expectedStatus: 302, expectedLocation: path });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(path);
  });

  it("marks a long response truncated and keeps the stored copy bounded", async () => {
    const r = await check("/big");
    expect(r.responsePreview!.truncated).toBe(true);
    expect(new TextEncoder().encode(r.responsePreview!.body).byteLength).toBeLessThanOrEqual(16 * 1024);
  });

  it("still applies assertions to the ordinary response size while marking the preview truncated", async () => {
    const r = await check("/large-json", { jsonAssertions: [{ path: "$.status", op: "equals", value: "ok" }] });
    expect(r.ok).toBe(true);
    expect(r.responsePreview!.truncated).toBe(true);
  });

  it("does not capture without the explicit flag", async () => {
    const r = await runCheck({ type: "http", target: `${base}/json`, method: "GET", expectedStatus: 200, timeoutMs: 3000 });
    expect(r.ok).toBe(true);
    expect(r.responsePreview).toBeUndefined();
  });
});
