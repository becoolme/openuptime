import type { AlertGroupEventInput, NormalizedInboundAlert, NewInboundIntegration } from "@openuptime/repo";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as s from "./schema";
import { testDatabase } from "./test-db";

let test: Awaited<ReturnType<typeof testDatabase>>;
const org = "d1-alerting";
const grouping = { reminderIntervalMin: null, reminderEmail: false, escalation: [], groupingMode: "project" as const, groupingTag: null, groupingUpdateMin: 5, groupingRepeatMin: null };
beforeAll(async () => {
  test = await testDatabase();
  await test.db.insert(s.organization).values({ id: org, name: org, slug: org, createdAt: new Date() });
}, 30000);
afterAll(async () => { await test?.close(); });

async function source(name: string) {
  const project = await test.repo.createProject(org, name);
  const [channel] = await test.db.insert(s.alertChannel).values({ organizationId: org, projectId: project.id, type: "slack", name, config: { url: "https://hooks.example.test/a" } }).returning();
  const integration = await test.repo.createInboundIntegration(org, project.id, { name, source: "generic", channelIds: [channel.id], tokenHash: `hash-${name}`, tokenHint: "abcd", enabled: true } as NewInboundIntegration);
  return { project, channel, integration };
}
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));
const event = (state: "firing" | "resolved", start: number, when = start): NormalizedInboundAlert => ({
  identity: "disk", state, summary: "Disk full", labels: { host: "a" }, startsAt: at(start), endsAt: state === "resolved" ? at(when) : null, eventAt: at(when),
});
const live = { suppressed: false };

it("opens one incident for an alert reported several times at once", async () => {
  const { project, integration } = await source("Concurrent");
  const results = await Promise.all(Array.from({ length: 6 }, () => test.repo.recordInboundAlert(integration, event("firing", 0), live)));
  expect(results.map((r) => r?.action).sort()).toEqual(["duplicate", "duplicate", "duplicate", "duplicate", "duplicate", "opened"]);
  const incidents = await test.db.select().from(s.incident).where(eq(s.incident.projectId, project.id));
  expect(incidents).toHaveLength(1);
  expect(incidents[0]).toMatchObject({ number: 1, severity: "major", auto: true, monitorId: null, evaluationNote: "inbound:generic" });
});

it("closes an alert, ignores what arrives late and opens the next occurrence as a new incident", async () => {
  const { integration } = await source("Order");
  const send = (e: NormalizedInboundAlert) => test.repo.recordInboundAlert(integration, e, live);
  const opened = await send(event("firing", 0));
  const resolved = await send(event("resolved", 0, 5));
  expect(resolved).toMatchObject({ action: "resolved", notify: "resolved", incident: { id: opened!.incident!.id, status: "resolved" } });
  expect(await test.db.select().from(s.incidentUpdate).where(eq(s.incidentUpdate.incidentId, opened!.incident!.id))).toHaveLength(2);
  expect(await send(event("firing", 0))).toMatchObject({ action: "ignored" });
  expect(await send(event("resolved", 0, 5))).toMatchObject({ action: "duplicate" });
  const next = await send(event("firing", 10));
  expect(next).toMatchObject({ action: "opened", incident: { number: 2 } });
  expect(await test.repo.inboundSourcesOf(org, [next!.incident!.id])).toEqual([{ incidentId: next!.incident!.id, active: true, channelIds: integration.channelIds }]);
});

it("sends an opening held back by maintenance once, on the first repeat after it", async () => {
  const { integration } = await source("Maintenance");
  expect(await test.repo.recordInboundAlert(integration, event("firing", 0), { suppressed: true })).toMatchObject({ action: "opened", alert: { openingSuppressed: true } });
  expect(await test.repo.recordInboundAlert(integration, event("firing", 0), live)).toMatchObject({ action: "duplicate", notify: "opened" });
  expect(await test.repo.recordInboundAlert(integration, event("firing", 0), live)).toMatchObject({ action: "duplicate", notify: null });
});

it.each(["revoke", "delete"] as const)("closes what a source left open on %s and accepts nothing after it", async (how) => {
  const { channel, integration } = await source(`Close ${how}`);
  const opened = await test.repo.recordInboundAlert(integration, event("firing", 0), live);
  expect(await test.repo.inboundUsingChannel(org, channel.id, null)).toEqual([{ id: integration.id, name: integration.name }]);
  expect(how === "revoke" ? await test.repo.revokeInboundIntegration(org, integration.id, []) : await test.repo.deleteInboundIntegration(org, integration.id, [])).toBeFalsy();
  if (how === "revoke") expect((await test.repo.revokeInboundIntegration(org, integration.id, null))?.revokedAt).toBeInstanceOf(Date);
  else expect(await test.repo.deleteInboundIntegration(org, integration.id, null)).toBe(true);
  const [incident] = await test.db.select().from(s.incident).where(eq(s.incident.id, opened!.incident!.id));
  expect(incident.status).toBe("resolved");
  expect(incident.resolvedAt).toBeInstanceOf(Date);
  const updates = await test.db.select().from(s.incidentUpdate).where(eq(s.incidentUpdate.incidentId, incident.id));
  expect(updates.at(-1)).toMatchObject({ visibility: "internal", body: `The inbound alert source was ${how}d.` });
  expect(await test.repo.recordInboundAlert(integration, event("firing", 20), live)).toBeNull();
  expect(await test.repo.inboundUsingChannel(org, channel.id, null)).toEqual([]);
});

it("sends one first alert for failures that arrive together, then one summary, and releases the group when the rule changes", async () => {
  const { project, channel } = await source("Groups");
  await test.repo.saveProjectAlerting(org, project.id, grouping);
  const incidents = await test.db.insert(s.incident).values([1, 2, 3].map((number) => ({ organizationId: org, projectId: project.id, number, title: `Down ${number}` }))).returning();
  const failure = (i: typeof incidents[number], kind: AlertGroupEventInput["kind"] = "incident.opened"): AlertGroupEventInput => ({
    organizationId: org, projectId: project.id, channelId: channel.id, groupKey: "project", label: "Groups", updateIntervalMin: 5, repeatIntervalMin: null,
    incidentId: i.id, monitorId: null, monitorName: i.title, incidentTitle: i.title, startedAt: i.startedAt, kind,
  });
  const results = await Promise.all(incidents.map((i) => test.repo.recordAlertGroupEvent(failure(i))));
  expect(results.map((r) => r.action).sort()).toEqual(["added", "added", "first"]);
  expect(results.filter((r) => r.queued)).toHaveLength(1);
  expect((await test.repo.recordAlertGroupEvent(failure(incidents[0]))).action).toBe("duplicate");

  const plan: Parameters<typeof test.repo.flushAlertGroups>[1] = ({ group, members }) => ({
    deliveries: [{ organizationId: org, projectId: project.id, channelId: channel.id, channelName: "Groups", channelType: "slack", kind: "incident.group", incidentId: null,
      monitorName: null, groupMessage: `${members.length} down`, groupedIncidents: members.map((m) => ({ id: m.incidentId, title: m.incidentTitle, state: "active" })) }],
    notify: members.map((m) => ({ id: m.id, notifiedActive: true })), lastSentAt: new Date(), nextUpdateAt: null, nextRepeatAt: null, close: false, group,
  }) as never;
  expect(await test.repo.flushAlertGroups(10, plan)).toEqual([]); // not due yet
  await test.db.update(s.alertGroup).set({ nextUpdateAt: new Date(Date.now() - 1000) }).where(eq(s.alertGroup.projectId, project.id));
  expect(await test.repo.pendingHousekeeping!()).toMatchObject({ alertGroups: true });
  const flushed = (await Promise.all([1, 2, 3].map(() => test.repo.flushAlertGroups(10, plan)))).flat();
  expect(flushed.map((d) => d.groupMessage)).toEqual(["3 down"]);
  expect((await test.repo.incidentDeliveries(org, incidents[1].id, null)).map((d) => d.kind)).toContain("incident.group");

  await test.repo.saveProjectAlerting(org, project.id, { ...grouping, groupingRepeatMin: 30 });
  const status = async () => (await test.db.select().from(s.alertGroup).where(eq(s.alertGroup.projectId, project.id)))[0].status;
  expect(await status()).toBe("active");
  await test.repo.saveProjectAlerting(org, project.id, { ...grouping, groupingMode: "off" });
  expect(await status()).toBe("resolved");
});
