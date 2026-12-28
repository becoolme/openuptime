import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, createDb, createRepo, eq, migrate, schema, inArray } from "@openuptime/db-pg";
import type { Monitor } from "@openuptime/repo";
import { GROUP_RECOVERY_KIND, GROUP_UPDATE_KIND, dispatchAlert, flushAlertGroups, planAlertGroupFlush, retryDeliveries } from "./alerts";
import { inboundAlertEvent } from "./inbound";
import { configureEmail } from "./email";
import { unmetered, type Entitlements } from "./entitlements";
import { checkOne, resolveIncident } from "./scheduler";

vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));
vi.mock("@openuptime/kit/pinnedfetch", () => ({ pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init), outboundProxy: () => null, useOutboundProxy: () => {} }));

// These tests run the workers that send every due summary and retry in the database, whoever queued it. Test files run in
// parallel, so in a shared database they would send each other's alerts: this one gets a database of its own.
const base = process.env.TEST_DATABASE_URL;
const ownDatabase = `openuptime_grouping_${crypto.randomUUID().slice(0, 8)}`;
const url = base && Object.assign(new URL(base), { pathname: `/${ownDatabase}` }).href;
async function admin(statement: string) {
  const server = createDb(base!, { max: 1 });
  try { await server.$client.unsafe(statement); } finally { await server.$client.end(); }
}
const db = url ? createDb(url, { max: 4 }) : undefined!;
const repo = url ? createRepo(db) : undefined!;
const orgIds: string[] = [];
let sent: { url: string; text: string }[] = [];

beforeAll(async () => {
  if (url) {
    await admin(`create database ${ownDatabase}`);
    await migrate(db);
  }
  configureEmail({ WEB_ORIGIN: "https://app.example.test" } as never);
}, 120_000); // every migration runs here, which is slow while the other files keep the server busy
afterAll(async () => {
  if (!url) return;
  await db.$client.end();
  await admin(`drop database if exists ${ownDatabase} with (force)`);
}, 60_000);
beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (requestUrl: string, init: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
    sent.push({ url: String(requestUrl), text: body.text ?? "" });
    return new Response("ok", { status: 200 });
  }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  if (url && orgIds.length) await db.delete(schema.organization).where(inArray(schema.organization.id, orgIds.splice(0)));
});

type Setup = { orgId: string; projectId: string; channelIds: string[] };

async function setup(o: { mode?: "off" | "project" | "tag"; tag?: string | null; update?: number; repeat?: number | null; channels?: string[] } = {}): Promise<Setup> {
  const orgId = `grouping-${crypto.randomUUID()}`;
  orgIds.push(orgId);
  await db.insert(schema.organization).values({ id: orgId, name: "Grouping", slug: orgId, createdAt: new Date() });
  const [project] = await db.insert(schema.project).values({
    organizationId: orgId, name: "Shop", alertingCustom: true,
    groupingMode: o.mode ?? "project", groupingTag: o.tag ?? null,
    groupingUpdateMin: o.update ?? 5, groupingRepeatMin: o.repeat === undefined ? 60 : o.repeat,
  }).returning();
  const channelIds: string[] = [];
  for (const name of o.channels ?? ["A"]) {
    const [channel] = await db.insert(schema.alertChannel).values({
      organizationId: orgId, projectId: project.id, type: "slack", name: `Chat ${name}`,
      config: { url: `https://hooks.example.test/${name.toLowerCase()}` },
    }).returning();
    channelIds.push(channel.id);
  }
  return { orgId, projectId: project.id, channelIds };
}

type Failure = { monitor: Monitor; incident: { id: string; title: string; startedAt: Date; resolvedAt: Date | null }; ev: Parameters<typeof dispatchAlert>[2] };

async function openFailure(orgId: string, projectId: string, name: string, tags: string[] = []): Promise<Failure> {
  const [monitor] = await db.insert(schema.monitor).values({
    organizationId: orgId, projectId, name, target: `https://${name}.example.test`, type: "http", tags,
  }).returning();
  const [incident] = await db.insert(schema.incident).values({
    organizationId: orgId, projectId, monitorId: monitor.id, title: `${name} is down`, auto: true, severity: "major",
  }).returning();
  const ev = {
    kind: "incident.opened" as const,
    incident: { id: incident.id, title: incident.title, startedAt: incident.startedAt, resolvedAt: incident.resolvedAt },
    monitor: { id: monitor.id, projectId, name: monitor.name, target: monitor.target, type: monitor.type, tags: monitor.tags },
    reason: "Connection refused",
  };
  return { monitor, incident, ev };
}

function resolvedEvent(f: Failure): Parameters<typeof dispatchAlert>[2] {
  return {
    kind: "incident.resolved",
    incident: { ...f.incident, resolvedAt: new Date() },
    monitor: { id: f.monitor.id, projectId: f.monitor.projectId, name: f.monitor.name, target: f.monitor.target, type: f.monitor.type, tags: f.monitor.tags },
  };
}

async function resolve(orgId: string, f: Failure) {
  const resolvedAt = new Date();
  await db.update(schema.incident).set({ resolvedAt, status: "resolved" }).where(eq(schema.incident.id, f.incident.id));
  await dispatchAlert(repo, orgId, { ...resolvedEvent(f), incident: { ...f.incident, resolvedAt } });
}

async function makeDue(orgId: string) {
  await db.update(schema.alertGroup).set({ nextUpdateAt: new Date(Date.now() - 1000) })
    .where(and(eq(schema.alertGroup.organizationId, orgId), eq(schema.alertGroup.status, "active")));
}
const groupsOf = (orgId: string) =>
  db.select().from(schema.alertGroup).where(eq(schema.alertGroup.organizationId, orgId));
const deliveriesOf = (orgId: string) =>
  db.select().from(schema.alertDelivery).where(eq(schema.alertDelivery.organizationId, orgId));

describe.skipIf(!url)("grouped chat alerts", () => {
  it("leaves delivery unchanged when grouping is disabled", async () => {
    const { orgId, projectId } = await setup({ mode: "off" });
    const a = await openFailure(orgId, projectId, "API");
    const b = await openFailure(orgId, projectId, "Web");
    await dispatchAlert(repo, orgId, a.ev);
    await dispatchAlert(repo, orgId, b.ev);
    expect(sent).toHaveLength(2);
    expect(await groupsOf(orgId)).toHaveLength(0);
  });

  it("sends the first of twelve concurrent failures immediately and one summary with the count and every incident link", async () => {
    const { orgId, projectId } = await setup();
    const failures = await Promise.all(Array.from({ length: 12 }, (_, i) => openFailure(orgId, projectId, `API ${i + 1}`)));
    await Promise.all(failures.map((f) => dispatchAlert(repo, orgId, f.ev)));
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("is down");
    const opened = (await deliveriesOf(orgId)).filter((d) => d.kind === "incident.opened");
    expect(opened).toHaveLength(1);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent).toHaveLength(2);
    const summary = sent[1].text;
    expect(summary).toContain("12 still failing");
    for (const f of failures) expect(summary).toContain(`https://app.example.test/app/incidents/${f.incident.id}`);
    const summaryRows = (await deliveriesOf(orgId)).filter((d) => d.kind === GROUP_UPDATE_KIND);
    expect(summaryRows).toHaveLength(1);
    expect(summaryRows[0].groupedIncidents?.map((x) => x.id).sort()).toEqual(failures.map((f) => f.incident.id).sort());
    expect(summaryRows[0].status).toBe("sent");
  });

  it("shows how many are still failing after a recovery and announces full recovery once after the last clears", async () => {
    const { orgId, projectId } = await setup();
    const failures = await Promise.all(Array.from({ length: 3 }, (_, i) => openFailure(orgId, projectId, `Service ${i + 1}`)));
    for (const f of failures) await dispatchAlert(repo, orgId, f.ev);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("3 still failing");

    await resolve(orgId, failures[0]);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    const two = sent.at(-1)!.text;
    expect(two).toContain("2 still failing");
    expect(two).toContain("Recovered: Service 1");
    expect(two).not.toContain(failures[0].incident.id);
    expect(two).toContain(failures[1].incident.id);
    expect(two).toContain(failures[2].incident.id);

    await resolve(orgId, failures[1]);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("1 still failing");
    expect(sent.at(-1)!.text).not.toContain("all incidents recovered");

    await resolve(orgId, failures[2]);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    const recoveryText = sent.at(-1)!.text;
    expect(recoveryText).toContain("all incidents recovered");
    const before = sent.length;
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.length).toBe(before);
    // redelivering the recovery does not announce it again
    await dispatchAlert(repo, orgId, resolvedEvent(failures[2]));
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.length).toBe(before);
    expect((await groupsOf(orgId))[0].status).toBe("resolved");
    const recoveries = (await deliveriesOf(orgId)).filter((d) => d.kind === GROUP_RECOVERY_KIND);
    expect(recoveries).toHaveLength(1);
    expect(recoveries[0].groupedIncidents?.map((x) => x.id).sort()).toEqual(failures.map((f) => f.incident.id).sort());
  });

  it("shows a newly failing member at the next update even while the unchanged group waits for a longer repeat", async () => {
    const { orgId, projectId } = await setup({ update: 5, repeat: 60 });
    const first = await openFailure(orgId, projectId, "First");
    await dispatchAlert(repo, orgId, first.ev);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect((await groupsOf(orgId))[0].nextRepeatAt!.getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);

    const second = await openFailure(orgId, projectId, "Second");
    await dispatchAlert(repo, orgId, second.ev);
    const group = (await groupsOf(orgId))[0];
    expect(group.nextUpdateAt).not.toBeNull();
    expect(group.nextUpdateAt!.getTime()).toBeLessThan(group.nextRepeatAt!.getTime());
    expect(group.nextUpdateAt!.getTime()).toBeLessThanOrEqual(Date.now() + 6 * 60_000);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("2 still failing");
    expect(sent.at(-1)!.text).toContain(second.incident.id);
  });

  it("never combines failures from different projects on a shared workspace channel", async () => {
    const { orgId, projectId: firstProject, channelIds: [firstChannel] } = await setup();
    const [secondProject] = await db.insert(schema.project).values({
      organizationId: orgId, name: "Other", alertingCustom: true,
      groupingMode: "project", groupingUpdateMin: 5, groupingRepeatMin: 60,
    }).returning();
    await db.insert(schema.alertChannel).values({
      organizationId: orgId, projectId: null, type: "slack", name: "Workspace chat",
      config: { url: "https://hooks.example.test/workspace" },
    });
    await db.update(schema.alertChannel).set({ enabled: false }).where(eq(schema.alertChannel.id, firstChannel));
    const shop = await Promise.all([openFailure(orgId, firstProject, "Shop API"), openFailure(orgId, firstProject, "Shop Web")]);
    const other = await Promise.all([openFailure(orgId, secondProject.id, "Other API"), openFailure(orgId, secondProject.id, "Other Web")]);
    for (const f of [...shop, ...other]) await dispatchAlert(repo, orgId, f.ev);
    expect(sent).toHaveLength(2);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    const groups = await groupsOf(orgId);
    expect(groups).toHaveLength(2);
    expect(new Set(groups.map((g) => g.projectId))).toEqual(new Set([firstProject, secondProject.id]));
    const updates = sent.filter((s) => s.text.includes("still failing"));
    expect(updates).toHaveLength(2);
    expect(updates.every((u) => u.text.includes("2 still failing"))).toBe(true);
    expect(updates.some((u) => shop.every((f) => u.text.includes(f.incident.id)) && other.every((f) => !u.text.includes(f.incident.id)))).toBe(true);
    expect(updates.some((u) => other.every((f) => u.text.includes(f.incident.id)) && shop.every((f) => !u.text.includes(f.incident.id)))).toBe(true);
  });

  it("groups only monitors carrying the selected tag", async () => {
    const { orgId, projectId } = await setup({ mode: "tag", tag: "api" });
    const one = await openFailure(orgId, projectId, "Tagged one", ["api"]);
    const two = await openFailure(orgId, projectId, "Tagged two", ["api", "prod"]);
    const loose = await openFailure(orgId, projectId, "Untagged", ["web"]);
    await dispatchAlert(repo, orgId, one.ev);
    await dispatchAlert(repo, orgId, two.ev);
    expect(sent).toHaveLength(1);
    await dispatchAlert(repo, orgId, loose.ev);
    expect(sent).toHaveLength(2);
    expect(sent.some((s) => s.text.includes(loose.incident.id))).toBe(true);
    const groups = await groupsOf(orgId);
    expect(groups).toHaveLength(1);
    expect(groups[0].groupKey).toBe("tag:api");
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    const summary = sent.at(-1)!.text;
    expect(summary).toContain("2 still failing");
    expect(summary).toContain(one.incident.id);
    expect(summary).toContain(two.incident.id);
    expect(summary).not.toContain(loose.incident.id);
  });

  it("computes groups per authorized destination and never reveals an incident to a destination routing denied", async () => {
    const { orgId, projectId, channelIds: [a, b] } = await setup({ channels: ["A", "B"] });
    const one = await openFailure(orgId, projectId, "One");
    const two = await openFailure(orgId, projectId, "Two");
    // channel B may only receive monitor Two; channel A receives both
    const entitlements: Entitlements = {
      ...unmetered,
      allowAlertChannel: async (_orgId, input) => input.channelId === a || (input.channelId === b && input.monitorId === two.monitor.id),
    };
    await dispatchAlert(repo, orgId, one.ev, [], entitlements);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain("/a");
    const skipped = (await deliveriesOf(orgId)).filter((d) => d.channelId === b);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ status: "skipped", error: "skipped: not selected by alert routing policy" });

    await dispatchAlert(repo, orgId, two.ev, [], entitlements);
    // A adds Two to its active group; B has no group yet so Two's alert is its immediate first failure
    expect(sent).toHaveLength(2);
    expect(sent[1].url).toContain("/b");
    expect(sent[1].text).toContain(two.incident.id);
    expect(sent[1].text).not.toContain(one.incident.id);
    const groups = await groupsOf(orgId);
    expect(groups.map((g) => g.channelId).sort()).toEqual([a, b].sort());
    const bMembers = await db.select().from(schema.alertGroupMember).where(eq(schema.alertGroupMember.groupId, groups.find((g) => g.channelId === b)!.id));
    expect(bMembers.map((m) => m.incidentId)).toEqual([two.incident.id]);

    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    const bMessages = sent.filter((s) => s.url.endsWith("/b"));
    expect(bMessages.every((s) => !s.text.includes(one.incident.id))).toBe(true);
    const aSummary = sent.filter((s) => s.url.endsWith("/a")).at(-1)!.text;
    expect(aSummary).toContain(one.incident.id);
    expect(aSummary).toContain(two.incident.id);
  });

  it("retires pending groups when a project or its workspace disables grouping", async () => {
    const { orgId, projectId } = await setup();
    const enabled = (await repo.getProjectAlerting(orgId, projectId))!;
    for (const name of ["First", "Second"]) await dispatchAlert(repo, orgId, (await openFailure(orgId, projectId, name)).ev);
    await repo.saveProjectAlerting(orgId, projectId, { ...enabled, groupingMode: "off", custom: true });
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent).toHaveLength(1);
    expect((await groupsOf(orgId))[0]).toMatchObject({ status: "resolved", nextUpdateAt: null, nextRepeatAt: null });

    await repo.saveDefaultAlerting(orgId, enabled);
    await repo.saveProjectAlerting(orgId, projectId, { ...enabled, custom: false });
    await dispatchAlert(repo, orgId, (await openFailure(orgId, projectId, "Third")).ev);
    expect(sent).toHaveLength(2);
    await repo.saveDefaultAlerting(orgId, { ...enabled, groupingMode: "off" });
    expect((await groupsOf(orgId))[0]).toMatchObject({ status: "resolved", nextUpdateAt: null, nextRepeatAt: null });
  });

  it("removes a destination or tag from pending summaries after a monitor edit", async () => {
    const { orgId, projectId, channelIds } = await setup({ mode: "tag", tag: "core", channels: ["A", "B"] });
    const kept = await openFailure(orgId, projectId, "Kept", ["core"]);
    const rerouted = await openFailure(orgId, projectId, "Rerouted", ["core"]);
    const removed = await openFailure(orgId, projectId, "Removed", ["core"]);
    for (const failure of [kept, rerouted, removed]) await dispatchAlert(repo, orgId, failure.ev);
    await db.update(schema.monitor).set({ channelIds: [channelIds[1]] }).where(eq(schema.monitor.id, rerouted.monitor.id));
    await db.update(schema.monitor).set({ tags: [] }).where(eq(schema.monitor.id, removed.monitor.id));
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.filter(s => s.url.endsWith("/a"))).toHaveLength(1);
    const summary = sent.filter(s => s.url.endsWith("/b")).at(-1)!.text;
    expect(summary).toContain("2 still failing");
    expect(summary).toContain(rerouted.incident.id);
    expect(summary).not.toContain(removed.monitor.name);
  });

  it("keeps an unavailable destination due without rolling back the other destination", async () => {
    const { orgId, projectId, channelIds } = await setup({ channels: ["A", "B"] });
    for (const name of ["API", "Site"]) await dispatchAlert(repo, orgId, (await openFailure(orgId, projectId, name)).ev);
    await makeDue(orgId);
    await flushAlertGroups(repo, { ...unmetered, allowAlertChannel: async (_org, input) => {
      if (input.channelId === channelIds[0]) throw new Error("routing down");
      return true;
    } }, 10);
    expect(sent.filter(s => s.url.endsWith("/a"))).toHaveLength(1);
    expect(sent.filter(s => s.url.endsWith("/b"))).toHaveLength(2);
    expect((await groupsOf(orgId)).find(g => g.channelId === channelIds[0])?.nextUpdateAt).not.toBeNull();
    await flushAlertGroups(repo, { ...unmetered, allowAlertChannel: async () => true }, 10);
    expect(sent.filter(s => s.url.endsWith("/a"))).toHaveLength(2);
    expect(sent.filter(s => s.url.endsWith("/b"))).toHaveLength(2);
  });

  it("rechecks routing before a summary, keeps unresolved policy outages due, and mutes revoked members", async () => {
    const { orgId, projectId } = await setup();
    const one = await openFailure(orgId, projectId, "One");
    const two = await openFailure(orgId, projectId, "Two");
    await dispatchAlert(repo, orgId, one.ev);
    await dispatchAlert(repo, orgId, two.ev);
    expect(sent).toHaveLength(1);
    await makeDue(orgId);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(flushAlertGroups(repo, { ...unmetered, allowAlertChannel: async () => { throw new Error("routing down"); } }, 10)).rejects.toThrow();
    } finally {
      error.mockRestore();
    }
    expect(sent).toHaveLength(1);
    expect((await groupsOf(orgId))[0]).toMatchObject({ status: "active" });
    expect((await groupsOf(orgId))[0].nextUpdateAt).not.toBeNull();

    // Once policy denies this destination, the summary is not sent and both members are muted from future messages.
    await flushAlertGroups(repo, { ...unmetered, allowAlertChannel: async () => false }, 10);
    expect(sent).toHaveLength(1);
    expect((await deliveriesOf(orgId)).filter((d) => d.kind === GROUP_UPDATE_KIND)).toHaveLength(0);
    const members = await db.select().from(schema.alertGroupMember).where(eq(schema.alertGroupMember.groupId, (await groupsOf(orgId))[0].id));
    expect(members.every((m) => !m.active && !m.notifiedActive)).toBe(true);
    expect((await groupsOf(orgId))[0].status).toBe("resolved");
  });

  it("does not lose a new failure that arrives while a recovery summary is being flushed", async () => {
    const { orgId, projectId } = await setup();
    const first = await openFailure(orgId, projectId, "First");
    await dispatchAlert(repo, orgId, first.ev);
    await resolve(orgId, first);
    await makeDue(orgId);
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    let entered!: () => void;
    const inside = new Promise<void>((done) => { entered = done; });
    const policy: Entitlements = {
      ...unmetered,
      allowAlertChannel: async () => { entered(); await gate; return true; },
    };
    // The recovery can still be in flight after the database releases the group lock.
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(init.body).includes("all incidents recovered")) await new Promise(resolve => setTimeout(resolve, 80));
      return send(url, init);
    });
    const flushing = flushAlertGroups(repo, policy, 10);
    await inside;
    const second = await openFailure(orgId, projectId, "Second");
    const dispatching = dispatchAlert(repo, orgId, second.ev);
    await new Promise((r) => setTimeout(r, 50));
    release();
    await Promise.all([flushing, dispatching]);
    expect(sent.some((s) => s.text.includes("all incidents recovered"))).toBe(true);
    expect(sent.at(-1)!.text).toContain(second.incident.id);
    const group = (await groupsOf(orgId))[0];
    expect(group).toMatchObject({ status: "active", cycle: 2 });
  });

  /** Queue a summary for A and B as a worker that died before sending it would, and make it due for a retry. */
  async function queuedSummary(orgId: string) {
    await makeDue(orgId);
    const queued = await repo.flushAlertGroups(10, planAlertGroupFlush);
    await db.update(schema.alertDelivery).set({ nextAttemptAt: new Date(Date.now() - 1000) })
      .where(inArray(schema.alertDelivery.id, queued.map((d) => d.id)));
    return queued;
  }

  it("leaves a rerouted monitor out of a queued summary when it is retried", async () => {
    const { orgId, projectId, channelIds } = await setup({ channels: ["A", "B"] });
    const first = await openFailure(orgId, projectId, "First");
    const second = await openFailure(orgId, projectId, "Second");
    for (const f of [first, second]) await dispatchAlert(repo, orgId, f.ev);
    expect(await queuedSummary(orgId)).toHaveLength(2);
    await db.update(schema.monitor).set({ channelIds: [channelIds[1]] }).where(eq(schema.monitor.id, second.monitor.id));
    await retryDeliveries(repo, 10);
    const toA = sent.filter((s) => s.url.endsWith("/a")).at(-1)!.text;
    expect(toA).toContain("1 still failing");
    expect(toA).toContain(first.incident.id);
    expect(toA).not.toContain("Second");
    expect(sent.filter((s) => s.url.endsWith("/b")).at(-1)!.text).toContain("2 still failing");
    const row = (await deliveriesOf(orgId)).find((d) => d.channelId === channelIds[0] && d.kind === GROUP_UPDATE_KIND)!;
    expect(row).toMatchObject({ status: "sent", groupMessage: toA });
    expect(row.groupedIncidents?.map((i) => i.id)).toEqual([first.incident.id]);
  });

  it("does not report an incident as failing in a retry after it recovered", async () => {
    const { orgId, projectId } = await setup();
    const first = await openFailure(orgId, projectId, "First");
    const second = await openFailure(orgId, projectId, "Second");
    for (const f of [first, second]) await dispatchAlert(repo, orgId, f.ev);
    await queuedSummary(orgId);
    await resolve(orgId, second);
    await retryDeliveries(repo, 10);
    expect(sent.at(-1)!.text).toContain("1 still failing");
    expect(sent.at(-1)!.text).not.toContain("Second");
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("Recovered: Second");
  });

  it("drops a queued full recovery when an incident is failing again", async () => {
    const { orgId, projectId } = await setup();
    const first = await openFailure(orgId, projectId, "First");
    await dispatchAlert(repo, orgId, first.ev);
    await resolve(orgId, first);
    const [queued] = await queuedSummary(orgId);
    expect(queued.kind).toBe(GROUP_RECOVERY_KIND);
    await db.update(schema.incident).set({ resolvedAt: null, status: "investigating" }).where(eq(schema.incident.id, first.incident.id));
    await retryDeliveries(repo, 10);
    expect(sent).toHaveLength(1);
    expect((await deliveriesOf(orgId)).find((d) => d.id === queued.id)?.status).toBe("skipped");
  });

  const settle = (id: string) => db.update(schema.incident).set({ resolvedAt: new Date(), status: "resolved" }).where(eq(schema.incident.id, id));
  const membersOf = async (orgId: string) => db.select().from(schema.alertGroupMember).where(eq(schema.alertGroupMember.groupId, (await groupsOf(orgId))[0].id));

  it("summarizes a recovery that sent no alert event, even with no clock running", async () => {
    const { orgId, projectId } = await setup({ repeat: null });
    const one = await openFailure(orgId, projectId, "One");
    await dispatchAlert(repo, orgId, one.ev);
    await flushAlertGroups(repo, unmetered, 10);
    expect(await groupsOf(orgId)).toMatchObject([{ status: "active", nextUpdateAt: null, nextRepeatAt: null }]);
    // resolved by hand, superseded, or recovered while muted: nothing is dispatched
    await settle(one.incident.id);
    expect((await repo.pendingHousekeeping!()).alertGroups).toBe(true);
    await flushAlertGroups(repo, unmetered, 10);
    // the update interval still applies
    expect(sent).toHaveLength(1);
    expect((await groupsOf(orgId))[0].nextUpdateAt!.getTime()).toBeGreaterThan(Date.now());
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("all incidents recovered");
    expect((await groupsOf(orgId))[0].status).toBe("resolved");
  });

  it("does not send a waiting recovery early when another member drops out of step", async () => {
    const { orgId, projectId } = await setup();
    const one = await openFailure(orgId, projectId, "One");
    const two = await openFailure(orgId, projectId, "Two");
    for (const f of [one, two]) await dispatchAlert(repo, orgId, f.ev);
    await resolve(orgId, one);
    await settle(two.incident.id); // never reported failing
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent).toHaveLength(1);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("all incidents recovered");
  });

  it("stops repeating an incident that was deleted, without calling it recovered", async () => {
    const { orgId, projectId } = await setup();
    const one = await openFailure(orgId, projectId, "One");
    await dispatchAlert(repo, orgId, one.ev);
    await db.delete(schema.incident).where(eq(schema.incident.id, one.incident.id));
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent).toHaveLength(1);
    expect((await groupsOf(orgId))[0].status).toBe("resolved");
  });

  it("keeps reporting an incident that reopened before its recovery was summarized", async () => {
    const { orgId, projectId } = await setup();
    const one = await openFailure(orgId, projectId, "One");
    await dispatchAlert(repo, orgId, one.ev);
    await resolve(orgId, one);
    // the scheduler holds the "again" alert back as flapping, so no event arrives
    await db.update(schema.incident).set({ resolvedAt: null, status: "investigating" }).where(eq(schema.incident.id, one.incident.id));
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent).toHaveLength(1);
    expect(await membersOf(orgId)).toMatchObject([{ active: true, notifiedActive: true }]);
    expect((await groupsOf(orgId))[0].status).toBe("active");
  });

  it("alerts again when an incident reopens after a summary said it recovered, and once per reopening", async () => {
    const { orgId, projectId } = await setup();
    const one = await openFailure(orgId, projectId, "One");
    await dispatchAlert(repo, orgId, one.ev);
    await resolveIncident(repo, one.monitor);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("all incidents recovered");
    expect((await repo.incidentDeliveries(orgId, one.incident.id, null)).map((d) => d.kind)).toEqual(["incident.opened", GROUP_RECOVERY_KIND]);

    // a heartbeat that is due without a ping is a failed check that needs no network
    const fail = async () => {
      const [m] = await db.update(schema.monitor).set({ type: "heartbeat", status: "up", failureThreshold: 1, consecutiveFailures: 0 })
        .where(eq(schema.monitor.id, one.monitor.id)).returning();
      await checkOne(repo, m);
      expect(await repo.openIncidentIds(orgId, [one.incident.id])).toEqual([one.incident.id]);
    };
    await fail();
    expect(sent).toHaveLength(3);
    expect(sent.at(-1)!.text).toContain(one.incident.id);
    // it flips again before the next summary: the channel still believes it is down, so nothing is sent
    await resolveIncident(repo, one.monitor);
    await fail();
    expect(sent).toHaveLength(3);
    expect(await membersOf(orgId)).toHaveLength(1);
  });

  it("sends the recovery on its own when grouping was switched off and on again meanwhile", async () => {
    const { orgId, projectId } = await setup();
    const rules = (await repo.getProjectAlerting(orgId, projectId))!;
    const one = await openFailure(orgId, projectId, "One");
    const two = await openFailure(orgId, projectId, "Two");
    const three = await openFailure(orgId, projectId, "Three");
    await dispatchAlert(repo, orgId, one.ev);
    await repo.saveProjectAlerting(orgId, projectId, { ...rules, groupingMode: "off", custom: true });
    await dispatchAlert(repo, orgId, two.ev);
    await repo.saveProjectAlerting(orgId, projectId, { ...rules, custom: true });
    await resolve(orgId, two);
    expect(sent.at(-1)!.text).toContain(two.incident.id);
    // a new cycle has started by the time the first one recovers
    await dispatchAlert(repo, orgId, three.ev);
    const before = sent.length;
    await resolve(orgId, one);
    expect(sent).toHaveLength(before + 1);
    expect(sent.at(-1)!.text).toContain(one.incident.id);
    await dispatchAlert(repo, orgId, resolvedEvent(one));
    expect(sent).toHaveLength(before + 1);
  });

  it("uses a custom chat template for the first alert and never for a summary", async () => {
    const { orgId, projectId, channelIds } = await setup();
    await db.update(schema.alertChannel).set({ config: { url: "https://hooks.example.test/a", templates: { opened: "custom {{monitor}}", resolved: "custom back {{monitor}}" } } })
      .where(eq(schema.alertChannel.id, channelIds[0]));
    const one = await openFailure(orgId, projectId, "One");
    const two = await openFailure(orgId, projectId, "Two");
    for (const f of [one, two]) await dispatchAlert(repo, orgId, f.ev);
    expect(sent[0].text).toContain("custom One");
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("2 still failing");
    expect(sent.at(-1)!.text).not.toContain("custom");
    for (const f of [one, two]) await resolve(orgId, f);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("all incidents recovered");
    expect(sent.at(-1)!.text).not.toContain("custom");
  });

  it("survives concurrent workers, redelivery and a restart before a summary is sent", async () => {
    const { orgId, projectId } = await setup();
    const one = await openFailure(orgId, projectId, "One");
    const two = await openFailure(orgId, projectId, "Two");
    await dispatchAlert(repo, orgId, one.ev);
    await dispatchAlert(repo, orgId, one.ev); // redelivery
    await dispatchAlert(repo, orgId, two.ev);
    expect(sent).toHaveLength(1);
    expect((await deliveriesOf(orgId)).filter((d) => d.kind === "incident.opened")).toHaveLength(1);
    await makeDue(orgId);

    // A worker commits the summary row and disappears before sending it; another process picks it up after a restart.
    const queued = await repo.flushAlertGroups(10, planAlertGroupFlush);
    expect(queued).toHaveLength(1);
    expect(sent).toHaveLength(1);
    await db.update(schema.alertDelivery).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.alertDelivery.id, queued[0].id));

    const db2 = createDb(url!, { max: 2 });
    const repo2 = createRepo(db2);
    try {
      await retryDeliveries(repo2, 100);
      expect(sent).toHaveLength(2);
      expect(sent[1].text).toContain("2 still failing");
      expect((await deliveriesOf(orgId)).filter((d) => d.kind === GROUP_UPDATE_KIND)).toHaveLength(1);

      // Concurrent flush workers on the next update send one summary, not two.
      const three = await openFailure(orgId, projectId, "Three");
      await dispatchAlert(repo2, orgId, three.ev);
      await makeDue(orgId);
      await Promise.all([flushAlertGroups(repo, unmetered, 10), flushAlertGroups(repo2, unmetered, 10)]);
      expect(sent.filter((s) => s.text.includes("3 still failing"))).toHaveLength(1);
      expect((await deliveriesOf(orgId)).filter((d) => d.kind === GROUP_UPDATE_KIND)).toHaveLength(2);
    } finally {
      await db2.$client.end();
    }
  });

  /** An external alert that has been sent through its source's channels. */
  async function inboundFailure(orgId: string, projectId: string, channelIds: string[], identity: string) {
    const integration = await repo.createInboundIntegration(orgId, projectId, {
      source: "generic", name: `${identity} source`, channelIds, tokenHash: crypto.randomUUID(), tokenHint: "oui_test",
    });
    const at = (state: "firing" | "resolved") => ({
      identity, state, startsAt: new Date("2026-12-01T10:00:00Z"), endsAt: state === "resolved" ? new Date() : null,
      eventAt: new Date(), summary: `${identity} is failing`, labels: {},
    });
    const post = async (state: "firing" | "resolved") => {
      const alert = at(state);
      const t = (await repo.recordInboundAlert(integration, alert, { suppressed: false }))!;
      if (t.notify && t.incident) await dispatchAlert(repo, orgId, inboundAlertEvent(integration, alert, t.incident, t.notify), channelIds);
      return t;
    };
    return { integration, post, incidentId: (await post("firing")).incident!.id };
  }
  const maintenance = (orgId: string, projectId: string) => db.insert(schema.maintenanceWindow).values({
    organizationId: orgId, projectId, name: "Deploy", startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 3600_000),
  });

  it.each([
    ["revoked", (orgId: string, id: string) => repo.revokeInboundIntegration(orgId, id, null)],
    ["deleted", (orgId: string, id: string) => repo.deleteInboundIntegration(orgId, id, null)],
    ["paused", (orgId: string, id: string) => repo.updateInboundIntegration(orgId, id, null, { enabled: false })],
    ["moved to another channel", (orgId: string, id: string) => repo.updateInboundIntegration(orgId, id, null, { channelIds: [crypto.randomUUID()] })],
  ])("leaves out an inbound alert whose source was %s, in a new summary and in a retry", async (_, change) => {
    for (const queuedBefore of [false, true]) {
      const { orgId, projectId, channelIds } = await setup();
      const site = await openFailure(orgId, projectId, "Site");
      await dispatchAlert(repo, orgId, site.ev);
      const external = await inboundFailure(orgId, projectId, channelIds, "Queue");
      if (queuedBefore) expect((await queuedSummary(orgId))[0].groupMessage).toContain("2 still failing");
      await change(orgId, external.integration.id);
      const before = sent.length;
      if (queuedBefore) await retryDeliveries(repo, 10);
      else {
        // something new to say, so a summary is due without the external alert
        await dispatchAlert(repo, orgId, (await openFailure(orgId, projectId, "Shop")).ev);
        await makeDue(orgId);
        await flushAlertGroups(repo, unmetered, 10);
      }
      expect(sent).toHaveLength(before + 1);
      expect(sent.at(-1)!.text).toContain(`${queuedBefore ? 1 : 2} still failing`);
      expect(sent.at(-1)!.text).not.toContain("Queue");
      expect(sent.at(-1)!.text).not.toContain(external.incidentId);
    }
  });

  it("ends a group quietly when its only alert came from a source that was revoked", async () => {
    const { orgId, projectId, channelIds } = await setup({ repeat: null });
    const external = await inboundFailure(orgId, projectId, channelIds, "Queue");
    expect(sent).toHaveLength(1);
    await repo.revokeInboundIntegration(orgId, external.integration.id, null);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent).toHaveLength(1);
    expect((await groupsOf(orgId))[0].status).toBe("resolved");
  });

  it("still reports the recovery of an inbound alert in the summary", async () => {
    const { orgId, projectId, channelIds } = await setup();
    const external = await inboundFailure(orgId, projectId, channelIds, "Queue");
    await dispatchAlert(repo, orgId, (await openFailure(orgId, projectId, "Site")).ev);
    await external.post("resolved");
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent.at(-1)!.text).toContain("1 still failing");
    expect(sent.at(-1)!.text).toContain("Recovered: ");
    // the source's own delivery history lists the summary, once
    const rows = await repo.inboundIntegrationDeliveries(orgId, external.integration.id, [projectId], 20);
    expect(rows.map((r) => r.kind).sort()).toEqual([GROUP_UPDATE_KIND, "incident.opened"].sort());
    expect(await repo.inboundIntegrationDeliveries(orgId, external.integration.id, [crypto.randomUUID()], 20)).toEqual([]);
  });

  it("holds a summary with an inbound alert until project-wide maintenance ends, without staying busy", async () => {
    const { orgId, projectId, channelIds } = await setup();
    await dispatchAlert(repo, orgId, (await openFailure(orgId, projectId, "Site")).ev);
    await inboundFailure(orgId, projectId, channelIds, "Queue");
    await maintenance(orgId, projectId);
    await makeDue(orgId);
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent).toHaveLength(1);
    expect((await groupsOf(orgId))[0].status).toBe("active");
    await db.update(schema.maintenanceWindow).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(schema.maintenanceWindow.organizationId, orgId));
    await flushAlertGroups(repo, unmetered, 10);
    expect(sent).toHaveLength(2);
    expect(sent.at(-1)!.text).toContain("2 still failing");
  });

  it("leaves an inbound alert out of a summary retried during project-wide maintenance", async () => {
    const { orgId, projectId, channelIds } = await setup();
    await dispatchAlert(repo, orgId, (await openFailure(orgId, projectId, "Site")).ev);
    const external = await inboundFailure(orgId, projectId, channelIds, "Queue");
    await queuedSummary(orgId);
    await maintenance(orgId, projectId);
    await retryDeliveries(repo, 10);
    expect(sent).toHaveLength(2);
    expect(sent.at(-1)!.text).toContain("1 still failing");
    expect(sent.at(-1)!.text).not.toContain(external.incidentId);
  });
});
