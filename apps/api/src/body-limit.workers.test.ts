import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_BODY_LIMIT_BYTES } from "./middleware";

/**
 * The middleware inside workerd, not only in Node's fetch implementation. The worker reports whether the handler ran,
 * so a 413 cannot hide a route that already parsed the body.
 */
const ENTRY = `
import { Hono } from "hono";
import { apiBodyLimit } from "./middleware";
let hit = false;
const app = new Hono();
app.use("*", apiBodyLimit);
app.post("/api/ordinary", async (c) => {
  hit = true;
  await c.req.json();
  return c.json({ ok: true });
});
app.get("/hits", (c) => c.json({ hit }));
export default app;`;

let mf: Miniflare;

beforeAll(async () => {
  const out = await build({
    stdin: { contents: ENTRY, resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    external: ["node:*", "cloudflare:*"],
    logLevel: "silent",
  });
  mf = new Miniflare({
    workers: [{
      config: {
        name: "api-body-limit",
        compatibilityDate: "2026-09-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: out.outputFiles[0].text } } },
      },
    }],
  });
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
});

describe("apiBodyLimit on Workers", () => {
  it("rejects an oversized ordinary POST with 413 before the handler parses it", async () => {
    const res = await mf.dispatchFetch("http://api/api/ordinary", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(API_BODY_LIMIT_BYTES) }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Request body too large" });
    const hits = await mf.dispatchFetch("http://api/hits");
    expect(await hits.json()).toEqual({ hit: false });
  });
});
