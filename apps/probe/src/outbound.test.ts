import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { OutboundProbe, type ClaimedJob } from "./outbound";
import { parseTargetPolicy } from "./target-policy";
import type { CheckInput, CheckOutcome } from "../../api/src/checker";
import { configureNetGuard } from "../../api/src/netguard";

const token = "oup_" + "a".repeat(64);
const silent = { info() {}, warn() {}, error() {} } as never;

function payload(over: Record<string, unknown> = {}) {
  return { type: "http", target: "http://internal.example/health", method: "GET", expectedStatus: 200, timeoutMs: 2000, keyword: null, keywordMode: "contains", expectedLocation: null, headers: {}, wsMessage: null, requestBody: null, ...over };
}

/** A tiny in-memory coordinator that hands out queued jobs once and records submissions. */
function fakeCoordinator(jobs: ClaimedJob[]) {
  let lease = 0;
  const submitted: { jobId: string; leaseToken: string; result: unknown }[] = [];
  const claimed: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    expect((init?.headers as Record<string, string>)?.authorization).toBe(`Bearer ${token}`);
    if (url.endsWith("/api/probe/claim")) {
      const out = jobs.splice(0, body.limit);
      out.forEach((j) => claimed.push(j.id));
      return new Response(JSON.stringify({ jobs: out.map((j) => ({ ...j, leaseToken: `${j.leaseToken}-${++lease}` })) }), { status: 200 });
    }
    const match = /\/api\/probe\/jobs\/([^/]+)\/result$/.exec(url);
    if (match) {
      submitted.push({ jobId: decodeURIComponent(match[1]), leaseToken: body.leaseToken, result: body.result });
      return new Response(JSON.stringify({ accepted: true }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, submitted, claimed };
}

const okOutcome = (_input?: CheckInput): CheckOutcome => ({ ok: true, statusCode: 200, latencyMs: 12 });

describe("outbound probe runner", () => {
  it("claims jobs over the outbound API and submits results", async () => {
    const coordinator = fakeCoordinator([
      { id: "job-1", region: "office", payload: payload(), leaseToken: "lease-a" },
      { id: "job-2", region: "office", payload: payload({ type: "tcp", target: "internal.example:5432" }), leaseToken: "lease-b" },
    ]);
    const run = vi.fn(async (input: CheckInput) => okOutcome(input));
    const probe = new OutboundProbe({ apiUrl: "https://api.example/", token, concurrency: 2, pollMs: 10, fetchImpl: coordinator.fetchImpl, runCheckImpl: run, log: silent });
    await probe.runUntilIdle();
    expect(coordinator.claimed.sort()).toEqual(["job-1", "job-2"]);
    expect(coordinator.submitted.map((s) => s.jobId).sort()).toEqual(["job-1", "job-2"]);
    expect(coordinator.submitted[0].result).toMatchObject({ ok: true, statusCode: 200 });
  });

  it("bounds concurrent checks to the configured limit", async () => {
    const jobs = Array.from({ length: 6 }, (_, i) => ({ id: `job-${i}`, region: "office", payload: payload(), leaseToken: `lease-${i}` }));
    const coordinator = fakeCoordinator(jobs);
    let active = 0;
    let peak = 0;
    const run = vi.fn(async (input: CheckInput) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return okOutcome(input);
    });
    const probe = new OutboundProbe({ apiUrl: "https://api.example", token, concurrency: 2, pollMs: 10, fetchImpl: coordinator.fetchImpl, runCheckImpl: run, log: silent });
    // claim two, wait for them, claim the next batch; the probe never exceeds two at once
    for (let i = 0; i < 6; i++) await probe.pollOnce();
    await new Promise((r) => setTimeout(r, 120));
    await probe.runUntilIdle();
    expect(peak).toBe(2);
    expect(coordinator.submitted).toHaveLength(6);
  });

  it("refuses targets outside the local allowlist without running them", async () => {
    const coordinator = fakeCoordinator([
      { id: "allowed", region: "office", payload: payload(), leaseToken: "lease-a" },
      { id: "denied", region: "office", payload: payload({ target: "http://other.example/" }), leaseToken: "lease-b" },
    ]);
    const run = vi.fn(async (input: CheckInput) => okOutcome(input));
    const probe = new OutboundProbe({
      apiUrl: "https://api.example", token, concurrency: 2, pollMs: 10, fetchImpl: coordinator.fetchImpl, runCheckImpl: run,
      policy: parseTargetPolicy("internal.example"), log: silent,
    });
    await probe.runUntilIdle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].target).toBe("http://internal.example/health");
    const denied = coordinator.submitted.find((s) => s.jobId === "denied");
    expect(denied?.result).toMatchObject({ ok: false, inconclusive: true, error: "Target is not allowed by this probe" });
  });

  it("only runs HTTP GET and TCP jobs", async () => {
    const coordinator = fakeCoordinator([
      { id: "post", region: "office", payload: payload({ method: "POST" }), leaseToken: "lease-p" },
      { id: "tcp", region: "office", payload: payload({ type: "tcp", target: "internal.example:5432" }), leaseToken: "lease-t" },
    ]);
    const run = vi.fn(async (input: CheckInput) => okOutcome(input));
    const probe = new OutboundProbe({ apiUrl: "https://api.example", token, concurrency: 2, pollMs: 10, fetchImpl: coordinator.fetchImpl, runCheckImpl: run, log: silent });
    await probe.runUntilIdle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(coordinator.submitted.find((s) => s.jobId === "post")?.result).toMatchObject({ ok: false, inconclusive: true });
  });

  it("also refuses redirects to targets outside the local allowlist", async () => {
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });
    let hiddenHits = 0;
    const hidden = createServer((_req, res) => { hiddenHits++; res.end("secret"); });
    await new Promise<void>((resolve) => hidden.listen(0, "127.0.0.1", resolve));
    const hiddenUrl = `http://127.0.0.1:${(hidden.address() as AddressInfo).port}/`;
    const front = createServer((_req, res) => { res.statusCode = 302; res.setHeader("location", hiddenUrl); res.end(); });
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
    const frontUrl = `http://127.0.0.1:${(front.address() as AddressInfo).port}/`;
    try {
      const coordinator = fakeCoordinator([{ id: "redirect", region: "office", payload: payload({ target: frontUrl }), leaseToken: "lease-r" }]);
      const probe = new OutboundProbe({
        apiUrl: "https://api.example", token, concurrency: 1, pollMs: 10, fetchImpl: coordinator.fetchImpl, log: silent,
        policy: parseTargetPolicy(`127.0.0.1:${(front.address() as AddressInfo).port}`),
      });
      await probe.runUntilIdle();
      expect(hiddenHits).toBe(0);
      expect(coordinator.submitted[0].result).toMatchObject({ ok: false, inconclusive: true, error: "Target is not allowed by this probe" });
    } finally {
      front.close();
      hidden.close();
      configureNetGuard({});
    }
  });

  it("stops polling when the probe token is rejected", async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":"invalid"}', { status: 401 })) as unknown as typeof fetch;
    const logs: string[] = [];
    const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) } as never;
    const probe = new OutboundProbe({ apiUrl: "https://api.example", token, concurrency: 1, pollMs: 5, fetchImpl, log: logger });
    await probe.start();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(logs.join("\n")).toContain("polling stopped");
    expect(logs.join("\n")).not.toContain(token);
  });

  it("redacts thrown errors and never logs or submits credentials", async () => {
    const secret = "Bearer super-secret-value";
    const coordinator = fakeCoordinator([{ id: "boom", region: "office", payload: payload({ headers: { authorization: secret } }), leaseToken: "lease-b" }]);
    const logs: string[] = [];
    const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) } as never;
    const run = vi.fn(async () => { throw new Error(`failed with ${secret}`); });
    const probe = new OutboundProbe({ apiUrl: "https://api.example", token, concurrency: 1, pollMs: 10, fetchImpl: coordinator.fetchImpl, runCheckImpl: run, log: logger });
    await probe.runUntilIdle();
    expect(JSON.stringify(coordinator.submitted)).not.toContain(secret);
    expect(JSON.stringify(coordinator.submitted)).not.toContain(token);
    expect(logs.join("\n")).not.toContain(secret);
    expect(logs.join("\n")).not.toContain(token);
    expect(coordinator.submitted[0].result).toMatchObject({ ok: false, inconclusive: true, error: "Probe check failed" });
  });
});
