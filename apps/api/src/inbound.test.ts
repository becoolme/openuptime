import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  InboundPayloadError, MAX_INBOUND_BATCH, MAX_LABELS, hashInboundToken, isInboundSource,
  newInboundToken, parseInboundPayload, tokenHint,
} from "./inbound";
import { redactInboundPath } from "./routes/inbound";

const fixture = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../examples/inbound-alerts/${name}.json`, import.meta.url)), "utf8"));

describe("inbound payload normalization", () => {
  it("normalizes the generic firing and recovery fixtures and keeps one stable identity", async () => {
    const [firing] = await parseInboundPayload("generic", fixture("generic-firing"));
    expect(firing).toMatchObject({
      identity: "payments-api-high-errors", state: "firing", summary: "High 5xx rate on payments-api",
      labels: { alertname: "PaymentsApiHighErrors", service: "payments-api", severity: "critical", environment: "production" },
    });
    expect(firing.startsAt.toISOString()).toBe("2026-12-01T10:00:00.000Z");
    expect(firing.endsAt).toBeNull();
    const [recovery] = await parseInboundPayload("generic", fixture("generic-recovery"));
    expect(recovery).toMatchObject({ identity: firing.identity, state: "resolved" });
    expect(recovery.endsAt?.toISOString()).toBe("2026-12-01T10:15:00.000Z");
    expect(recovery.eventAt).toEqual(recovery.endsAt);
  });

  it("normalizes Alertmanager and Grafana webhook fixtures, including the zero endsAt of a firing alert", async () => {
    for (const [source, name, fingerprint, summary] of [
      ["alertmanager", "InstanceDown", "fp:a1b2c3d4e5f60718", "Instance api-1.example.com is down"],
      ["grafana", "CheckoutLatencyHigh", "fp:f0e1d2c3b4a59687", "Checkout p95 latency is above 800 ms"],
    ] as const) {
      const [firing] = await parseInboundPayload(source, fixture(`${source}-firing`));
      expect(firing).toMatchObject({ identity: fingerprint, state: "firing", summary, labels: expect.objectContaining({ alertname: name }) });
      expect(firing.endsAt).toBeNull();
      const [recovery] = await parseInboundPayload(source, fixture(`${source}-recovery`));
      expect(recovery).toMatchObject({ identity: fingerprint, state: "resolved", summary });
      expect(recovery.endsAt).toBeInstanceOf(Date);
    }
  });

  it("normalizes a batch containing both firing and recovery members for every format", async () => {
    for (const source of ["generic", "alertmanager", "grafana"] as const) {
      const firing = fixture(`${source}-firing`);
      const recovery = fixture(`${source}-recovery`);
      const batch = { ...firing, status: "firing", alerts: [...firing.alerts, ...recovery.alerts] };
      if (source === "generic") delete batch.status;
      const parsed = await parseInboundPayload(source, batch);
      expect(parsed.map((a) => a.state)).toEqual(["firing", "resolved"]);
      expect(parsed[0].identity).toBe(parsed[1].identity);
    }
  });

  it("bounds labels and summary, strips control characters, and derives a stable identity from labels without one", async () => {
    const labels: Record<string, unknown> = { alertname: "DiskFull", summary: "x".repeat(500) + "\u0000", [ "k".repeat(100) ]: "v".repeat(400) };
    for (let i = 0; i < 50; i++) labels[`k${i}`] = i;
    const payload = { id: "disk-1", state: "firing", startsAt: "2026-12-01T10:00:00Z", summary: "s".repeat(600) + "\n", labels };
    const [one] = await parseInboundPayload("generic", payload);
    expect(Object.keys(one.labels)).toHaveLength(MAX_LABELS);
    expect(Object.values(one.labels).every((v) => v.length <= 200 && !/[\u0000-\u001f\u007f]/.test(v))).toBe(true);
    expect(Object.keys(one.labels).every((k) => k.length <= 64)).toBe(true);
    expect(one.summary).toHaveLength(300);
    expect(one.summary).not.toMatch(/[\u0000-\u001f\u007f]/);

    const withLabels = { status: "firing", startsAt: "2026-12-01T10:00:00Z", labels: { b: "2", a: "1" } };
    const reordered = { status: "firing", startsAt: "2026-12-01T10:00:00Z", labels: { a: "1", b: "2" } };
    const [first] = await parseInboundPayload("alertmanager", { alerts: [withLabels] });
    const [second] = await parseInboundPayload("alertmanager", { alerts: [reordered] });
    expect(first.identity).toMatch(/^labels:[0-9a-f]{64}$/);
    expect(second.identity).toBe(first.identity);
    expect(first.summary).toBe(first.identity);
  });

  it("derives distinct identities before trimming labels for display", async () => {
    const labels = Object.fromEntries(Array.from({ length: MAX_LABELS }, (_, i) => [`a${i}`, "common"]));
    const alerts = ["one", "two"].map(host => ({ status: "firing", startsAt: "2026-12-01T10:00:00Z", labels: { ...labels, host } }));
    const [one, two] = await parseInboundPayload("alertmanager", { alerts });
    expect(one.labels).toEqual(two.labels);
    expect(one.identity).not.toEqual(two.identity);
    const [single] = await parseInboundPayload("grafana", { commonLabels: { service: "billing" }, alerts: [{ ...alerts[0], labels: undefined }] });
    expect(single.labels).toEqual({ service: "billing" });
  });

  it("rejects malformed, empty and oversized batches", async () => {
    const rejects = async (source: "generic" | "alertmanager" | "grafana", body: unknown, pattern: RegExp) => {
      await expect(parseInboundPayload(source, body)).rejects.toThrow(InboundPayloadError);
      await expect(parseInboundPayload(source, body)).rejects.toThrow(pattern);
    };
    const alert = { status: "firing", startsAt: "2026-12-01T10:00:00Z" };
    await rejects("generic", { ...alert, id: "a".repeat(201) }, /id exceeds/);
    await rejects("grafana", { alerts: [{ ...alert, fingerprint: "b".repeat(129) }] }, /fingerprint exceeds/);
    await rejects("generic", {}, /alerts array/);
    await rejects("generic", { alerts: [] }, /no alerts/);
    await rejects("generic", { alerts: [{ state: "firing", startsAt: "2026-12-01T10:00:00Z" }] }, /id is required/);
    await rejects("generic", { id: "a", state: "maybe", startsAt: "2026-12-01T10:00:00Z" }, /firing or resolved/);
    await rejects("generic", { id: "a", state: "firing", startsAt: "not-a-date" }, /ISO 8601/);
    await rejects("generic", { id: "a", state: "resolved", startsAt: "2026-12-01T10:00:00Z", endsAt: "2026-12-01T09:00:00Z" }, /before startsAt/);
    await rejects("alertmanager", { alerts: [{ status: "firing", startsAt: "2026-12-01T10:00:00Z" }] }, /fingerprint or labels/);
    const many = Array.from({ length: MAX_INBOUND_BATCH + 1 }, (_, i) => ({ id: `a${i}`, state: "firing", startsAt: "2026-12-01T10:00:00Z" }));
    await rejects("generic", { alerts: many }, /At most/);
    await rejects("alertmanager", [], /JSON object/);
    // an outbound OpenUptime webhook payload is not accepted as an inbound generic event, so a channel pointing back cannot loop
    await rejects("generic", { kind: "incident.opened", status: "down", incident: { id: "i1", title: "Down" }, monitor: { name: "API", target: "https://x" } }, /alerts array/);
  });
});

describe("inbound credentials", () => {
  it("generates opaque oui_ tokens and stores only their hash and a short hint", async () => {
    const a = newInboundToken();
    const b = newInboundToken();
    expect(a).toMatch(/^oui_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    const hash = await hashInboundToken(a);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(a);
    expect(tokenHint(a)).toBe(a.slice(0, 8));
    expect(tokenHint(a)).not.toBe(a);
  });

  it("knows exactly the three configured sources", () => {
    expect(["generic", "alertmanager", "grafana"].every(isInboundSource)).toBe(true);
    expect(isInboundSource("webhook")).toBe(false);
    expect(isInboundSource("")).toBe(false);
  });

  it("redacts the token before an inbound path can reach a log line", () => {
    expect(redactInboundPath("/api/inbound/webhook/grafana/oui_secret-token-123")).toBe("/api/inbound/webhook/grafana/••••");
    expect(redactInboundPath("/api/inbound")).toBe("/api/inbound");
  });
});
