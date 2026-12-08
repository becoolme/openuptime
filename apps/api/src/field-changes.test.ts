import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { canonicalValue, changedFields, changePathsSchema, fieldConfigProblem, readFieldValues } from "./field-changes";
import { runCheck } from "./checker";
import { configureNetGuard } from "./netguard";
import { combine, configureProbes, runInRegion } from "./probes";

const values = (body: unknown) => readFieldValues(JSON.stringify(body), ["$.value"])!;

describe("field change comparisons", () => {
  it("establishes a silent baseline, ignores unchanged values and reports before/after", () => {
    expect(changedFields(null, values({ value: "v1" }))).toEqual([]);
    expect(changedFields(values({ value: "v1" }), values({ value: "v1" }))).toEqual([]);
    expect(changedFields(values({ value: "v1" }), values({ value: "v2" }))).toEqual([
      { path: "$.value", previous: { found: true, value: "v1" }, current: { found: true, value: "v2" } },
    ]);
  });
  it("distinguishes missing, null and types; object order is irrelevant, array order matters", () => {
    for (const [a, b] of [[{}, { value: null }], [{ value: null }, {}], [{ value: 1 }, { value: "1" }], [{ value: [1, 2] }, { value: [2, 1] }]]) {
      expect(changedFields(values(a), values(b))).toHaveLength(1);
    }
    expect(changedFields(values({ value: { b: 2, a: { y: 3, x: 4 } } }), values({ value: { a: { x: 4, y: 3 }, b: 2 } }))).toEqual([]);
    expect(canonicalValue({ z: false, a: null })).toBe('{"a":null,"z":false}');
  });
  it("watches plain text and HTML with $ while retaining JSON root comparison semantics", () => {
    const root = (body: string) => readFieldValues(body, ["$"])!;
    expect(root("hello")).toEqual({ $: { found: true, value: "hello", format: "text" } });
    expect(root("")).toEqual({ $: { found: true, value: "", format: "text" } });
    expect(changedFields(root("hello"), root("hello"))).toEqual([]);
    expect(changedFields(root("hello"), root("hello\n"))).toHaveLength(1);
    expect(changedFields(root("<p>v1</p>"), root("<p>v2</p>"))).toHaveLength(1);
    expect(changedFields(root('{"b":2,"a":1}'), root('{ "a": 1, "b": 2 }'))).toEqual([]);
    expect(changedFields(root("hello"), root('"hello"'))).toHaveLength(1);
    expect(readFieldValues("x".repeat(17000), ["$"])).toBeUndefined();
    const textNumber = readFieldValues("123 \n", ["$"], "text/plain; charset=utf-8")!;
    expect(textNumber).toEqual({ $: { found: true, value: "123 \n", format: "text" } });
    expect(changedFields(textNumber, readFieldValues("123", ["$"], "text/plain")!)).toHaveLength(1);
    expect(readFieldValues('{"version":1}', ["$", "$.version"], "text/plain")).toMatchObject({ $: { format: "text", value: '{"version":1}' }, "$.version": { value: 1 } });
  });
  it("extracts only the root from non-JSON when JSON subfields are also watched", () => {
    expect(readFieldValues("hello", ["$", "$.version"])).toEqual({ $: { found: true, value: "hello", format: "text" } });
    expect(readFieldValues("hello", ["$.version"])).toBeUndefined();
  });
  it("rejects invalid paths, duplicates and excessive paths and skips invalid or oversized responses", () => {
    for (const paths of [["$..a"], ["$.a", "$.a"], Array.from({ length: 11 }, (_, i) => `$.a${i}`)]) expect(changePathsSchema.safeParse(paths).success).toBe(false);
    expect(changePathsSchema.parse([" $.a "])).toEqual(["$.a"]);
    expect(readFieldValues("<html>", ["$.a"])).toBeUndefined();
    expect(readFieldValues('{"a":', ["$.a"])).toBeUndefined();
    expect(readFieldValues(JSON.stringify({ a: "x".repeat(17000) }), ["$.a"])).toBeUndefined();
    // one oversized value leaves the others watched
    const big = JSON.stringify({ version: "v2", page: "x".repeat(17000) });
    expect(readFieldValues(big, ["$", "$.version"])).toEqual({ "$.version": { found: true, value: "v2" } });
    expect(readFieldValues(big, ["$.page", "$.version"])).toEqual({ "$.version": { found: true, value: "v2" } });
    expect(fieldConfigProblem({ type: "http", method: "HEAD", changePaths: ["$.a"] })).toMatch(/body/);
    expect(fieldConfigProblem({ type: "tcp", method: "GET", changePaths: ["$.a"] })).toMatch(/HTTP/);
  });
  it("requires every configured region to succeed and agree before advancing values", () => {
    const a = { region: "a", outcome: { ok: true, fieldValues: values({ value: 1 }) } };
    const b = { region: "b", outcome: { ok: true, fieldValues: values({ value: 1 }) } };
    expect(combine([a, b])?.out.fieldValues).toEqual(a.outcome.fieldValues);
    expect(combine([a, { ...b, outcome: { ok: true, fieldValues: values({ value: 2 }) } }])?.out.fieldValues).toBeUndefined();
    expect(combine([a, { region: "b", unreachable: "offline" }])?.out.fieldValues).toBeUndefined();
    expect(combine([a, b, { region: "c", outcome: { ok: false } }])?.out.fieldValues).toBeUndefined();
  });
});

describe("HTTP field extraction", () => {
  const server = createServer((req, res) => {
    if (req.url === "/failure") res.statusCode = 500;
    if (req.url === "/text") { res.setHeader("content-type", "text/plain"); return res.end("123 \n"); }
    res.end(req.url === "/invalid" ? "not JSON" : JSON.stringify({ value: "first", status: "ok" }));
  });
  let target = "";
  beforeAll(async () => {
    configureNetGuard({ ALLOW_PRIVATE_TARGETS: "true" });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    target = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.close(); configureNetGuard({}); });
  const input = () => ({ type: "http" as const, target, method: "GET", expectedStatus: 200, timeoutMs: 3000, changePaths: ["$.value"] });
  it("reads fields without assertions and does not turn invalid JSON into an outage", async () => {
    expect(await runCheck(input())).toMatchObject({ ok: true, fieldValues: values({ value: "first" }) });
    const invalid = await runCheck({ ...input(), target: target + "/invalid" });
    expect(invalid.ok).toBe(true);
    expect(invalid.fieldValues).toBeUndefined();
    expect((await runCheck({ ...input(), target: target + "/failure" })).fieldValues).toBeUndefined();
  });
  it("extracts a whole text response from HTTP checks", async () => {
    expect(await runCheck({ ...input(), target: target + "/invalid", changePaths: ["$"] })).toMatchObject({
      ok: true, fieldValues: { $: { found: true, value: "not JSON", format: "text" } },
    });
    expect((await runCheck({ ...input(), target: target + "/text", changePaths: ["$"] })).fieldValues).toEqual({
      $: { found: true, value: "123 \n", format: "text" },
    });
  });
  it("watches the first response of a flow only when every step passes", async () => {
    const apiFlow = { extract: [], steps: [{ name: "Next", method: "GET", url: target, headers: {}, body: null, expectedStatus: 200, jsonAssertions: [], extract: [] }] };
    expect((await runCheck({ ...input(), apiFlow })).fieldValues).toEqual(values({ value: "first" }));
    const failed = await runCheck({ ...input(), apiFlow: { ...apiFlow, steps: [{ ...apiFlow.steps[0], url: target + "/failure" }] } });
    expect(failed).toMatchObject({ ok: false });
    expect(failed.fieldValues).toBeUndefined();
  });
});

describe("field change probe capability", () => {
  afterEach(() => { vi.unstubAllGlobals(); configureProbes({}); });
  it("refuses older probes before sending the check", async () => {
    configureProbes({ PROBE_REGIONS: '{"test":"https://probe.example.com"}', PROBE_SECRET: "test" });
    const fetch = vi.fn(async () => Response.json({ capabilities: [] }));
    vi.stubGlobal("fetch", fetch);
    const result = await runInRegion("test", { type: "http", target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 3000, changePaths: ["$.value"] });
    expect(result).toMatchObject({ unreachable: "Probe upgrade required for field change alerts" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("requires whole-response support before sending $ to a probe", async () => {
    configureProbes({ PROBE_REGIONS: '{"test":"https://probe.example.com"}', PROBE_SECRET: "test" });
    const fetch = vi.fn(async () => Response.json({ capabilities: ["field-changes-v1"] }));
    vi.stubGlobal("fetch", fetch);
    expect(await runInRegion("test", { type: "http", target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 3000, changePaths: ["$"] })).toMatchObject({ unreachable: "Probe upgrade required for whole-response change alerts" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("round-trips selected values through an upgraded probe", async () => {
    configureProbes({ PROBE_REGIONS: '{"test":"https://probe.example.com"}', PROBE_SECRET: "test" });
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ capabilities: ["field-changes-v1"] });
      expect(JSON.parse(init.body as string).changePaths).toEqual(["$.value"]);
      return Response.json({ ok: true, fieldValues: values({ value: 2 }) });
    });
    vi.stubGlobal("fetch", fetch);
    expect(await runInRegion("test", { type: "http", target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 3000, changePaths: ["$.value"] })).toMatchObject({ outcome: { fieldValues: values({ value: 2 }) } });
  });
});
