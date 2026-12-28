import { describe, expect, it } from "vitest";
import type { EnrolledProbe } from "@openuptime/repo";
import { enrolledProbeView, probeConnectionState, probeJobPayload } from "./outbound-probes";
import { probeReason } from "./probe-info";
import { probeJobResultOf } from "./probe-outcome";
import { probeTokenOf } from "./routes/probe-jobs";
import { hashProbeToken, newProbeToken, probeTokenHint, PROBE_TOKEN_PATTERN } from "./probe-protocol";

const probe: EnrolledProbe = {
  id: "11111111-1111-1111-1111-111111111111", organizationId: "org", projectId: "22222222-2222-2222-2222-222222222222",
  name: "Office", region: "office", tokenHint: "abcd", capabilities: ["outbound-probe-v1"], version: "0.1.0",
  lastSeenAt: new Date("2026-12-27T10:00:00Z"), lastClaimAt: null, lastResultAt: null, lastError: null,
  createdAt: new Date("2026-12-27T09:00:00Z"), rotatedAt: null, revokedAt: null,
};

describe("outbound probe helpers", () => {
  it("derives connection state from last seen and revocation", () => {
    const seen = probe.lastSeenAt!.getTime();
    expect(probeConnectionState(probe, seen + 1000)).toBe("connected");
    expect(probeConnectionState(probe, seen + 60_000)).toBe("disconnected");
    expect(probeConnectionState({ ...probe, lastSeenAt: null }, seen)).toBe("disconnected");
    expect(probeConnectionState({ ...probe, revokedAt: new Date(seen) }, seen)).toBe("revoked");
    const view = enrolledProbeView(probe, seen + 1000);
    expect(view).toMatchObject({ connection: "connected", connected: true, region: "office" });
    expect(JSON.stringify(view)).not.toContain("tokenHash");
  });

  it("generates and hashes opaque probe tokens without storing the value", async () => {
    const token = newProbeToken();
    expect(token).toMatch(PROBE_TOKEN_PATTERN);
    expect(probeTokenHint(token)).toBe(token.slice(-4));
    const hash = await hashProbeToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(probeTokenOf(`Bearer ${token}`)).toBe(token);
    expect(probeTokenOf(`Bearer ${token}x`)).toBeNull();
    expect(probeTokenOf("Basic abc")).toBeNull();
  });

  it("redacts URLs, addresses and control characters from operator-visible errors", () => {
    const text = probeReason("connect to https://internal.example/secret?token=abc 10.0.0.5:8080 localhost:9000\nboom");
    expect(text).not.toMatch(/internal\.example|10\.0\.0\.5|localhost|token=abc/);
    expect(text).toContain("boom");
  });

  it("sanitizes submitted job results to the bounded outcome shape", () => {
    const result = probeJobResultOf({ ok: true, statusCode: 200, latencyMs: 42, extra: "dropped", fieldValues: null });
    expect(result).toEqual({ ok: true, statusCode: 200, latencyMs: 42 });
    const preview = probeJobResultOf({ ok: true, statusCode: 200, latencyMs: 42, responsePreview: { body: "ok", truncated: false, extra: "dropped" } });
    expect(preview).toEqual({ ok: true, statusCode: 200, latencyMs: 42, responsePreview: { body: "ok", truncated: false } });
    expect(probeJobResultOf({ ok: false, inconclusive: true, error: "Target is not allowed by this probe" })).toMatchObject({ ok: false, inconclusive: true });
    expect(probeJobResultOf({ nope: true })).toBeNull();
    expect(probeJobResultOf("string")).toBeNull();
  });

  it("builds the same check payload fields the synchronous probe sends", () => {
    const p = probeJobPayload({ type: "http", target: "http://internal.example/", method: "GET", expectedStatus: 200, timeoutMs: 5000, keyword: "ok", keywordMode: "contains", headers: { authorization: "Bearer x" }, captureResponse: true, metrics: [{ path: "$.depth", name: "Queue depth" }] });
    expect(p).toMatchObject({ type: "http", target: "http://internal.example/", method: "GET", expectedStatus: 200, timeoutMs: 5000, keyword: "ok", headers: { authorization: "Bearer x" }, captureResponse: true, metrics: [{ path: "$.depth", name: "Queue depth" }] });
    expect(p).not.toHaveProperty("mcpConfig");
  });
});
