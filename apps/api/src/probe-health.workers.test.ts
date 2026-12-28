import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The probe health read inside workerd, not only in Node's fetch implementation: its live GETs and the assembled
 * scoped view must run on Workers with only GET requests to a probe endpoint.
 */
const ENTRY = `
import { assembleProbeHealth, fetchLiveProbe } from "./probe-health";
export default {
  async fetch() {
    const seen = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      seen.push((init && init.method) || "GET");
      if (url.endsWith("/ready")) return Response.json({ ok: true, ready: true, region: "eu", version: "0.1.0" });
      return Response.json({ ok: true, ready: true, region: "eu", version: "0.1.0", capabilities: ["status-spec-v1"] });
    };
    const now = new Date("2026-12-27T12:00:00.000Z");
    const probe = { id: "eu", name: "Europe", instances: [{ id: "eu", key: "k", url: "https://probe.test/api/probe/eu" }] };
    const live = await fetchLiveProbe(probe.instances[0].url, now);
    const at = new Date(now.getTime() - 60_000);
    const view = assembleProbeHealth({
      definitions: [probe],
      statuses: [{ region: "eu", instance: "k", lastAttemptAt: at, lastSuccessAt: at, lastFailureAt: null, lastFailureReason: null, version: null, capabilities: null, infoObservedAt: at, updatedAt: at }],
      monitors: [], workload: [], live: new Map([["eu", live]]), now,
      scope: { workspaceId: "org", projectId: "project", allProjects: false, projectIds: ["project"] },
    });
    return Response.json({ live, view, seen });
  },
};`;

const bundle = async (contents: string) => {
  const out = await build({
    stdin: { contents, resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "ts" },
    bundle: true, write: false, format: "esm", platform: "neutral", target: "es2022",
    conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"],
    external: ["node:*", "cloudflare:*"], logLevel: "silent",
  });
  return out.outputFiles[0].text;
};

let mf: Miniflare;

beforeAll(async () => {
  const api = await bundle(ENTRY);
  mf = new Miniflare({
    workers: [{
      config: {
        name: "api-probe-health", compatibilityDate: "2026-09-01", compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: api } } },
      },
    }],
  });
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
});

describe("probe health on Workers", () => {
  it("reads readiness and capabilities live and returns the scoped observation view", async () => {
    const res = await mf.dispatchFetch("http://api/probes");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.live).toMatchObject({ reachable: true, ready: true, version: "0.1.0", capabilities: ["status-spec-v1"], infoObserved: true });
    expect(body.view.probes[0]).toMatchObject({
      region: "eu", name: "Europe", state: "idle", readiness: "ready", version: "0.1.0",
      capabilities: ["status-spec-v1"], stale: false, lastSuccessAt: "2026-12-27T11:59:00.000Z",
    });
    expect(body.view.scope).toMatchObject({ workspaceId: "org", projectId: "project", allProjects: false });
    expect(body.seen).toEqual(["GET"]);
  });
});
