import { describe, expect, it, vi } from "vitest";
import { configureProbes, resetProbeCapabilities, runInRegion } from "./probes";
import { RESPONSE_PREVIEW_BODY_BYTES, responsePreviewOf, validResponsePreview } from "./response-preview";

describe("response previews", () => {
  it("redacts secret-shaped fields before the body is shown", () => {
    const preview = responsePreviewOf(JSON.stringify({ token: "abcdef", nested: { password: "hidden", ok: false, count: 0, missing: null } }), []);
    const parsed = JSON.parse(preview.body);
    expect(parsed).toMatchObject({ token: "[redacted]", nested: { password: "[redacted]", ok: false, count: 0, missing: null } });
  });

  it("redacts exact header values echoed in any kind of body", () => {
    const preview = responsePreviewOf("the answer used Bearer very-secret-value", ["Bearer very-secret-value", "very-secret-value"]);
    expect(preview.body).not.toContain("very-secret-value");
  });

  it("keeps JSON valid when an exact secret was echoed as a number or boolean", () => {
    const preview = responsePreviewOf(JSON.stringify({ numeric: 123456, flag: true, text: "123456" }), ["123456", "true"]);
    expect(JSON.parse(preview.body)).toEqual({ numeric: "[redacted]", flag: "[redacted]", text: "[redacted]" });
  });

  it("caps the body again when replacing short secrets makes it longer", () => {
    const preview = responsePreviewOf("abcd".repeat(3750), ["abcd"]);
    expect(preview.truncated).toBe(true);
    expect(new TextEncoder().encode(preview.body).byteLength).toBeLessThanOrEqual(RESPONSE_PREVIEW_BODY_BYTES);
    expect(preview.body).not.toContain("abcd");
  });

  it("bounds and marks long bodies without splitting them into invalid bytes", () => {
    const preview = responsePreviewOf("你".repeat(RESPONSE_PREVIEW_BODY_BYTES), []);
    expect(preview.truncated).toBe(true);
    expect(new TextEncoder().encode(preview.body).byteLength).toBeLessThanOrEqual(RESPONSE_PREVIEW_BODY_BYTES);
  });

  it("accepts only the bounded sanitized probe shape", () => {
    expect(validResponsePreview({ body: "ok", truncated: false })).toEqual({ body: "ok", truncated: false });
    expect(validResponsePreview({ body: "ok", truncated: false, extra: "dropped" })).toEqual({ body: "ok", truncated: false });
    expect(validResponsePreview({ body: 1, truncated: false })).toBeUndefined();
    expect(validResponsePreview({ body: "x".repeat(RESPONSE_PREVIEW_BODY_BYTES + 1), truncated: true })).toBeUndefined();
    expect(validResponsePreview(null)).toBeUndefined();
  });
});

describe("response previews through URL probes", () => {
  const input = { type: "http" as const, target: "https://example.com/", method: "GET", expectedStatus: 200, timeoutMs: 1000, captureResponse: true };
  it("requires the response-preview capability instead of trusting an older probe", async () => {
    resetProbeCapabilities();
    configureProbes({ PROBE_REGIONS: '{"preview-old":"https://probe.example.com/"}', PROBE_SECRET: "fixture" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ capabilities: [] })));
    try {
      expect(await runInRegion("preview-old", input)).toEqual({ region: "preview-old", unreachable: "Probe upgrade required for response previews" });
    } finally { vi.unstubAllGlobals(); configureProbes({}); resetProbeCapabilities(); }
  });

  it("rejects a compliant-looking answer that omits the captured body", async () => {
    resetProbeCapabilities();
    configureProbes({ PROBE_REGIONS: '{"preview-missing":"https://probe.example.com/"}', PROBE_SECRET: "fixture" });
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => init?.method === "POST"
      ? Response.json({ ok: true, statusCode: 200, latencyMs: 3 })
      : Response.json({ capabilities: ["http-response-preview-v1"] })));
    try {
      expect(await runInRegion("preview-missing", input)).toMatchObject({ region: "preview-missing", unreachable: "Probe answered with something that is not a result" });
    } finally { vi.unstubAllGlobals(); configureProbes({}); resetProbeCapabilities(); }
  });

  it("sends the opt-in flag and returns only the sanitized preview shape", async () => {
    resetProbeCapabilities();
    configureProbes({ PROBE_REGIONS: '{"preview-good":"https://probe.example.com/"}', PROBE_SECRET: "fixture" });
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ capabilities: ["http-response-preview-v1"] });
      expect(JSON.parse(init.body as string).captureResponse).toBe(true);
      return Response.json({ ok: true, statusCode: 200, latencyMs: 3, responsePreview: { body: "ok", truncated: false, ignored: true }, extra: "dropped" });
    });
    vi.stubGlobal("fetch", fetch);
    try {
      expect(await runInRegion("preview-good", input)).toEqual({ region: "preview-good", outcome: { ok: true, statusCode: 200, latencyMs: 3, responsePreview: { body: "ok", truncated: false } } });
    } finally { vi.unstubAllGlobals(); configureProbes({}); resetProbeCapabilities(); }
  });
});
