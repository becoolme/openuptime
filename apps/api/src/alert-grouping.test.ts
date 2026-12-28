import { afterEach, describe, expect, it } from "vitest";
import { GROUP_RECOVERY_KIND, GROUP_UPDATE_KIND, planAlertGroupFlush } from "./alerts";
import { configureEmail } from "./email";

const at = new Date("2026-12-27T10:00:00Z");
const group = {
  id: "g1", organizationId: "o", projectId: "p", channelId: "c", groupKey: "project", label: "Shop",
  status: "active" as const, cycle: 1, updateIntervalMin: 5, repeatIntervalMin: 30,
  startedAt: new Date(at.getTime() - 60_000), lastSentAt: new Date(at.getTime() - 60_000),
  nextUpdateAt: new Date(at.getTime() - 1000), nextRepeatAt: new Date(at.getTime() + 30 * 60_000), closedAt: null,
};
const channel = { id: "c", organizationId: "o", projectId: "p", type: "slack" as const, name: "Chat", config: { url: "https://hooks.example" }, enabled: true, autoEnable: false, createdAt: at };
const member = (id: string, name: string, over: { active?: boolean; notifiedActive?: boolean } = {}) => ({
  id: `row-${id}`, groupId: "g1", incidentId: id, monitorId: `m-${id}`, monitorName: name, incidentTitle: `${name} is down`,
  cycle: 1, active: over.active ?? true, notifiedActive: over.notifiedActive ?? false, firstDeliveryId: null,
});

afterEach(() => configureEmail({ WEB_ORIGIN: "" } as never));

describe("grouped summary plan", () => {
  it("summarizes additions with the active count and incident links", () => {
    configureEmail({ WEB_ORIGIN: "https://app.example.test" } as never);
    const plan = planAlertGroupFlush({ group, members: [member("i1", "API", { notifiedActive: true }), member("i2", "Web")], channel, now: at });
    expect(plan.deliveries).toHaveLength(1);
    expect(plan.deliveries[0].kind).toBe(GROUP_UPDATE_KIND);
    expect(plan.deliveries[0].groupMessage).toContain("2 still failing");
    expect(plan.deliveries[0].groupMessage).toContain("New: Web");
    expect(plan.deliveries[0].groupMessage).toContain("https://app.example.test/app/incidents/i1");
    expect(plan.deliveries[0].groupMessage).toContain("https://app.example.test/app/incidents/i2");
    expect(plan.deliveries[0].groupedIncidents?.map((x) => x.id)).toEqual(["i1", "i2"]);
    expect(plan.nextRepeatAt).toEqual(new Date(at.getTime() + 30 * 60_000));
    expect(plan.notify).toEqual([
      { id: "row-i1", notifiedActive: true },
      { id: "row-i2", notifiedActive: true },
    ]);
  });

  it("shows how many remain failing after a recovery, and closes only when none remain", () => {
    const twoLeft = planAlertGroupFlush({
      group,
      members: [member("i1", "API", { active: false, notifiedActive: true }), member("i2", "Web", { notifiedActive: true }), member("i3", "DB", { notifiedActive: true })],
      channel, now: at,
    });
    expect(twoLeft.close).toBeUndefined();
    expect(twoLeft.deliveries[0].groupMessage).toContain("2 still failing");
    expect(twoLeft.deliveries[0].groupMessage).toContain("Recovered: API");
    expect(twoLeft.deliveries[0].groupMessage).not.toContain("/app/incidents/i1");
    expect(twoLeft.deliveries[0].groupedIncidents?.map((x) => x.id)).toEqual(["i2", "i3", "i1"]);

    const done = planAlertGroupFlush({
      group,
      members: [member("i1", "API", { active: false, notifiedActive: true }), member("i2", "Web", { active: false, notifiedActive: true })],
      channel, now: at,
    });
    expect(done.close).toBe(true);
    expect(done.nextUpdateAt).toBeNull();
    expect(done.nextRepeatAt).toBeNull();
    expect(done.deliveries[0].kind).toBe(GROUP_RECOVERY_KIND);
    expect(done.deliveries[0].groupMessage).toContain("all incidents recovered");
    expect(done.notify?.every((n) => !n.notifiedActive)).toBe(true);
  });

  it("repeats an unchanged group only when the repeat interval is due, and skips a disabled channel", () => {
    const notDue = planAlertGroupFlush({
      group: { ...group, nextUpdateAt: null },
      members: [member("i1", "API", { notifiedActive: true })],
      channel, now: at,
    });
    expect(notDue.deliveries).toEqual([]);
    const due = planAlertGroupFlush({
      group: { ...group, nextUpdateAt: null, nextRepeatAt: new Date(at.getTime() - 1000) },
      members: [member("i1", "API", { notifiedActive: true })],
      channel, now: at,
    });
    expect(due.deliveries[0].kind).toBe(GROUP_UPDATE_KIND);
    expect(due.deliveries[0].groupMessage).toContain("1 still failing");
    const disabled = planAlertGroupFlush({
      group,
      members: [member("i1", "API", { notifiedActive: true }), member("i2", "Web")],
      channel: { ...channel, enabled: false }, now: at,
    });
    expect(disabled.deliveries).toEqual([]);
    expect(disabled.finished?.[0]).toMatchObject({ status: "skipped", error: "skipped: channel disabled" });
  });
});
