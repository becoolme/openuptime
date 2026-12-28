import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InventoryDocumentError,
  InventoryFetchError,
  fetchInventoryDocument,
  inventoryHeadersProblem,
  inventoryUrlProblem,
  parseInventoryDocument,
} from "./inventory";
import { configureNetGuard } from "./netguard";

afterEach(() => {
  vi.unstubAllGlobals();
  configureNetGuard({});
});

describe("inventory URL and header validation", () => {
  it("requires HTTPS, forbids embedded credentials and refuses private destinations", async () => {
    expect(await inventoryUrlProblem("http://example.com/services.json")).toMatch(/https:\/\//);
    expect(await inventoryUrlProblem("https://user:pass@example.com/services.json")).toMatch(/credentials/i);
    expect(await inventoryUrlProblem("not a url")).toMatch(/valid HTTPS/);
    expect(await inventoryUrlProblem("https://127.0.0.1/services.json")).toMatch(/not allowed/i);
    expect(await inventoryUrlProblem("https://1.1.1.1/services.json")).toBeNull();
  });

  it("rejects malformed or framing headers", () => {
    expect(inventoryHeadersProblem({ Authorization: "Bearer ok" })).toBeNull();
    expect(inventoryHeadersProblem({ "Bad Name": "x" })).toMatch(/header name/i);
    expect(inventoryHeadersProblem({ Authorization: "line\r\nbreak" })).toMatch(/line break/i);
    expect(inventoryHeadersProblem({ Authorization: "value\0" })).toMatch(/invalid characters/i);
    expect(inventoryHeadersProblem({ Host: "evil.example" })).toMatch(/set by the request/i);
    expect(inventoryHeadersProblem(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`x-${i}`, "v"])))).toMatch(/at most 20/);
  });
});

describe("inventory document parsing", () => {
  it("accepts services lists and bare arrays, rejects empty or duplicate IDs", () => {
    expect(parseInventoryDocument('{"version":1,"services":[{"id":"a","name":"A","target":"https://example.com"}]}')).toHaveLength(1);
    expect(parseInventoryDocument('[{"id":"a","name":"A","target":"https://example.com"}]')).toHaveLength(1);
    expect(() => parseInventoryDocument("")).toThrow(InventoryDocumentError);
    expect(() => parseInventoryDocument("null")).toThrow(/list of services/i);
    expect(() => parseInventoryDocument('{"services":[]}')).toThrow(/no services/i);
    expect(() => parseInventoryDocument('{"services":[{"id":"dup"},{"id":" dup "}]}')).toThrow(/Duplicate service ID/i);
    expect(() => parseInventoryDocument(JSON.stringify(Array.from({ length: 501 }, (_, i) => ({ id: `s${i}` }))))).toThrow(/more than 500/);
  });
});

describe("bounded inventory retrieval", () => {
  it("reads a bounded JSON document and drops credentials on cross-origin redirects", async () => {
    const calls: { url: string; authorization: string | null; userAgent: string | null }[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      calls.push({ url, authorization: headers.get("authorization"), userAgent: headers.get("user-agent") });
      if (url.startsWith("https://1.1.1.1/")) return new Response(null, { status: 302, headers: { location: "https://8.8.8.8/services.json" } });
      return Response.json({ services: [{ id: "api", name: "API", target: "https://1.1.1.1/health" }] });
    });
    const text = await fetchInventoryDocument("https://1.1.1.1/services.json", { Authorization: "Bearer inventory-secret", "X-Tenant": "acme" });
    expect(JSON.parse(text).services[0].id).toBe("api");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ url: "https://1.1.1.1/services.json", authorization: "Bearer inventory-secret" });
    // credentials are never forwarded to the redirect destination
    expect(calls[1]).toMatchObject({ url: "https://8.8.8.8/services.json", authorization: null });
    expect(calls[1].userAgent).toBeTruthy();
  });

  it("rejects non-HTTPS and private redirect destinations", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 302, headers: { location: "http://1.1.1.1/services.json" } }));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/redirect must use https/i);

    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/services.json" } }));
    vi.stubGlobal("fetch", fetch);
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/not allowed/i);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects HTTP errors, redirects without Location, oversized, empty and incomplete responses", async () => {
    vi.stubGlobal("fetch", async () => new Response("no", { status: 503 }));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/HTTP 503/);

    vi.stubGlobal("fetch", async () => new Response(null, { status: 302 }));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/Location/);

    vi.stubGlobal("fetch", async () => Response.json({ services: [{ id: "a", name: "A", target: "https://1.1.1.1/" }] }));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {}, { maxBytes: 10 })).rejects.toThrow(/too large/i);

    vi.stubGlobal("fetch", async () => new Response(""));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/empty/i);

    vi.stubGlobal("fetch", async () => new Response(null));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/empty/i);

    vi.stubGlobal("fetch", async () => new Response('{"services":[{"id":"a"}]}', { headers: { "content-length": "999" } }));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/incomplete/i);

    vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"services":['));
        controller.error(new Error("socket closed"));
      },
    })));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/incomplete/i);
  });

  it("rejects partial JSON even when the returned subset is valid", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ services: [{ id: "a" }] }, { status: 206 }));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/incomplete/i);
    vi.stubGlobal("fetch", async () => Response.json([{ id: "a" }], { headers: { "content-range": "bytes 0-11/40" } }));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {})).rejects.toThrow(/incomplete/i);
  });

  it("aborts a hanging request at the timeout bound", async () => {
    vi.stubGlobal("fetch", (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
    }));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {}, { timeoutMs: 25 })).rejects.toThrow(/timed out/i);
  });

  it("still times out when a fetch ignores the abort signal", async () => {
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    await expect(fetchInventoryDocument("https://1.1.1.1/services.json", {}, { timeoutMs: 20 })).rejects.toThrow(/timed out/i);
  });

  it("reports a blocked public URL as unreadable destination", async () => {
    await expect(fetchInventoryDocument("https://127.0.0.1/services.json", {})).rejects.toThrow(InventoryFetchError);
    await expect(fetchInventoryDocument("https://127.0.0.1/services.json", {})).rejects.toThrow(/not allowed/i);
  });
});
