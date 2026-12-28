import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The coordinator's outbound probe endpoints inside workerd (the Cloudflare Workers deployment), with the probe token
 * hash and result validation running on the Workers runtime rather than Node's.
 */
const ENTRY = `
import { Hono } from "hono";
import { probeJobs } from "./routes/probe-jobs";
import { hashProbeToken } from "./probe-protocol";

const token = "oup_${"a".repeat(64)}";
const tokenHash = await hashProbeToken(token);
const leaseToken = "11111111-1111-1111-1111-111111111111";
let probe = {
  id: "22222222-2222-2222-2222-222222222222", organizationId: "org", projectId: "33333333-3333-3333-3333-333333333333",
  name: "Office", region: "office", tokenHint: "aaaa", capabilities: [], version: "",
  lastSeenAt: null, lastClaimAt: null, lastResultAt: null, lastError: null,
  createdAt: new Date(), rotatedAt: null, revokedAt: null,
};
let job = {
  id: "44444444-4444-4444-4444-444444444444", probeId: probe.id, organizationId: "org", projectId: probe.projectId,
  monitorId: null, region: "office", payload: { type: "http", target: "http://internal.example/" },
  state: "pending", leaseToken: null, leaseUntil: null, attempts: 0, expiresAt: new Date(Date.now() + 30000),
  result: null, createdAt: new Date(), completedAt: null,
};
const repo = {
  async enrolledProbeByTokenHash(hash) { return hash === tokenHash ? probe : null; },
  async touchEnrolledProbe(id, info) { if (id !== probe.id || probe.revokedAt) return false; probe = { ...probe, lastSeenAt: info.at, capabilities: info.capabilities, version: info.version }; return true; },
  async claimProbeJobs(id, limit, leaseSec, now) {
    if (id !== probe.id || job.state !== "pending" || job.leaseToken) return [];
    job = { ...job, state: "leased", leaseToken, leaseUntil: new Date(now.getTime() + leaseSec * 1000), attempts: job.attempts + 1 };
    return [job];
  },
  async completeProbeJob(input) {
    if (input.probeId !== probe.id || input.jobId !== job.id) return "not_found";
    if (probe.revokedAt) return "revoked";
    if (job.state === "completed") return "duplicate";
    if (job.state !== "leased" || job.leaseToken !== input.leaseToken) return "stale";
    job = { ...job, state: "completed", result: input.result, payload: {}, leaseToken: null };
    return "accepted";
  },
  async recordEnrolledProbeResult() {},
  async expireProbeJob() {},
  async probeJob() { return job; },
};
const app = new Hono();
app.use("*", async (c, next) => { c.set("repo", repo); await next(); });
app.route("/api/probe", probeJobs);
export default app;
`;

const token = "oup_" + "a".repeat(64);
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
        name: "outbound-probe-coordinator",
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

const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

describe("outbound probe coordinator on Workers", () => {
  it("claims over HTTPS, accepts one result, and rejects a duplicate or a wrong token", async () => {
    const unauthorized = await mf.dispatchFetch("http://api/api/probe/claim", { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" });
    expect(unauthorized.status).toBe(401);

    const claim = await mf.dispatchFetch("http://api/api/probe/claim", { method: "POST", headers, body: JSON.stringify({ limit: 1, leaseSec: 30, capabilities: ["outbound-probe-v1"], version: "0.1.0" }) });
    expect(claim.status).toBe(200);
    const claimed = await claim.json() as { jobs: { id: string; leaseToken: string }[] };
    expect(claimed.jobs).toHaveLength(1);
    const job = claimed.jobs[0];
    expect(job.leaseToken).toBe("11111111-1111-1111-1111-111111111111");

    const submit = () => mf.dispatchFetch(`http://api/api/probe/jobs/${job.id}/result`, {
      method: "POST", headers, body: JSON.stringify({ leaseToken: job.leaseToken, result: { ok: true, statusCode: 200, latencyMs: 5 } }),
    });
    const first = await submit();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ accepted: true });
    const duplicate = await submit();
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ code: "duplicate_result" });

    const wrongProbe = await mf.dispatchFetch(`http://api/api/probe/jobs/${job.id}/result`, {
      method: "POST", headers: { authorization: `Bearer oup_${"b".repeat(64)}`, "content-type": "application/json" },
      body: JSON.stringify({ leaseToken: job.leaseToken, result: { ok: true } }),
    });
    expect(wrongProbe.status).toBe(401);
  });
});
