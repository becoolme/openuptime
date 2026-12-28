import type { ProbeStatusUpdate, Repo } from "@openuptime/repo";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PROBE_CONTACT_WRITE_MS, probeInstanceKey, recordProbeContact, resetProbeContacts } from "./probe-contact";

const url = "https://probe.test/api/probe/eu?token=secret";
const start = Date.parse("2026-12-27T12:00:00.000Z");
const contact = (after: number, failure: string | null = null, version = "0.1.0") => ({
  region: "eu", url, at: new Date(start + after), failure, info: { observedAt: new Date(start), version, capabilities: ["status-spec-v1"] },
});
const store = (fail = false) => {
  const written: ProbeStatusUpdate[] = [];
  const repo = { recordProbeStatus: vi.fn(async (u: ProbeStatusUpdate) => { if (fail) throw new Error("database is away"); written.push(u); }) };
  return { repo: repo as unknown as Repo, written };
};

describe("recording probe contact", () => {
  beforeEach(() => resetProbeContacts());

  it("writes an unchanged contact only now and then, and a change at once", async () => {
    const { repo, written } = store();
    await recordProbeContact(repo, contact(0));
    await recordProbeContact(repo, contact(1000));
    expect(written).toHaveLength(1);
    await recordProbeContact(repo, contact(2000, "Probe answered 503"));
    await recordProbeContact(repo, contact(3000));
    await recordProbeContact(repo, contact(4000, null, "0.2.0"));
    expect(written).toHaveLength(4);
    expect(written[1]).toMatchObject({ failureReason: "Probe answered 503" });
    await recordProbeContact(repo, contact(4000 + PROBE_CONTACT_WRITE_MS, null, "0.2.0"));
    expect(written).toHaveLength(5);
  });

  it("keeps the endpoint out of the record", async () => {
    const { repo, written } = store();
    await recordProbeContact(repo, contact(0, `Probe unreachable: connect ECONNREFUSED ${url}`));
    expect(written[0]).toMatchObject({ instance: await probeInstanceKey(url), failureReason: "Probe unreachable" });
    expect(JSON.stringify(written)).not.toMatch(/probe\.test|secret/);
    expect(await probeInstanceKey(url)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("does not fail a check when the record is unavailable, and tries again next time", async () => {
    await recordProbeContact(store(true).repo, contact(0));
    const { repo, written } = store();
    await recordProbeContact(repo, contact(1000));
    expect(written).toHaveLength(1);
  });
});
