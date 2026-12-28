import { afterEach, describe, expect, it, vi } from "vitest";
import { configureProbes, isRegionConfigured, parseProbeRegions, availableRegions, combine, measure, resetProbeCapabilities, runInRegion } from "./probes";
import { signProbe, verifyProbe } from "./probe-protocol";
import { effectiveRegions } from "./regions";

describe("effectiveRegions", () => {
  it("defaults to auto and only applies to http, tcp and websocket", () => {
    expect(effectiveRegions({ type: "http", regions: [] })).toEqual(["auto"]);
    expect(effectiveRegions({ type: "websocket", regions: ["eu-central"] })).toEqual(["eu-central"]);
    expect(effectiveRegions({ type: "http", regions: ["eu-central", "eu-central", "us-east"] })).toEqual(["eu-central", "us-east"]);
    expect(effectiveRegions({ type: "postgres", regions: ["eu-central"] })).toEqual(["auto"]);
    expect(effectiveRegions({ type: "heartbeat", regions: ["eu-central"] })).toEqual(["auto"]);
  });
});

describe("PROBE_REGIONS", () => {
  it("reads urls and labelled entries, and reports what it cannot use", () => {
    const { regions, problems } = parseProbeRegions(JSON.stringify({
      "us-east": "https://p.example.app/api/probe/us-east",
      "eu-central": { url: "https://p.example.app/api/probe/eu-central", name: "Frankfurt" },
      auto: "https://p.example.app/auto",
      "Bad Id": "https://p.example.app/x",
      plain: "http://p.example.app/insecure",
      "no-url": {},
    }));
    expect(regions.map((r) => [r.id, r.name])).toEqual([["us-east", "US East (Virginia)"], ["eu-central", "Frankfurt"]]);
    expect(problems).toHaveLength(4);
  });
  it("tolerates nothing, bad JSON and arrays", () => {
    expect(parseProbeRegions(undefined).regions).toEqual([]);
    expect(parseProbeRegions("{").problems).toHaveLength(1);
    expect(parseProbeRegions("[]").problems).toHaveLength(1);
  });
  it("keeps regions off without a secret", () => {
    configureProbes({ PROBE_REGIONS: '{"us-east":"https://p.example.app/a"}' });
    expect(availableRegions().map((r) => r.id)).toEqual(["auto"]);
    expect(isRegionConfigured("us-east")).toBe(false);
    configureProbes({ PROBE_REGIONS: '{"us-east":"https://p.example.app/a"}', PROBE_SECRET: "s" });
    expect(availableRegions().map((r) => r.id)).toEqual(["auto", "us-east"]);
    expect(isRegionConfigured("us-east")).toBe(true);
    expect(isRegionConfigured("nowhere")).toBe(false);
  });
});

describe("request signing", () => {
  it("accepts a fresh matching signature and nothing else", async () => {
    const now = 1_800_000_000;
    const body = '{"a":1}';
    const signature = await signProbe("k", now, body);
    expect(await verifyProbe("k", { timestamp: String(now), signature, body, nowSec: now + 30 })).toBe(true);
    expect(await verifyProbe("k", { timestamp: String(now), signature, body, nowSec: now + 61 })).toBe(false);
    expect(await verifyProbe("k", { timestamp: String(now), signature, body: '{"a":2}', nowSec: now })).toBe(false);
    expect(await verifyProbe("other", { timestamp: String(now), signature, body, nowSec: now })).toBe(false);
    expect(await verifyProbe("k", { timestamp: null, signature, body, nowSec: now })).toBe(false);
    expect(await verifyProbe("", { timestamp: String(now), signature, body, nowSec: now })).toBe(false);
  });
});

const run = (region: string, ok: boolean, latencyMs = 100, error?: string) => ({ region, outcome: { ok, statusCode: ok ? 200 : 503, latencyMs, error } });

describe("combine", () => {
  it("is null when no region answered", () => {
    expect(combine([{ region: "a", unreachable: "x" }])).toBeNull();
  });
  it("keeps each failing region's diagnosis on its own line, and none on a passing one", () => {
    const diagnosis = { kind: "dns" as const, timings: { totalMs: 5 } };
    const r = combine([{ region: "a", outcome: { ok: false, error: "ENOTFOUND", diagnosis } }, { region: "b", outcome: { ok: true, statusCode: 200, diagnosis } }, run("c", false)])!;
    expect(r.results.map((x) => x.diagnosis)).toEqual([diagnosis, undefined, undefined]);
    expect(r.results[1]).not.toHaveProperty("diagnosis");
  });
  it("fails the run only when a strict majority of answering regions failed", () => {
    expect(combine([run("a", true), run("b", true), run("c", false, 50, "boom")])!.out.ok).toBe(true);
    const down = combine([run("a", false, 50, "boom"), run("b", false), run("c", true)])!;
    expect(down.out.ok).toBe(false);
    expect(down.out.error).toContain("2 of 3");
    expect(down.results).toHaveLength(3);
    // a tie is not a majority
    expect(combine([run("a", true), run("b", false)])!.out.ok).toBe(true);
  });
  it("honours the number of failing regions a monitor asks for, capped by those that answered", () => {
    const mixed = [run("a", true), run("b", false), run("c", false)];
    expect(combine(mixed, 3)!.out.ok).toBe(true);
    expect(combine(mixed, 3)!.note).toBe("2 of 3 regions failed, 3 needed");
    expect(combine(mixed, 2)!.out.ok).toBe(false);
    expect(combine([run("a", true), run("b", false), run("c", true)], 1)!.note).toBe("1 of 3 regions failed");
    // one region unreachable: 3 are asked for, only 2 answered, and both failed
    expect(combine([{ region: "a", unreachable: "x" }, run("b", false), run("c", false)], 3)!.out.ok).toBe(false);
    // 0 keeps the majority rule
    expect(combine(mixed, 0)!.out.ok).toBe(false);
  });
  it("leaves unreachable probes out of the vote and the record", () => {
    const r = combine([run("a", false, 10, "boom"), { region: "b", unreachable: "probe down" }, { region: "c", unreachable: "probe down" }])!;
    expect(r.out.ok).toBe(false);
    expect(r.results.map((x) => x.region)).toEqual(["a"]);
  });
  it("averages the latency of the passing regions", () => {
    expect(combine([run("a", true, 100), run("b", true, 300), run("c", false, 5)])!.out.latencyMs).toBe(200);
  });
});

describe("measure and runInRegion", () => {
  it("never touches a probe for auto, and treats a missing region as unreachable", async () => {
    configureProbes({});
    const r = await runInRegion("eu-central", { type: "http", target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 1000 });
    expect(r).toEqual({ region: "eu-central", unreachable: expect.stringContaining("not configured") });
  });
  it("falls back to this location when no probe answers", async () => {
    configureProbes({ PROBE_REGIONS: '{"eu-central":"http://127.0.0.1:1/api/probe/eu-central"}', PROBE_SECRET: "s" });
    const m = { id: "m", type: "tcp", target: "127.0.0.1:1", method: "GET", expectedStatus: 200, timeoutMs: 1000, regions: ["eu-central"] } as never;
    const out = await measure(m);
    expect(out.results).toHaveLength(1);
    expect(out.results[0].region).toBe("auto");
  });
  it("puts a fresh nonce into every signed probe body", async () => {
    configureProbes({ PROBE_REGIONS: '{"test":"https://probe.example.com/"}', PROBE_SECRET: "fixture" });
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(String(init.body));
      return Response.json({ ok: true });
    });
    try {
      const input = { type: "http" as const, target: "https://example.com/", method: "GET", expectedStatus: 200, timeoutMs: 1000 };
      expect(await runInRegion("test", input)).toMatchObject({ outcome: { ok: true } });
      expect(await runInRegion("test", input)).toMatchObject({ outcome: { ok: true } });
      const nonces = bodies.map((body) => (JSON.parse(body) as { nonce?: string }).nonce);
      expect(nonces).toHaveLength(2);
      for (const nonce of nonces) expect(nonce).toMatch(/^[0-9a-f-]{36}$/);
      expect(nonces[0]).not.toBe(nonces[1]);
    } finally {
      vi.unstubAllGlobals();
      configureProbes({});
    }
  });
});


const probeInput = (over: Record<string, unknown> = {}) => ({ type: "http" as const, target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 1000, ...over });

describe("multiple probe instances in one region", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); configureProbes({}); resetProbeCapabilities(); });

  it("parses instance lists while keeping single endpoints and rejecting mixed trust scopes", () => {
    const { regions, problems } = parseProbeRegions(JSON.stringify({
      "us-east": "https://one.example/",
      "eu-central": { name: "Frankfurt", instances: ["https://a.example/", { url: "https://b.example/" }] },
      "us-west": ["https://c.example/", "https://d.example/"],
      office: { private: true, urls: ["https://p1.example/", "https://p2.example/"] },
      "bad-mix": { instances: [{ url: "https://x.example/", private: true }, "https://y.example/"] },
      dup: ["https://dup.example/", "https://dup.example/"],
    }));
    const by = Object.fromEntries(regions.map((r) => [r.id, r]));
    expect(by["us-east"].instances.map((i) => i.url)).toEqual(["https://one.example/"]);
    expect(by["eu-central"]).toMatchObject({ name: "Frankfurt" });
    expect(by["eu-central"].instances.map((i) => i.url)).toEqual(["https://a.example/", "https://b.example/"]);
    expect(by["us-west"].instances.map((i) => i.url)).toEqual(["https://c.example/", "https://d.example/"]);
    expect(by.office).toMatchObject({ private: true });
    expect(by.office.instances.every((i) => i.private === true)).toBe(true);
    expect(by["bad-mix"]).toBeUndefined();
    expect(problems.some((p) => p.includes("bad-mix") && p.includes("private scope"))).toBe(true);
    expect(by.dup.instances).toHaveLength(1);
    expect(problems.some((p) => p.includes("dup") && p.includes("duplicate"))).toBe(true);
  });

  it("distributes successive runs across eligible probes and returns only one regional result per run", async () => {
    configureProbes({ PROBE_SECRET: "s", PROBE_REGIONS: JSON.stringify({ "eu-central": ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(url);
        return Response.json({ ok: true, statusCode: 200, latencyMs: url.includes("p1") ? 10 : 20 });
      }
      return Response.json({ ok: true, ready: true, capabilities: [] });
    });
    const a = await runInRegion("eu-central", probeInput());
    const b = await runInRegion("eu-central", probeInput());
    const c = await runInRegion("eu-central", probeInput());
    expect(posts).toEqual(["https://p1.example/", "https://p2.example/", "https://p1.example/"]);
    expect(a).toMatchObject({ region: "eu-central", outcome: { ok: true, latencyMs: 10 } });
    expect(b).toMatchObject({ region: "eu-central", outcome: { ok: true, latencyMs: 20 } });
    expect(c).toMatchObject({ region: "eu-central", outcome: { ok: true, latencyMs: 10 } });
  });

  it("reassigns before dispatch and when a probe explicitly declines work", async () => {
    configureProbes({ PROBE_SECRET: "s", PROBE_REGIONS: JSON.stringify({ "eu-central": ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    let p1Reachable = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") {
        if (url.startsWith("https://p1.example/") && !p1Reachable) throw new Error("connect ECONNREFUSED");
        return Response.json({ ok: true, ready: true, capabilities: [] });
      }
      posts.push(url);
      if (url.startsWith("https://p1.example/")) return Response.json({ error: "Probe is busy", code: "probe_busy" }, { status: 429 });
      return Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    expect(await runInRegion("eu-central", probeInput())).toMatchObject({ outcome: { ok: true, latencyMs: 5 } });
    expect(posts).toEqual(["https://p2.example/"]);
    // p1 recovers, is picked next by rotation, declines explicitly, and p2 accepts instead.
    p1Reachable = true;
    vi.useFakeTimers({ now: Date.now() + 16_000, toFake: ["Date"] });
    await runInRegion("eu-central", probeInput());
    await new Promise((resolve) => setImmediate(resolve));
    expect(await runInRegion("eu-central", probeInput())).toMatchObject({ outcome: { ok: true, latencyMs: 5 } });
    expect(posts).toEqual(["https://p2.example/", "https://p2.example/", "https://p1.example/", "https://p2.example/"]);
  });

  it.each([302, 404, 429, 503])("does not replay a POST on an unconfirmed HTTP %i from a gateway", async (status) => {
    configureProbes({ PROBE_SECRET: "fixture", PROBE_REGIONS: JSON.stringify({ region: ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ready: true, capabilities: [] });
      posts.push(url);
      return new Response("Gateway error", { status });
    });
    const result = await measure({ ...probeInput({ method: "POST" }), id: "m", regions: ["region"] } as never);
    expect(posts).toEqual(["https://p1.example/"]);
    expect(result.out).toMatchObject({ inconclusive: true, error: expect.stringContaining("uncertain") });
  });

  it("can reassign a POST after an explicit busy refusal", async () => {
    configureProbes({ PROBE_SECRET: "fixture", PROBE_REGIONS: JSON.stringify({ region: ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ready: true, capabilities: [] });
      posts.push(url);
      return posts.length === 1 ? Response.json({ code: "probe_busy" }, { status: 429 }) : Response.json({ ok: true });
    });
    expect(await runInRegion("region", probeInput({ method: "POST" }))).toMatchObject({ outcome: { ok: true } });
    expect(posts).toEqual(["https://p1.example/", "https://p2.example/"]);
  });

  it.each([
    [401, { error: "Bad or expired signature", code: "bad_signature" }],
    [401, { error: "Bad or expired signature" }],
    [503, { error: "Probe has no PROBE_SECRET configured" }],
    [413, { error: "Request too large", code: "too_large" }],
    [400, { error: "Unsupported HTTP method" }],
  ])("reassigns a POST a probe refused with %i before running it", async (status, body) => {
    configureProbes({ PROBE_SECRET: "fixture", PROBE_REGIONS: JSON.stringify({ region: ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ready: true, capabilities: [] });
      posts.push(url);
      return url === "https://p1.example/" ? Response.json(body, { status }) : Response.json({ ok: true });
    });
    const monitor = { ...probeInput({ method: "POST" }), id: "m", regions: ["region"] } as never;
    expect((await measure(monitor)).out).toMatchObject({ ok: true });
    expect(posts).toEqual(["https://p1.example/", "https://p2.example/"]);
  });

  it.each([
    [401, { error: "Bad or expired signature", code: "duplicate_request" }],
    [401, { message: "Unauthorized" }],
    [502, { error: "Bad or expired signature", code: "bad_signature" }],
  ])("does not reassign a POST after an answer (%i) that may follow a run", async (status, body) => {
    configureProbes({ PROBE_SECRET: "fixture", PROBE_REGIONS: JSON.stringify({ region: ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ready: true, capabilities: [] });
      posts.push(url);
      return Response.json(body, { status });
    });
    expect(await runInRegion("region", probeInput({ method: "POST" }))).toMatchObject({ uncertain: true });
    expect(posts).toHaveLength(1);
  });

  it("does not wait for a peer that hangs once another instance is ready", async () => {
    vi.useFakeTimers();
    configureProbes({ PROBE_SECRET: "fixture", PROBE_REGIONS: JSON.stringify({ region: ["https://gone.example/", "https://up.example/"] }) });
    let probed = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "https://gone.example/") { probed++; return new Promise<Response>(() => {}); }
      return init?.method === "POST" ? Response.json({ ok: true }) : Response.json({ ready: true, capabilities: [] });
    });
    const first = runInRegion("region", probeInput());
    await vi.advanceTimersByTimeAsync(5000);
    expect(await first).toMatchObject({ outcome: { ok: true } });
    expect(probed).toBe(1);
    // no timer moves from here on: a run that waited for the hanging peer would never finish
    vi.setSystemTime(Date.now() + 60_000);
    expect(await Promise.all([runInRegion("region", probeInput()), runInRegion("region", probeInput())])).toMatchObject([{ outcome: { ok: true } }, { outcome: { ok: true } }]);
    expect(probed).toBe(2);
  });

  it("asks at most two instances that never answer", async () => {
    vi.useFakeTimers();
    configureProbes({ PROBE_SECRET: "fixture", PROBE_REGIONS: JSON.stringify({ region: ["https://p1.example/", "https://p2.example/", "https://p3.example/"] }) });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ready: true, capabilities: [] });
      posts.push(url);
      return new Promise<Response>(() => {});
    });
    const pending = runInRegion("region", probeInput());
    for (const count of [1, 2]) {
      await vi.waitFor(() => expect(posts).toHaveLength(count));
      await vi.advanceTimersByTimeAsync(9000);
    }
    expect(await pending).toMatchObject({ unreachable: "Probe did not answer in time" });
    expect(posts).toHaveLength(2);
  });

  it("does not fall back to auto when a private region is selected beside a public one", async () => {
    configureProbes({ PROBE_SECRET: "fixture", PROBE_REGIONS: JSON.stringify({ office: { url: "https://office.example/", private: true }, public: "https://public.example/" }) });
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => { asked.push(url); throw new Error("connect ECONNREFUSED"); });
    const measured = await measure({ ...probeInput(), id: "m", regions: ["office", "public"] } as never);
    expect(measured.out).toMatchObject({ inconclusive: true, error: expect.stringContaining("office:") });
    expect(asked).not.toContain("https://example.com");
  });

  it("reserves an instance while parallel checks verify capabilities", async () => {
    configureProbes({ PROBE_SECRET: "fixture", PROBE_REGIONS: JSON.stringify({ region: ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ready: true, capabilities: ["field-changes-v1"] });
      posts.push(url);
      return Response.json({ ok: true });
    });
    const feature = probeInput({ changePaths: ["$.value"] });
    await runInRegion("region", feature);
    posts.length = 0;
    await Promise.all([runInRegion("region", feature), runInRegion("region", feature)]);
    expect(posts.sort()).toEqual(["https://p1.example/", "https://p2.example/"]);
  });

  it("does not retry a real target failure on another probe", async () => {
    configureProbes({ PROBE_SECRET: "s", PROBE_REGIONS: JSON.stringify({ "eu-central": ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ok: true, ready: true, capabilities: [] });
      posts.push(url);
      return url.startsWith("https://p1.example/")
        ? Response.json({ ok: false, statusCode: 503, latencyMs: 30, error: "Expected 200, got 503" })
        : Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    expect(await runInRegion("eu-central", probeInput())).toMatchObject({ outcome: { ok: false, statusCode: 503, error: "Expected 200, got 503" } });
    expect(posts).toEqual(["https://p1.example/"]);
  });

  it("treats an ambiguous mutating request as unknown and never replays it on a peer", async () => {
    configureProbes({ PROBE_SECRET: "s", PROBE_REGIONS: JSON.stringify({ "eu-central": ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    let release!: (res: Response) => void;
    let started!: () => void;
    const postStarted = new Promise<void>((resolve) => { started = resolve; });
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ok: true, ready: true, capabilities: ["http-request-body-v1"] });
      posts.push(url);
      if (url.startsWith("https://p1.example/")) { started(); return new Promise<Response>((resolve) => { release = resolve; }); }
      return Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    const pending = runInRegion("eu-central", probeInput({ method: "POST", requestBody: "amount=10" }));
    await postStarted;
    await vi.advanceTimersByTimeAsync(9000);
    const result = await pending;
    expect(result).toEqual({ region: "eu-central", unreachable: "Probe did not answer in time", uncertain: true });
    expect(posts).toEqual(["https://p1.example/"]);
    release(Response.json({ ok: true, statusCode: 200, latencyMs: 1 }));
  });

  it("reassigns an ambiguous read to a peer and ignores a late answer from the original probe", async () => {
    configureProbes({ PROBE_SECRET: "s", PROBE_REGIONS: JSON.stringify({ "eu-central": ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    let release!: (res: Response) => void;
    let started!: () => void;
    const postStarted = new Promise<void>((resolve) => { started = resolve; });
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ok: true, ready: true, capabilities: [] });
      posts.push(url);
      if (url.startsWith("https://p1.example/")) { started(); return new Promise<Response>((resolve) => { release = resolve; }); }
      return Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    const pending = runInRegion("eu-central", probeInput());
    await postStarted;
    await vi.advanceTimersByTimeAsync(9000);
    const result = await pending;
    expect(result).toMatchObject({ region: "eu-central", outcome: { ok: true, latencyMs: 5 } });
    expect(posts).toEqual(["https://p1.example/", "https://p2.example/"]);
    // The late failure from p1 arrives after p2's result was accepted and must not replace it.
    release(Response.json({ ok: false, statusCode: 503, latencyMs: 99, error: "late failure" }));
    await Promise.resolve();
    await Promise.resolve();
    expect(result).toMatchObject({ outcome: { ok: true, latencyMs: 5 } });
  });

  it("keeps feature checks on capable probes in a mixed fleet and returns a recovered or unsaturated peer", async () => {
    configureProbes({
      PROBE_SECRET: "s",
      PROBE_REGIONS: JSON.stringify({
        "eu-central": [
          { url: "https://old.example/" },
          { url: "https://new.example/" },
          { url: "https://busy.example/" },
        ],
      }),
    });
    const posts: string[] = [];
    let busy = true;
    const capabilities: Record<string, string[]> = {
      "https://old.example/": [],
      "https://new.example/": ["field-changes-v1"],
      "https://busy.example/": ["field-changes-v1"],
    };
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ok: true, ready: true, capabilities: capabilities[url] ?? [] });
      posts.push(url);
      if (url === "https://busy.example/" && busy) return Response.json({ error: "Probe is busy", code: "probe_busy" }, { status: 429 });
      return Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    const feature = probeInput({ changePaths: ["$.value"] });
    expect(await runInRegion("eu-central", feature)).toMatchObject({ outcome: { ok: true } });
    expect(posts.at(-1)).toBe("https://new.example/");
    expect(posts).not.toContain("https://old.example/");
    // A plain check can still use the older probe.
    expect(await runInRegion("eu-central", probeInput())).toMatchObject({ outcome: { ok: true } });
    expect(posts.at(-1)).toBe("https://old.example/");
    // Saturating a capable probe moves the next capable check to its capable peer.
    const busyCheck = await runInRegion("eu-central", feature);
    expect(busyCheck).toMatchObject({ outcome: { ok: true } });
    expect(posts.filter((u) => u === "https://new.example/").length).toBeGreaterThanOrEqual(2);
    expect(posts).toContain("https://busy.example/");
    busy = false;
  });

  it("reports the refusal from an attempted probe rather than another probe's missing feature", async () => {
    configureProbes({
      PROBE_SECRET: "s",
      PROBE_REGIONS: JSON.stringify({
        "eu-central": [
          { url: "https://old.example/" },
          { url: "https://busy.example/" },
        ],
      }),
    });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") {
        return Response.json({ ok: true, ready: true, capabilities: url === "https://busy.example/" ? ["field-changes-v1"] : [] });
      }
      posts.push(url);
      return url === "https://busy.example/"
        ? Response.json({ error: "Probe is busy", code: "probe_busy" }, { status: 429 })
        : Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    const result = await runInRegion("eu-central", probeInput({ changePaths: ["$.value"] }));
    expect(result).toEqual({ region: "eu-central", unreachable: "Probe answered 429" });
    expect(posts).toEqual(["https://busy.example/"]);
  });

  it("returns a recovered instance to rotation", async () => {
    configureProbes({ PROBE_SECRET: "s", PROBE_REGIONS: JSON.stringify({ "eu-central": ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    let p1Up = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") {
        if (url.startsWith("https://p1.example/") && !p1Up) throw new Error("connect ECONNREFUSED");
        return Response.json({ ok: true, ready: true, capabilities: [] });
      }
      posts.push(url);
      return Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    expect(await runInRegion("eu-central", probeInput())).toMatchObject({ outcome: { ok: true } });
    expect(posts).toEqual(["https://p2.example/"]);
    p1Up = true;
    vi.useFakeTimers({ now: Date.now() + 16_000, toFake: ["Date"] });
    // this run rechecks p1 beside its own work, and the next one can use it
    await runInRegion("eu-central", probeInput());
    await new Promise((resolve) => setImmediate(resolve));
    await runInRegion("eu-central", probeInput());
    expect(posts).toEqual(["https://p2.example/", "https://p2.example/", "https://p1.example/"]);
  });

  it("does not fall back locally when a mutating request's execution is uncertain", async () => {
    configureProbes({ PROBE_SECRET: "s", PROBE_REGIONS: JSON.stringify({ "eu-central": ["https://p1.example/", "https://p2.example/"] }) });
    const posts: string[] = [];
    let started!: () => void;
    const postStarted = new Promise<void>((resolve) => { started = resolve; });
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ok: true, ready: true, capabilities: ["http-request-body-v1"] });
      posts.push(url);
      if (url.startsWith("https://p1.example/")) { started(); return new Promise<Response>(() => {}); }
      return Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    const monitor = { id: "m", type: "http", target: "http://127.0.0.1:1/", method: "POST", requestBody: "x=1", expectedStatus: 200, timeoutMs: 1000, regions: ["eu-central"], failureThreshold: 1 } as never;
    const pending = measure(monitor);
    await postStarted;
    await vi.advanceTimersByTimeAsync(9000);
    const measured = await pending;
    expect(measured.out).toMatchObject({ ok: false, inconclusive: true });
    expect(measured.out.error).toContain("uncertain");
    expect(posts).toEqual(["https://p1.example/"]);
  });

  it("fails over between private probes in the same region and never uses a public region's instance", async () => {
    configureProbes({
      PROBE_SECRET: "s",
      PROBE_REGIONS: JSON.stringify({
        office: { private: true, instances: ["https://private1.example/", "https://private2.example/"] },
        public: "https://public.example/",
      }),
    });
    const posts: string[] = [];
    let private1Up = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") {
        if (url.startsWith("https://private1.example/") && !private1Up) throw new Error("connect ECONNREFUSED");
        return Response.json({ ok: true, ready: true, capabilities: [] });
      }
      posts.push(url);
      return Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    const monitor = { id: "m", type: "http", target: "https://internal.example/", method: "GET", expectedStatus: 200, timeoutMs: 1000, regions: ["office"], failureThreshold: 1, minRegionsFailing: 0 } as never;
    const measured = await measure(monitor);
    expect(measured.out).toMatchObject({ ok: true });
    expect(measured.results.map((r) => r.region)).toEqual(["office"]);
    expect(posts).toEqual(["https://private2.example/"]);
    expect(posts).not.toContain("https://public.example/");
    // Now every private probe is down: the public probe and auto are not tried.
    private1Up = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") posts.push(url);
      throw new Error("connect ECONNREFUSED");
    });
    const unavailable = await measure(monitor);
    expect(unavailable.out).toMatchObject({ ok: false, inconclusive: true });
    expect(unavailable.out.error).toContain("No private probe was eligible");
    expect(posts).not.toContain("https://public.example/");
  });

  it("keeps multi-region thresholds when each region has several probes", async () => {
    configureProbes({
      PROBE_SECRET: "s",
      PROBE_REGIONS: JSON.stringify({
        "us-east": ["https://us-east-1.example/", "https://us-east-2.example/"],
        "eu-central": ["https://eu-central-1.example/", "https://eu-central-2.example/"],
      }),
    });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ ok: true, ready: true, capabilities: [] });
      posts.push(url);
      return url.includes("us-east")
        ? Response.json({ ok: true, statusCode: 200, latencyMs: 5 })
        : Response.json({ ok: false, statusCode: 503, latencyMs: 5, error: "boom" });
    });
    const monitor = { id: "m", type: "http", target: "https://example.com/", method: "GET", expectedStatus: 200, timeoutMs: 1000, regions: ["us-east", "eu-central"], failureThreshold: 1, minRegionsFailing: 0 };
    const tie = await measure(monitor as never);
    expect(tie.out.ok).toBe(true);
    expect(tie.results.map((r) => r.region).sort()).toEqual(["eu-central", "us-east"]);
    expect(posts).toHaveLength(2);
    const one = await measure({ ...monitor, minRegionsFailing: 1 } as never);
    expect(one.out.ok).toBe(false);
    expect(one.out.error).toContain("1 of 2 regions");
    expect(posts).toHaveLength(4);
  });

  it("never moves a private check to a public probe and explains why when no private probe is eligible", async () => {
    configureProbes({
      PROBE_SECRET: "s",
      PROBE_REGIONS: JSON.stringify({
        office: { private: true, instances: ["https://private1.example/", "https://private2.example/"] },
        public: "https://public.example/",
      }),
    });
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") throw new Error("connect ECONNREFUSED");
      posts.push(url);
      return Response.json({ ok: true, statusCode: 200, latencyMs: 5 });
    });
    const monitor = { id: "m", type: "http", target: "https://internal.example/", method: "GET", expectedStatus: 200, timeoutMs: 1000, regions: ["office"], failureThreshold: 1 } as never;
    const measured = await measure(monitor);
    expect(measured.out).toMatchObject({ ok: false, inconclusive: true });
    expect(measured.out.error).toContain("No private probe was eligible");
    expect(measured.out.error).toContain("office:");
    expect(posts).toEqual([]);
  });
});
