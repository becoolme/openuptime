import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NewMonitor } from "@openuptime/repo";
import { and, createDb, createRepo, eq, schema, sql } from "./index";
import { purgeCheckResults } from "./repo";

const url = process.env.DATABASE_URL;
const db = url ? createDb(url, { max: 4 }) : (undefined as never);
const repo = url ? createRepo(db) : (undefined as never);

// one shared client for the whole file: closed once, after every suite has cleaned up
afterAll(async () => {
  if (url) await db.$client.end();
});

describe("stuck session check on a database that refuses it", () => {
  const failed = (cause: Error) => Object.assign(new Error("Failed query"), { cause });
  const pgError = (code: string) => Object.assign(new Error("refused"), { name: "PostgresError", code });
  const dropped = new Error("Network connection lost.");
  /** A repo whose first query fails with `cause` and whose second one, if any, does what `next` says. */
  const sweep = (cause: Error, next?: () => Promise<unknown>) => {
    let calls = 0;
    const execute = async () => { if (calls++ === 0) throw failed(cause); return next!(); };
    return createRepo({ execute } as never).endStuckSessions!(300);
  };

  it("skips it when the database denies access, or a pooler drops only that query", async () => {
    expect(await sweep(pgError("42501"))).toBeNull();
    expect(await sweep(dropped, async () => [{}])).toBeNull();
  });

  it("still fails on any other error and when the database is unreachable", async () => {
    await expect(sweep(pgError("57014"))).rejects.toThrow("Failed query");
    await expect(sweep(dropped, async () => { throw new Error("still down"); })).rejects.toMatchObject({ cause: dropped });
  });
});

describe.skipIf(!url)("withinLimit", () => {
  it("allows up to the limit then blocks, per key", async () => {
    const k = `test:${crypto.randomUUID()}`;
    const r = [];
    for (let i = 0; i < 4; i++) r.push(await repo.withinLimit(k, 3, 60));
    expect(r).toEqual([true, true, true, false]);
    expect(await repo.withinLimit(`${k}:other`, 3, 60)).toBe(true);
  });

  it("starts a fresh window once the old one expires", async () => {
    const k = `test:${crypto.randomUUID()}`;
    expect(await repo.withinLimit(k, 1, 1)).toBe(true);
    expect(await repo.withinLimit(k, 1, 1)).toBe(false);
    await new Promise((r) => setTimeout(r, 1200));
    expect(await repo.withinLimit(k, 1, 1)).toBe(true);
  });

  it("leases periodic work once, retries failures immediately and spaces successes", async () => {
    const k = `periodic:${crypto.randomUUID()}`;
    const lease = { windowSec: 3600, leaseSec: 60 };
    const first = await Promise.all(Array.from({ length: 4 }, () => repo.claimPeriodicWork(k, lease)));
    expect(first.filter(Boolean)).toHaveLength(1);
    expect(await repo.claimPeriodicWork(k, lease)).toBe(false);
    await repo.finishPeriodicWork(k, false);
    expect(await repo.claimPeriodicWork(k, lease)).toBe(true);
    await repo.finishPeriodicWork(k, true);
    expect(await repo.claimPeriodicWork(k, lease)).toBe(false);
  });
});

describe.skipIf(!url)("oauth resources", () => {
  it("binds scope arrays and only rewrites them when they change", async () => {
    const identifier = `test-resource-${crypto.randomUUID()}`;
    try {
      await repo.ensureOAuthResource(identifier, "Resource", ["alpha", "beta"]);
      const first = (await db.select().from(schema.oauthResource).where(eq(schema.oauthResource.identifier, identifier)))[0];
      expect(first.allowedScopes).toEqual(["alpha", "beta"]);
      await new Promise((r) => setTimeout(r, 5));
      await repo.ensureOAuthResource(identifier, "Resource", ["alpha", "beta"]);
      const unchanged = (await db.select().from(schema.oauthResource).where(eq(schema.oauthResource.identifier, identifier)))[0];
      expect(unchanged.updatedAt?.getTime()).toBe(first.updatedAt?.getTime());
      await repo.ensureOAuthResource(identifier, "Resource", ["alpha", "gamma"]);
      const changed = (await db.select().from(schema.oauthResource).where(eq(schema.oauthResource.identifier, identifier)))[0];
      expect(changed.allowedScopes).toEqual(["alpha", "gamma"]);
      expect(changed.updatedAt?.getTime()).not.toBe(first.updatedAt?.getTime());
    } finally {
      await db.delete(schema.oauthResource).where(eq(schema.oauthResource.identifier, identifier));
    }
  });
});

// Needs a migrated Postgres; skipped when DATABASE_URL is not set.
describe.skipIf(!url)("monitors and maintenance", () => {
  const orgId = `test-org-${crypto.randomUUID()}`;
  let projectId: string;

  beforeAll(async () => {
    await db.insert(schema.organization).values({ id: orgId, name: "Test", slug: orgId, createdAt: new Date() });
    projectId = (await db.insert(schema.project).values({ organizationId: orgId, name: "Default" }).returning({ id: schema.project.id }))[0].id;
  });
  afterAll(async () => {
    await db.delete(schema.organization).where(eq(schema.organization.id, orgId));
  });

  const seed = (n: number) =>
    db
      .insert(schema.monitor)
      .values(Array.from({ length: n }, (_, i) => ({ organizationId: orgId, projectId, name: `m${i}`, type: "tcp" as const, target: "127.0.0.1:1", intervalSec: 60 })))
      .returning({ id: schema.monitor.id });

  it("leases each due monitor exactly once under concurrent claims", async () => {
    await seed(40);
    const claims = await Promise.all([repo.claimDue(1000), repo.claimDue(1000), repo.claimDue(1000)]);
    const mine = claims.flat().filter((m) => m.organizationId === orgId);
    expect(mine).toHaveLength(40);
    expect(new Set(mine.map((m) => m.id)).size).toBe(40);
    // leased monitors are no longer due
    expect((await repo.claimDue(1000)).filter((m) => m.organizationId === orgId)).toHaveLength(0);
  });

  it("honours maintenance windows scoped to a monitor or to the whole project", async () => {
    const [a, b] = await seed(2);
    const hour = 3600_000;
    await db.insert(schema.maintenanceWindow).values({
      organizationId: orgId, projectId, name: "scoped", startsAt: new Date(Date.now() - hour), endsAt: new Date(Date.now() + hour), monitorIds: [a.id],
    });
    const org = { organizationId: orgId, projectId };
    expect(await repo.underMaintenance({ id: a.id, ...org })).toBe(true);
    expect(await repo.underMaintenance({ id: b.id, ...org })).toBe(false);
    await db.insert(schema.maintenanceWindow).values({
      organizationId: orgId, projectId, name: "all", startsAt: new Date(Date.now() - hour), endsAt: new Date(Date.now() + hour), monitorIds: [],
    });
    expect(await repo.underMaintenance({ id: b.id, ...org })).toBe(true);
    // a window in the past does not count
    await db.delete(schema.maintenanceWindow).where(eq(schema.maintenanceWindow.organizationId, orgId));
    await db.insert(schema.maintenanceWindow).values({
      organizationId: orgId, projectId, name: "past", startsAt: new Date(Date.now() - 3 * hour), endsAt: new Date(Date.now() - 2 * hour), monitorIds: [],
    });
    expect(await repo.underMaintenance({ id: a.id, ...org })).toBe(false);
  });

  it("keeps a maintenance window inside its own project", async () => {
    const [pa] = await db.insert(schema.project).values({ organizationId: orgId, name: "A" }).returning();
    const [pb] = await db.insert(schema.project).values({ organizationId: orgId, name: "B" }).returning();
    const hour = 3600_000;
    await db.delete(schema.maintenanceWindow).where(eq(schema.maintenanceWindow.organizationId, orgId));
    await db.insert(schema.maintenanceWindow).values({
      organizationId: orgId, projectId: pa.id, name: "A only", startsAt: new Date(Date.now() - hour), endsAt: new Date(Date.now() + hour), monitorIds: [],
    });
    const m = { id: crypto.randomUUID(), organizationId: orgId };
    expect(await repo.underMaintenance({ ...m, projectId: pa.id })).toBe(true);
    expect(await repo.underMaintenance({ ...m, projectId: pb.id })).toBe(false);
  });

  it("anchors the next due time to the schedule, not to when the check finished", async () => {
    const [m] = await seed(1);
    const due = new Date(Date.now() - 5_000);
    await db.update(schema.monitor).set({ nextCheckAt: due }).where(eq(schema.monitor.id, m.id));
    const [leased] = (await repo.claimDue(1000)).filter((x) => x.id === m.id);
    expect(leased.nextCheckAt.getTime()).toBe(due.getTime() + 60_000);
    // a monitor that fell far behind restarts from now instead of catching up
    await db.update(schema.monitor).set({ nextCheckAt: new Date(Date.now() - 3600_000) }).where(eq(schema.monitor.id, m.id));
    const [late] = (await repo.claimDue(1000)).filter((x) => x.id === m.id);
    expect(late.nextCheckAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
  });

  it("spreads monitors that come due together across their interval, and keeps each on its own offset", async () => {
    const ids = (await seed(40)).map((m) => m.id);
    const due = new Date(Date.now() - 5_000);
    await db.update(schema.monitor).set({ intervalSec: 300, nextCheckAt: due }).where(sql`${schema.monitor.id} in ${ids}`);
    const before = Date.now();
    const leased = (await repo.claimDue(1000)).filter((x) => ids.includes(x.id));
    expect(leased).toHaveLength(40);
    for (const m of leased) {
      // never later than one interval from now, never in the past
      expect(m.nextCheckAt.getTime()).toBeGreaterThan(before - 1_000);
      expect(m.nextCheckAt.getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
    }
    // all 40 were due in the same tick; afterwards they are spread over the five minutes of the interval
    expect(new Set(leased.map((m) => Math.floor(m.nextCheckAt.getTime() / 60_000))).size).toBeGreaterThanOrEqual(4);
    // one interval later each monitor comes due at the same offset again
    const [first] = leased;
    await db.update(schema.monitor).set({ nextCheckAt: new Date(first.nextCheckAt.getTime() - 300_000) }).where(eq(schema.monitor.id, first.id));
    const [again] = (await repo.claimDue(1000)).filter((x) => x.id === first.id);
    expect(again.nextCheckAt.getTime()).toBe(first.nextCheckAt.getTime());
  });

  it("keeps heartbeat deadlines and one-minute intervals anchored to the previous due time", async () => {
    const [m] = await seed(1);
    const due = new Date(Date.now() - 5_000);
    await db.update(schema.monitor).set({ type: "heartbeat", target: "", intervalSec: 300, nextCheckAt: due }).where(eq(schema.monitor.id, m.id));
    const [leased] = (await repo.claimDue(1000)).filter((x) => x.id === m.id);
    expect(leased.nextCheckAt.getTime()).toBe(due.getTime() + 300_000);
  });

  it("starts a claimed run once, and hands unqueued claims back", async () => {
    const [m] = await seed(1);
    await db.update(schema.monitor).set({ nextCheckAt: new Date(Date.now() - 5_000) }).where(eq(schema.monitor.id, m.id));
    const [claim] = (await repo.claimDue(1000)).filter((x) => x.id === m.id);
    const run = { id: m.id, token: claim.nextCheckAt };
    // duplicates racing for the same run: exactly one wins
    const results = await Promise.all([repo.beginRuns([run]), repo.beginRuns([run]), repo.beginRuns([run])]);
    expect(results.flat()).toEqual([m.id]);
    // the next claim is a different run
    expect(await repo.beginRuns([{ id: m.id, token: new Date(run.token.getTime() + 60_000) }])).toEqual([m.id]);
    expect(await repo.beginRuns([run])).toEqual([]); // A, B, A must not repeat A.
    // an unqueued claim comes due again immediately
    await repo.releaseClaims([run]);
    const [again] = (await repo.claimDue(1000)).filter((x) => x.id === m.id);
    expect(again).toBeDefined();
    // a claim that has moved on since is left alone
    await repo.releaseClaims([run]);
    expect((await repo.claimDue(1000)).filter((x) => x.id === m.id)).toHaveLength(0);
  });

  it("dedupes interleaved claims without losing checks after an interval is shortened", async () => {
    const [m] = await seed(1);
    const claim = async (intervalSec: number) => {
      await db.update(schema.monitor).set({ intervalSec, nextCheckAt: new Date(Date.now() - 1000) }).where(eq(schema.monitor.id, m.id));
      const row = (await repo.claimDue(1000)).find((x) => x.id === m.id)!;
      return { id: m.id, token: row.nextCheckAt, generation: row.runGeneration! };
    };
    // Long intervals come due at an offset derived from the monitor id, so the first slot can fall anywhere in the next
    // interval. Pick a long interval whose slot is well past the short one, so the shortened claim really comes first.
    const phase = (interval: number) => Number.parseInt(createHash("md5").update(m.id).digest("hex").slice(0, 8), 16) % interval;
    const untilSlot = (interval: number) => interval - ((Math.floor(Date.now() / 1000) - phase(interval)) % interval + interval) % interval;
    let long = 3600;
    while (untilSlot(long) < 600) long += 60;
    const a = await claim(long);
    expect(a.generation).toBeGreaterThan(0);
    expect((await Promise.all([repo.beginRuns([a]), repo.beginRuns([a])])).flat()).toEqual([m.id]);
    const b = await claim(60);
    expect(b.token.getTime()).toBeLessThan(a.token.getTime());
    expect(b.generation).toBeGreaterThan(a.generation);
    expect(await repo.beginRuns([b])).toEqual([m.id]);
    expect(await repo.beginRuns([a])).toEqual([]);
    expect(await repo.beginRuns([b])).toEqual([]);
    expect(await repo.beginRuns([{ id: m.id, token: a.token }])).toEqual([]); // Legacy replay after migration.
  });

  async function failIncidentUpdates() {
    // A narrow test hook: only rows with this test's sentinel fail, so parallel fixtures are unaffected.
    await db.execute(sql.raw(`create or replace function test_fail_incident_update() returns trigger language plpgsql as $$
      begin
        if new.body like 'forced-crash-%' then raise exception 'forced incident update failure'; end if;
        return new;
      end
    $$`));
    await db.execute(sql.raw(`drop trigger if exists test_fail_incident_update_trigger on incident_update`));
    await db.execute(sql.raw(`create trigger test_fail_incident_update_trigger before insert on incident_update for each row execute function test_fail_incident_update()`));
    return async () => {
      await db.execute(sql.raw(`drop trigger if exists test_fail_incident_update_trigger on incident_update`));
      await db.execute(sql.raw(`drop function if exists test_fail_incident_update()`));
    };
  }

  it("rolls back the incident status when posting its update row fails", async () => {
    const [m] = await seed(1);
    const inc = await repo.createIncident({ organizationId: orgId, monitorId: m.id, title: "atomic update", auto: true });
    const cleanup = await failIncidentUpdates();
    try {
      await expect(repo.postIncidentUpdate(orgId, inc.id, { status: "identified", body: `forced-crash-${crypto.randomUUID()}` })).rejects.toThrow();
      const [row] = await db.select().from(schema.incident).where(eq(schema.incident.id, inc.id));
      expect(row).toMatchObject({ status: "investigating", resolvedAt: null });
      expect(await db.select().from(schema.incidentUpdate).where(eq(schema.incidentUpdate.incidentId, inc.id))).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  it("rolls back an incident resolution when its audit row fails", async () => {
    const [m] = await seed(1);
    const inc = await repo.createIncident({ organizationId: orgId, monitorId: m.id, title: "atomic resolve", auto: true });
    const cleanup = await failIncidentUpdates();
    try {
      await expect(repo.resolveIncident(inc.id, `forced-crash-${crypto.randomUUID()}`)).rejects.toThrow();
      const [row] = await db.select().from(schema.incident).where(eq(schema.incident.id, inc.id));
      expect(row).toMatchObject({ status: "investigating", resolvedAt: null });
      expect(await db.select().from(schema.incidentUpdate).where(eq(schema.incidentUpdate.incidentId, inc.id))).toHaveLength(0);
    } finally {
      await cleanup();
    }
    expect(await repo.resolveIncident(inc.id, "ok")).toBe(true);
  });

  it("skips an automatic incident when its monitor is already gone", async () => {
    const missing = crypto.randomUUID();
    expect(await repo.openAutoIncident({ organizationId: orgId, monitorId: missing, title: "deleted monitor", auto: true }, { status: "investigating", body: "x" })).toBeNull();
    expect(await db.select().from(schema.incident).where(and(eq(schema.incident.organizationId, orgId), eq(schema.incident.title, "deleted monitor")))).toHaveLength(0);
  });

  it("dedupes outages separately from latency incidents", async () => {
    const [m] = await seed(1);
    await repo.createIncident({ organizationId: orgId, monitorId: m.id, title: "slow", auto: true, severity: "minor" });
    expect(await repo.hasOpenIncident(m.id, true)).toBe(true);
    expect(await repo.hasOpenIncident(m.id, false)).toBe(false);
    expect(await repo.hadIncidentSince(m.id, new Date(Date.now() - 60_000))).toBe(false);
    await repo.createIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true });
    expect(await repo.hasOpenIncident(m.id, false)).toBe(true);
  });

  it("opens one automatic incident of a kind at a time and resolves each only once", async () => {
    const [m] = await seed(1);
    const open = (title: string, severity?: "minor") => repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title, auto: true, severity }, { status: "investigating", body: "x" });
    const racing = await Promise.all([open("down"), open("down"), open("down")]);
    expect(racing.filter(Boolean)).toHaveLength(1);
    // a latency incident is a different kind
    const slow = await open("slow", "minor");
    expect(slow).not.toBeNull();
    expect(await open("slow", "minor")).toBeNull();
    const down = racing.find(Boolean)!;
    const resolved = await Promise.all([repo.resolveIncident(down.id, "ok"), repo.resolveIncident(down.id, "ok")]);
    expect(resolved.filter(Boolean)).toHaveLength(1);
    // once resolved, a new outage may open
    expect(await open("down again")).not.toBeNull();
  });

  it("reopens an outage resolved a moment ago, once, and leaves older and latency incidents alone", async () => {
    const [m] = await seed(1);
    const open = (title: string, severity?: "minor") => repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title, auto: true, severity, evaluationNote: "first" }, { status: "investigating", body: "x" });
    const since = new Date(Date.now() - 600_000);
    // nothing resolved yet
    expect(await repo.reopenIncident(m.id, since, "again", "n")).toBeNull();
    const down = (await open("down"))!;
    expect(down.evaluationNote).toBe("first");
    await repo.resolveIncident(down.id, "ok");
    const again = await Promise.all([repo.reopenIncident(m.id, since, "Failing again", "reopened"), repo.reopenIncident(m.id, since, "Failing again", "reopened")]);
    expect(again.filter(Boolean)).toHaveLength(1);
    const row = again.find(Boolean)!;
    expect(row).toMatchObject({ id: down.id, status: "investigating", resolvedAt: null, evaluationNote: "reopened" });
    const detail = await repo.incidentDetail(orgId, down.id, null);
    expect(detail!.updates.map((u) => u.body)).toEqual(["x", "ok", "Failing again"]);
    // resolved before the window: not reopened
    await repo.resolveIncident(down.id, "ok");
    expect(await repo.reopenIncident(m.id, new Date(Date.now() + 1000), "late", "n")).toBeNull();
    // a latency incident is never reopened
    const slow = (await open("slow", "minor"))!;
    await repo.resolveIncident(slow.id, "ok");
    await db.update(schema.incident).set({ resolvedAt: new Date(Date.now() - 800_000) }).where(eq(schema.incident.id, down.id));
    expect(await repo.reopenIncident(m.id, since, "x", "n")).toBeNull();
  });

  it("starts a reopened incident over: unacknowledged, with fresh reminder and escalation clocks", async () => {
    const [m] = await seed(1);
    const down = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
    await db.update(schema.incident).set({ acknowledgedAt: new Date(), reminderCount: 3, escalationLevel: 2, nextReminderAt: new Date(), nextEscalationAt: new Date() }).where(eq(schema.incident.id, down.id));
    await repo.resolveIncident(down.id, "ok");
    const row = (await repo.reopenIncident(m.id, new Date(Date.now() - 600_000), "again", "n"))!;
    expect(row).toMatchObject({ id: down.id, acknowledgedAt: null, reminderCount: 0, escalationLevel: 0, nextReminderAt: null, nextEscalationAt: null });
  });

  it("leaves an incident a person resolved alone, and says when a person handled the current outage", async () => {
    const [m] = await seed(1);
    const userId = `u-${crypto.randomUUID()}`;
    await db.insert(schema.user).values({ id: userId, name: "T", email: `${userId}@example.test` });
    try {
      const since = new Date(Date.now() - 600_000);
      const down = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
      expect(await repo.outageHandledByPerson(m.id)).toBe(false);
      await repo.postIncidentUpdate(orgId, down.id, { status: "resolved", body: "fixed by hand", authorId: userId });
      expect(await repo.reopenIncident(m.id, since, "again", "n")).toBeNull();
      expect(await repo.outageHandledByPerson(m.id)).toBe(true);
      // a passing check afterwards ends that outage: a later one is a new story
      await repo.recordCheck({ monitorId: m.id, region: "auto", ok: true });
      expect(await repo.outageHandledByPerson(m.id)).toBe(false);
    } finally {
      await db.delete(schema.user).where(eq(schema.user.id, userId));
    }
  });

  it("records each check and folds it into the hourly rollup", async () => {
    const [m] = await seed(1);
    await repo.recordCheck({ monitorId: m.id, ok: true, statusCode: 200, latencyMs: 100 });
    await repo.recordCheck({ monitorId: m.id, region: "fra", ok: false, error: "timeout" });
    await repo.recordCheck({ monitorId: m.id, ok: true, latencyMs: 300, mcp: { stages: [] } as never });
    const results = await db.select().from(schema.checkResult).where(eq(schema.checkResult.monitorId, m.id));
    expect(results).toHaveLength(3);
    expect(results.find((r) => r.statusCode === 200)).toMatchObject({ region: "auto", ok: true, latencyMs: 100, error: null, mcp: null });
    expect(results.find((r) => r.region === "fra")).toMatchObject({ ok: false, latencyMs: null, error: "timeout" });
    expect(results.find((r) => r.latencyMs === 300)?.mcp).toEqual({ stages: [] });
    const [rollup] = await db.select().from(schema.checkRollup).where(eq(schema.checkRollup.monitorId, m.id));
    expect(rollup).toMatchObject({ total: 3, ok: 2, latencySum: 400, latencyN: 2 });
  });

  it("treats a resolve by a person (API key or agent included) as a person's even after the account is deleted, and does not count it as flapping", async () => {
    const [m] = await seed(1);
    const userId = `u-${crypto.randomUUID()}`;
    await db.insert(schema.user).values({ id: userId, name: "T", email: `${userId}@example.test` });
    const down = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
    await repo.postIncidentUpdate(orgId, down.id, { status: "resolved", body: "by key", authorId: userId });
    expect(await repo.hadIncidentSince(m.id, new Date(Date.now() - 60_000))).toBe(false);
    await db.delete(schema.user).where(eq(schema.user.id, userId));
    const [u] = await db.select().from(schema.incidentUpdate).where(eq(schema.incidentUpdate.incidentId, down.id));
    expect(u.authorId).toBeNull();
    expect(await repo.reopenIncident(m.id, new Date(Date.now() - 600_000), "again", "n")).toBeNull();
    expect(await repo.outageHandledByPerson(m.id)).toBe(true);
    // an incident the checks resolved still counts for flapping
    const [m2] = await seed(1);
    const auto = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m2.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
    await repo.resolveIncident(auto.id, "ok");
    expect(await repo.hadIncidentSince(m2.id, new Date(Date.now() - 60_000))).toBe(true);
  });

  it("ends a person's handling of an outage at the monitor's last status change, even when no run ever passes", async () => {
    const [m] = await seed(1);
    const userId = `u-${crypto.randomUUID()}`;
    await db.insert(schema.user).values({ id: userId, name: "T", email: `${userId}@example.test` });
    try {
      const down = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
      await repo.postIncidentUpdate(orgId, down.id, { status: "resolved", body: "by hand", authorId: userId });
      // one region keeps failing, so no run is ever clean
      await repo.recordRegionResults(m.id, [{ region: "a", ok: true }, { region: "b", ok: false, error: "x" }], { ok: false });
      expect(await repo.outageHandledByPerson(m.id)).toBe(true);
      // the monitor went up and down again afterwards: a new outage, nobody has handled it
      await repo.setMonitorState(m.id, { status: "up" });
      await new Promise((r) => setTimeout(r, 10));
      await repo.setMonitorState(m.id, { status: "down" });
      expect(await repo.outageHandledByPerson(m.id)).toBe(false);
    } finally {
      await db.delete(schema.user).where(eq(schema.user.id, userId));
    }
  });

  it("moves the status change time only when the status changes", async () => {
    const [m] = await seed(1);
    const at = async () => (await db.select({ t: schema.monitor.statusChangedAt }).from(schema.monitor).where(eq(schema.monitor.id, m.id)))[0].t.getTime();
    await repo.setMonitorState(m.id, { status: "up" });
    const first = await at();
    await new Promise((r) => setTimeout(r, 20));
    await repo.setMonitorState(m.id, { status: "up", lastCheckedAt: new Date() });
    expect(await at()).toBe(first);
    await repo.setMonitorState(m.id, { status: "down" });
    expect(await at()).toBeGreaterThan(first);
  });

  it("withdraws a published postmortem when the incident is reopened", async () => {
    const [m] = await seed(1);
    const down = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
    await repo.resolveIncident(down.id, "ok");
    await repo.updateIncidentWriteUp(orgId, down.id, { postmortem: "pm", publish: true });
    expect((await repo.reopenIncident(m.id, new Date(Date.now() - 600_000), "again", "n"))!.postmortemPublishedAt).toBeNull();
  });

  it("withdraws a published postmortem when a non-resolved update reopens the incident", async () => {
    const [m] = await seed(1);
    const down = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
    await repo.postIncidentUpdate(orgId, down.id, { status: "resolved", body: "ok", visibility: "public" });
    await repo.updateIncidentWriteUp(orgId, down.id, { postmortem: "pm", publish: true });
    const open = await repo.postIncidentUpdate(orgId, down.id, { status: "investigating", body: "back", visibility: "public" });
    expect(open!.incident.postmortemPublishedAt).toBeNull();
    expect(open!.incident.postmortem).toBe("pm");
  });

  it("keeps a postmortem published while an update is posted on an incident that was never resolved", async () => {
    const [m] = await seed(1);
    const down = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
    await repo.updateIncidentWriteUp(orgId, down.id, { postmortem: "pm", publish: true });
    const r = await repo.postIncidentUpdate(orgId, down.id, { status: "identified", body: "found", visibility: "public" });
    expect(r!.incident.postmortemPublishedAt).not.toBeNull();
  });

  it("does not count a passing region of a failing run as the monitor having passed", async () => {
    const [m] = await seed(1);
    const userId = `u-${crypto.randomUUID()}`;
    await db.insert(schema.user).values({ id: userId, name: "T", email: `${userId}@example.test` });
    try {
      const down = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
      await repo.postIncidentUpdate(orgId, down.id, { status: "resolved", body: "by hand", authorId: userId });
      await repo.recordRegionResults(m.id, [{ region: "a", ok: true }, { region: "b", ok: false, error: "x" }], { ok: false });
      expect(await repo.outageHandledByPerson(m.id)).toBe(true);
      await repo.recordRegionResults(m.id, [{ region: "a", ok: true }, { region: "b", ok: true }], { ok: true });
      expect(await repo.outageHandledByPerson(m.id)).toBe(false);
    } finally {
      await db.delete(schema.user).where(eq(schema.user.id, userId));
    }
  });

  it("returns null instead of throwing when another incident is already open for the monitor", async () => {
    const [m] = await seed(1);
    const first = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" }))!;
    await repo.resolveIncident(first.id, "ok");
    const second = (await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down again", auto: true }, { status: "investigating", body: "x" }))!;
    // the resolved one cannot come back while the second is open (unique index on open automatic incidents)
    expect(await repo.reopenIncident(m.id, new Date(Date.now() - 600_000), "again", "n")).toBeNull();
    expect((await repo.openIncidents(m.id, false)).map((i) => i.id)).toEqual([second.id]);
  });

  it("clears a dependency when the monitor it points at is deleted", async () => {
    const [parent, child] = await seed(2);
    await db.update(schema.monitor).set({ dependsOnMonitorId: parent.id }).where(eq(schema.monitor.id, child.id));
    await db.delete(schema.monitor).where(eq(schema.monitor.id, parent.id));
    const [row] = await db.select().from(schema.monitor).where(eq(schema.monitor.id, child.id));
    expect(row.dependsOnMonitorId).toBeNull();
    expect(row.minRegionsFailing).toBe(0);
  });
});

// Incident numbers, internal updates and the migration backfill; needs a migrated Postgres.
describe.skipIf(!url)("incident numbers and update visibility", () => {
  const orgId = `test-org-${crypto.randomUUID()}`;
  let projectId: string;
  let otherProjectId: string;

  beforeAll(async () => {
    await db.insert(schema.organization).values({ id: orgId, name: "Test", slug: orgId, createdAt: new Date() });
    [{ id: projectId }] = await db.insert(schema.project).values({ organizationId: orgId, name: "A" }).returning({ id: schema.project.id });
    [{ id: otherProjectId }] = await db.insert(schema.project).values({ organizationId: orgId, name: "B" }).returning({ id: schema.project.id });
  });
  afterAll(async () => {
    await db.delete(schema.organization).where(eq(schema.organization.id, orgId));
  });

  const monitorIn = async (project: string) =>
    (await db.insert(schema.monitor).values({ organizationId: orgId, projectId: project, name: "m", type: "tcp" as const, target: "127.0.0.1:1", intervalSec: 60 }).returning())[0];

  it("hands out gap-free numbers per project, also under concurrency", async () => {
    const m = await monitorIn(projectId);
    const made = await Promise.all([
      ...Array.from({ length: 6 }, (_, k) => repo.createIncident({ organizationId: orgId, projectId, title: `w${k}` })),
      ...Array.from({ length: 6 }, (_, k) => repo.createIncident({ organizationId: orgId, monitorId: m.id, title: `m${k}` })),
    ]);
    expect(made.map((i) => i.number).sort((a, b) => a! - b!)).toEqual(Array.from({ length: 12 }, (_, k) => k + 1));
    expect(made.every((i) => i.projectId === projectId)).toBe(true);
    // the other project counts from 1 on its own
    expect((await repo.createIncident({ organizationId: orgId, projectId: otherProjectId, title: "x" })).number).toBe(1);
  });

  it("does not use up a number when an automatic incident loses the race", async () => {
    const m = await monitorIn(otherProjectId);
    const open = () => repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "down", auto: true }, { status: "investigating", body: "x" });
    const won = (await Promise.all([open(), open(), open()])).filter(Boolean);
    expect(won).toHaveLength(1);
    expect(await open()).toBeNull();
    const next = await repo.createIncident({ organizationId: orgId, projectId: otherProjectId, title: "after" });
    expect(next.number).toBe(won[0]!.number! + 1);
  });

  it("rejects an incident tied to another workspace's monitor", async () => {
    const foreignOrg = `test-org-${crypto.randomUUID()}`;
    try {
      await db.insert(schema.organization).values({ id: foreignOrg, name: "Foreign", slug: foreignOrg, createdAt: new Date() });
      const [foreignProject] = await db.insert(schema.project).values({ organizationId: foreignOrg, name: "Foreign" }).returning();
      const [foreignMonitor] = await db.insert(schema.monitor).values({ organizationId: foreignOrg, projectId: foreignProject.id, name: "foreign", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
      await expect(repo.createIncident({ organizationId: orgId, monitorId: foreignMonitor.id, projectId, title: "wrong workspace" })).rejects.toThrow("incident monitor missing");
      expect(await db.select().from(schema.incident).where(and(eq(schema.incident.organizationId, orgId), eq(schema.incident.title, "wrong workspace")))).toHaveLength(0);
    } finally {
      await db.delete(schema.organization).where(eq(schema.organization.id, foreignOrg));
    }
  });

  it("keeps the number and project when the monitor is deleted, and filters the list by project", async () => {
    const m = await monitorIn(projectId);
    const inc = await repo.createIncident({ organizationId: orgId, monitorId: m.id, title: "orphan" });
    await db.delete(schema.monitor).where(eq(schema.monitor.id, m.id));
    const [row] = await db.select().from(schema.incident).where(eq(schema.incident.id, inc.id));
    expect(row).toMatchObject({ monitorId: null, projectId, number: inc.number });
    expect((await repo.listIncidents(orgId, projectId)).some((i) => i.id === inc.id)).toBe(true);
    expect((await repo.listIncidents(orgId, otherProjectId)).some((i) => i.id === inc.id)).toBe(false);
    expect(await repo.incidentVisible(orgId, inc.id, [projectId])).toBe(true);
    expect(await repo.incidentVisible(orgId, inc.id, [otherProjectId])).toBe(false);
    expect(await repo.incidentVisible(orgId, inc.id, null)).toBe(true);
    expect(await repo.incidentVisible(`${orgId}-other`, inc.id, null)).toBe(false);
  });

  it("sets and clears the write-up without touching other fields", async () => {
    const inc = await repo.createIncident({ organizationId: orgId, projectId, title: "wu" });
    expect(await repo.updateIncidentWriteUp(orgId, inc.id, { rootCause: "disk", postmortem: "text" })).toMatchObject({ rootCause: "disk", postmortem: "text" });
    expect(await repo.updateIncidentWriteUp(orgId, inc.id, { rootCause: null })).toMatchObject({ rootCause: null, postmortem: "text" });
    expect(await repo.updateIncidentWriteUp(orgId, inc.id, {})).toMatchObject({ postmortem: "text" });
    expect(await repo.updateIncidentWriteUp(`${orgId}-other`, inc.id, { rootCause: "x" })).toBeNull();
  });

  it("keeps internal updates off every public read path but shows them to the team", async () => {
    const m = await monitorIn(projectId);
    const [page] = await db.insert(schema.statusPage).values({ organizationId: orgId, projectId, slug: `p${crypto.randomUUID().slice(0, 8)}`, title: "T" }).returning();
    await db.insert(schema.statusPageComponent).values({ statusPageId: page.id, monitorId: m.id });
    const inc = await repo.createIncident({ organizationId: orgId, monitorId: m.id, title: "vis" }, { status: "investigating", body: "first-internal", visibility: "internal" });
    await repo.postIncidentUpdate(orgId, inc.id, { status: "identified", body: "shown" });
    await repo.postIncidentUpdate(orgId, inc.id, { status: "monitoring", body: "hidden-note", visibility: "internal" });

    const bodies = (list: { updates: { body: string }[] }[]) => list.flatMap((i) => i.updates.map((u) => u.body));
    const board = await repo.statusBoard(page as never);
    expect(bodies(board.incidents)).toEqual(["shown"]);
    expect(bodies(await repo.pageIncidents(page as never, { limit: 10 }))).toEqual(["shown"]);
    const detail = await repo.incidentDetail(orgId, inc.id, null);
    expect(detail!.updates.map((u) => [u.body, u.visibility])).toEqual([["first-internal", "internal"], ["shown", "public"], ["hidden-note", "internal"]]);
  });

  it("backfills numbers by start time in the migration", async () => {
    const [p] = await db.insert(schema.project).values({ organizationId: orgId, name: "Legacy" }).returning();
    const m = await monitorIn(p.id);
    const at = (min: number) => new Date(Date.now() - min * 60_000);
    // inserted newest first, without project or number, as they exist before the migration
    const rows = await db.insert(schema.incident).values([
      { organizationId: orgId, monitorId: m.id, projectId: p.id, title: "third", startedAt: at(1) },
      { organizationId: orgId, monitorId: m.id, projectId: p.id, title: "first", startedAt: at(30) },
      { organizationId: orgId, monitorId: m.id, projectId: p.id, title: "second", startedAt: at(10) },
    ]).returning();
    const file = (await import("node:fs")).readFileSync(new URL("../drizzle/0023_lucky_cloak.sql", import.meta.url), "utf8");
    const backfill = file.split("--> statement-breakpoint").map((x) => x.trim()).filter((x) => /UPDATE "(incident|project)"/.test(x));
    expect(backfill.length).toBeGreaterThan(0);
    // run in a transaction that is rolled back, so other rows keep their numbers; the unique index is created after the
    // backfill in the real migration, so it is dropped here
    const rollback = new Error("rollback");
    let byTitle: Record<string, number | null> = {};
    let seq = -1;
    await db
      .transaction(async (tx) => {
        await tx.execute(sql`drop index incident_project_number_idx`);
        for (const stmt of backfill) await tx.execute(sql.raw(stmt));
        byTitle = Object.fromEntries((await tx.select().from(schema.incident).where(eq(schema.incident.projectId, p.id))).map((i) => [i.title, i.number]));
        seq = (await tx.select().from(schema.project).where(eq(schema.project.id, p.id)))[0].incidentSeq;
        throw rollback;
      })
      .catch((e) => {
        if (e !== rollback) throw e;
      });
    expect(byTitle).toEqual({ first: 1, second: 2, third: 3 });
    expect(seq).toBe(3);
    expect(rows).toHaveLength(3);
  });
});

describe.skipIf(!url)("alert deliveries, reminders and escalation", () => {
  const orgId = `test-org-${crypto.randomUUID()}`;
  let projectId: string;
  let channelId: string;
  let _monitorId: string;
  const userId = `u-${orgId}`;

  beforeAll(async () => {
    await db.insert(schema.organization).values({ id: orgId, name: "Test", slug: orgId, createdAt: new Date() });
    await db.insert(schema.user).values({ id: userId, name: "T", email: `${userId}@example.test` });
    [{ id: projectId }] = await db.insert(schema.project).values({ organizationId: orgId, name: "P" }).returning({ id: schema.project.id });
    [{ id: channelId }] = await db.insert(schema.alertChannel).values({ organizationId: orgId, projectId, type: "webhook", name: "hook", config: { url: "https://x.example" } }).returning({ id: schema.alertChannel.id });
    [{ id: _monitorId }] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId, name: "m", type: "tcp", target: "127.0.0.1:1" }).returning({ id: schema.monitor.id });
  });
  afterAll(async () => {
    await db.delete(schema.organization).where(eq(schema.organization.id, orgId));
    await db.delete(schema.user).where(eq(schema.user.id, userId));
  });

  // One open automatic incident is allowed per monitor, so each incident gets its own monitor.
  const incident = async (over: Partial<typeof schema.incident.$inferInsert> = {}) => {
    const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId, name: "m", type: "tcp", target: "127.0.0.1:1" }).returning({ id: schema.monitor.id });
    return (await db.insert(schema.incident).values({ organizationId: orgId, monitorId: m.id, projectId, title: "down", auto: true, severity: "major", ...over }).returning())[0];
  };
  const queue = async (incidentId: string | null, over: Record<string, unknown> = {}) =>
    (await repo.queueDeliveries([{ organizationId: orgId, projectId, channelId, channelName: "hook", channelType: "webhook", kind: "incident.opened", incidentId, ok: false, ...over }]))[0];
  const row = async (id: string) => (await db.select().from(schema.alertDelivery).where(eq(schema.alertDelivery.id, id)))[0];
  const ago = (min: number) => new Date(Date.now() - min * 60_000);

  it("reports housekeeping as pending whenever a claim would find work", async () => {
    // other suites share this database, so only the direction that matters is asserted: work present means true
    const d = await queue(null);
    expect((await repo.pendingHousekeeping!()).deliveries).toBe(true);
    await repo.finishDelivery(d.id, { status: "sent", error: null, message: null });
    const reminder = await incident({ nextReminderAt: ago(1) });
    expect((await repo.pendingHousekeeping!()).followUps).toBe(true);
    await db.update(schema.incident).set({ nextReminderAt: null, nextEscalationAt: ago(1) }).where(eq(schema.incident.id, reminder.id));
    expect((await repo.pendingHousekeeping!()).followUps).toBe(true);
    await db.update(schema.incident).set({ resolvedAt: new Date(), nextEscalationAt: null }).where(eq(schema.incident.id, reminder.id));
  });

  it("counts unpaused monitors that are overdue", async () => {
    // other suites share this database: only monitors two years behind, which no other test creates, are counted
    const twoYears = 86400 * 730;
    const before = await repo.overdueMonitors(twoYears);
    const late = { organizationId: orgId, projectId, name: "late", type: "tcp" as const, target: "127.0.0.1:1", intervalSec: 60, nextCheckAt: new Date(Date.now() - (twoYears + 3600) * 1000) };
    const added = await db.insert(schema.monitor).values([late, { ...late, paused: true }]).returning();
    expect(await repo.overdueMonitors(twoYears)).toBe(before + 1);
    for (const m of added) await db.delete(schema.monitor).where(eq(schema.monitor.id, m.id));
  });

  it("ends only this app's sessions stuck in a transaction", async () => {
    // a name of its own keeps the sweep away from the sessions of other suites running at the same time
    const name = `openuptime-test-${crypto.randomUUID().slice(0, 8)}`;
    const own = createDb(url!, { max: 2, applicationName: name });
    const other = createDb(url!, { max: 1, applicationName: `${name}-other` });
    try {
      // reserve() waits for an open connection and never opens one itself
      await Promise.all([own.$client`select 1`, other.$client`select 1`]);
      const stuck = await own.$client.reserve();
      const bystander = await other.$client.reserve();
      for (const s of [stuck, bystander]) await s`begin`;
      await new Promise((r) => setTimeout(r, 1100));
      const swept = await createRepo(own).endStuckSessions!(1);
      expect(swept).toBe(1);
      await expect(stuck`select 1`).rejects.toThrow();
      stuck.release();
      expect(await bystander`select 1 as ok`).toEqual([{ ok: 1 }]);
      await bystander`rollback`;
      bystander.release();
    } finally {
      await Promise.all([own.$client.end({ timeout: 1 }), other.$client.end({ timeout: 1 })]);
    }
  });

  it("lets exactly one of many concurrent workers claim a delivery", async () => {
    const d = await queue(null);
    const claims = await Promise.all(Array.from({ length: 8 }, () => repo.claimDelivery(d.id)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect((await row(d.id)).status).toBe("sending");
    expect((await row(d.id)).claimedAt).not.toBeNull();
    await repo.finishDelivery(d.id, { status: "sent", error: null, message: null });
    expect(await repo.claimDelivery(d.id)).toBeNull();
    // a late finisher cannot overwrite the recorded outcome
    await repo.finishDelivery(d.id, { status: "failed", error: "late", message: "failed: late", retryInSec: 60 });
    expect(await row(d.id)).toMatchObject({ status: "sent", ok: true, attempts: 1 });
  });

  it("claims each due retry once under concurrent callers, and only when it is due", async () => {
    const inc = await incident();
    const ds = await Promise.all(Array.from({ length: 6 }, () => queue(inc.id)));
    for (const d of ds) {
      await repo.claimDelivery(d.id);
      await repo.finishDelivery(d.id, { status: "failed", error: "HTTP 500", message: "failed: HTTP 500", retryInSec: 3600 });
    }
    // waiting for its time: not claimable
    expect(await repo.claimDelivery(ds[0].id)).toBeNull();
    expect((await repo.claimRetries(100)).filter((r) => r.delivery.incidentId === inc.id)).toHaveLength(0);
    await db.update(schema.alertDelivery).set({ nextAttemptAt: ago(1) }).where(eq(schema.alertDelivery.incidentId, inc.id));
    const got = (await Promise.all([repo.claimRetries(4), repo.claimRetries(4), repo.claimRetries(4)])).flat().filter((r) => r.delivery.incidentId === inc.id);
    expect(got).toHaveLength(6);
    expect(new Set(got.map((r) => r.delivery.id)).size).toBe(6);
    expect(got.every((r) => r.delivery.status === "sending")).toBe(true);
  });

  it("marks a retry skipped, with the reason, when its channel was switched off", async () => {
    const inc = await incident();
    const d = await queue(inc.id);
    await repo.claimDelivery(d.id);
    await repo.finishDelivery(d.id, { status: "failed", error: "x", message: "failed: x", retryInSec: 0 });
    await db.update(schema.alertChannel).set({ enabled: false }).where(eq(schema.alertChannel.id, channelId));
    await db.update(schema.alertDelivery).set({ nextAttemptAt: ago(1) }).where(eq(schema.alertDelivery.id, d.id));
    expect((await repo.claimRetries(100)).filter((r) => r.delivery.id === d.id)).toHaveLength(0);
    expect(await row(d.id)).toMatchObject({ status: "skipped", statusMessage: "skipped: channel disabled" });
    await db.update(schema.alertChannel).set({ enabled: true }).where(eq(schema.alertChannel.id, channelId));
  });

  it("hands rows stuck in sending back, and fails them after the last attempt", async () => {
    const stuck = await queue(null);
    const last = await queue(null);
    const fresh = await queue(null);
    const orphan = await queue(null);
    for (const d of [stuck, last, fresh]) await repo.claimDelivery(d.id);
    await db.update(schema.alertDelivery).set({ claimedAt: ago(10) }).where(eq(schema.alertDelivery.id, stuck.id));
    await db.update(schema.alertDelivery).set({ claimedAt: ago(10), attempts: 2 }).where(eq(schema.alertDelivery.id, last.id));
    await db.update(schema.alertDelivery).set({ createdAt: ago(10) }).where(eq(schema.alertDelivery.id, orphan.id));
    expect(await repo.sweepStuckDeliveries({ stuckSec: 300, maxAttempts: 3 })).toBeGreaterThanOrEqual(3);
    expect(await row(stuck.id)).toMatchObject({ status: "pending", attempts: 1 });
    expect((await row(stuck.id)).nextAttemptAt).not.toBeNull();
    expect(await row(last.id)).toMatchObject({ status: "failed", attempts: 3 });
    expect((await row(last.id)).statusMessage).toMatch(/^failed:/);
    expect((await row(fresh.id)).status).toBe("sending");
    expect((await row(orphan.id)).nextAttemptAt).not.toBeNull();
    // the swept row is claimable again, exactly once
    expect((await Promise.all([repo.claimDelivery(stuck.id), repo.claimDelivery(stuck.id)])).filter(Boolean)).toHaveLength(1);
  });

  it("preserves a pending routing decision through orphan and interrupted-worker recovery", async () => {
    const inc = await incident();
    const marker = "alert routing policy unavailable";
    const orphan = await queue(inc.id, { error: marker });
    const interrupted = await queue(inc.id, { error: marker });
    const claimed = (await repo.claimDelivery(interrupted.id))!;
    expect(await repo.markDeliveryEmailQuotaAttempt(orphan.id, 0)).toBe(false);
    expect(await repo.markDeliveryEmailQuotaAttempt(claimed.id, claimed.attempts)).toBe(true);
    await db.update(schema.alertDelivery).set({ createdAt: ago(10) }).where(eq(schema.alertDelivery.id, orphan.id));
    await db.update(schema.alertDelivery).set({ claimedAt: ago(10) }).where(eq(schema.alertDelivery.id, interrupted.id));
    await repo.sweepStuckDeliveries({ stuckSec: 300, maxAttempts: 3 });
    const recovered = (await repo.claimRetries(100)).filter((r) => [orphan.id, interrupted.id].includes(r.delivery.id));
    expect(recovered).toHaveLength(2);
    expect(recovered.every((r) => r.delivery.error === marker)).toBe(true);
    expect(recovered.find((r) => r.delivery.id === interrupted.id)?.delivery.emailQuotaAttempted).toBe(true);
    expect(recovered.find((r) => r.delivery.id === orphan.id)?.delivery.emailQuotaAttempted).toBe(false);
    expect(await repo.markDeliveryEmailQuotaAttempt(claimed.id, claimed.attempts)).toBe(false);
    for (const r of recovered) await repo.finishDelivery(r.delivery.id, { status: "skipped", error: "policy denied", message: "policy denied" });
  });

  describe("reminders", () => {
    beforeAll(async () => {
      await db.update(schema.project).set({ reminderIntervalMin: 5, alertingCustom: true }).where(eq(schema.project.id, projectId));
    });
    const due = async (id: string, patch: Partial<typeof schema.incident.$inferInsert> = {}) =>
      db.update(schema.incident).set({ nextReminderAt: ago(1), ...patch }).where(eq(schema.incident.id, id));
    const claim = async (id: string, n = 5) => (await Promise.all(Array.from({ length: n }, () => repo.claimReminders(100)))).flat().filter((r) => r.incident.id === id);
    const get = async (id: string) => (await db.select().from(schema.incident).where(eq(schema.incident.id, id)))[0];

    it("leaves a skipped monitor's repeat unclaimed and uncounted", async () => {
      const inc = await incident();
      await due(inc.id);
      const skipped = await repo.claimReminders(100, async (m) => m.id === inc.monitorId);
      expect(skipped.filter((r) => r.incident.id === inc.id)).toHaveLength(0);
      expect(await get(inc.id)).toMatchObject({ reminderCount: 0 });
      expect((await repo.claimReminders(100)).filter((r) => r.incident.id === inc.id)).toHaveLength(1);
    });

    it("never claims a monitor under maintenance, however many of them are due ahead of a real one", async () => {
      const held: string[] = [];
      for (let n = 0; n < 45; n++) {
        const inc = await incident();
        await due(inc.id, { nextReminderAt: ago(2000 + n) });
        held.push(inc.monitorId!);
      }
      await db.insert(schema.maintenanceWindow).values({ organizationId: orgId, projectId, name: "w", startsAt: ago(5), endsAt: new Date(Date.now() + 3600_000), monitorIds: held });
      const free = await incident();
      await due(free.id);
      try {
        // no skip rule at all: the window alone keeps them out
        expect((await repo.claimReminders(1)).map((r) => r.incident.id)).toEqual([free.id]);
      } finally {
        await db.delete(schema.maintenanceWindow).where(eq(schema.maintenanceWindow.organizationId, orgId));
      }
      // once the window is gone they are due again, uncounted
      const back = await repo.claimReminders(100);
      expect(back.filter((r) => held.includes(r.monitor.id))).toHaveLength(45);
    });

    it("sends a reminder when the skip rule itself fails, and keeps what it already claimed when a later step fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const inc = await incident();
      await due(inc.id);
      const got = await repo.claimReminders(100, async () => { throw new Error("boom"); });
      expect(got.filter((r) => r.incident.id === inc.id)).toHaveLength(1);
      vi.restoreAllMocks();
    });

    it("does not let skipped monitors starve the others, and asks about each monitor once", async () => {
      const blocked: string[] = [];
      for (let n = 0; n < 6; n++) {
        const inc = await incident();
        await due(inc.id, { nextReminderAt: ago(1000 + n) });
        blocked.push(inc.monitorId!);
      }
      const free = await incident();
      await due(free.id);
      const asked: string[] = [];
      const got = await repo.claimReminders(1, async (m) => (asked.push(m.id), blocked.includes(m.id)));
      expect(got.map((r) => r.incident.id)).toEqual([free.id]);
      expect(new Set(asked).size).toBe(asked.length);
    });

    it("starts the clock when an incident opens, and sends each repeat once however many workers run", async () => {
      const inc = await incident();
      await repo.scheduleFollowUps(inc, projectId);
      const scheduled = (await get(inc.id)).nextReminderAt!;
      expect(scheduled.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
      await due(inc.id);
      const got = await claim(inc.id);
      expect(got).toHaveLength(1);
      expect(got[0].number).toBe(1);
      const after = await get(inc.id);
      expect(after.reminderCount).toBe(1);
      expect(after.nextReminderAt!.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
      expect(await claim(inc.id)).toHaveLength(0);
    });

    it("sends only the latest repeat after several intervals were missed", async () => {
      const inc = await incident();
      await due(inc.id, { nextReminderAt: ago(180) });
      expect(await claim(inc.id)).toHaveLength(1);
      expect(await claim(inc.id)).toHaveLength(0);
      expect((await get(inc.id)).reminderCount).toBe(1);
    });

    it("stops at ten repeats, and when the incident is acknowledged or resolved", async () => {
      const capped = await incident();
      await due(capped.id, { reminderCount: 9 });
      expect((await claim(capped.id))[0].number).toBe(10);
      expect((await get(capped.id)).nextReminderAt).toBeNull();

      const acked = await incident();
      await due(acked.id);
      await repo.acknowledgeIncident(orgId, acked.id, userId);
      expect(await claim(acked.id)).toHaveLength(0);
      expect((await get(acked.id)).nextReminderAt).toBeNull();

      const done = await incident();
      await due(done.id);
      await repo.resolveIncident(done.id, "ok");
      expect(await claim(done.id)).toHaveLength(0);
    });

    it("drops the clock when repeats were switched off after the incident opened", async () => {
      const inc = await incident();
      await due(inc.id);
      await db.update(schema.project).set({ reminderIntervalMin: null }).where(eq(schema.project.id, projectId));
      expect(await claim(inc.id)).toHaveLength(0);
      expect((await get(inc.id)).nextReminderAt).toBeNull();
      await db.update(schema.project).set({ reminderIntervalMin: 5 }).where(eq(schema.project.id, projectId));
    });
  });

  describe("escalation", () => {
    const get = async (id: string) => (await db.select().from(schema.incident).where(eq(schema.incident.id, id)))[0];
    const claim = async (id: string, n = 5) => (await Promise.all(Array.from({ length: n }, () => repo.claimEscalations(100)))).flat().filter((r) => r.incident.id === id);

    it("fires each level once, in order, and stops when the incident is acknowledged", async () => {
      await repo.saveProjectAlerting(orgId, projectId, { reminderIntervalMin: null, reminderEmail: false, escalation: [{ channelIds: [channelId], escalateAfterMin: 10 }, { channelIds: [channelId], escalateAfterMin: 30 }], groupingMode: "off", groupingTag: null, groupingUpdateMin: 5, groupingRepeatMin: null });
      const inc = await incident({ startedAt: ago(20) });
      await repo.scheduleFollowUps(inc, projectId);
      // level one is due 10 minutes after the start, level two is not due yet
      let got = await claim(inc.id);
      expect(got).toHaveLength(1);
      expect(got[0].level).toBe(1);
      expect(await claim(inc.id)).toHaveLength(0);
      await db.update(schema.incident).set({ startedAt: ago(40) }).where(eq(schema.incident.id, inc.id));
      await db.update(schema.incident).set({ nextEscalationAt: ago(1) }).where(eq(schema.incident.id, inc.id));
      got = await claim(inc.id);
      expect(got).toHaveLength(1);
      expect(got[0].level).toBe(2);
      expect((await get(inc.id)).nextEscalationAt).toBeNull();

      const acked = await incident({ startedAt: ago(60) });
      await repo.scheduleFollowUps(acked, projectId);
      const d = await queue(acked.id);
      await repo.acknowledgeIncident(orgId, acked.id, userId);
      expect(await claim(acked.id)).toHaveLength(0);
      expect((await row(d.id)).acknowledgedAt).not.toBeNull();
    });

    it("does not fire for a resolved incident", async () => {
      const inc = await incident({ startedAt: ago(60) });
      await repo.scheduleFollowUps(inc, projectId);
      await repo.resolveIncident(inc.id, "ok");
      expect(await claim(inc.id)).toHaveLength(0);
    });

    it("uses the workspace default for a project without its own rules, and the project's own when it has them", async () => {
      const own = { reminderIntervalMin: null, reminderEmail: false, escalation: [{ channelIds: [channelId], escalateAfterMin: 10 }], groupingMode: "off" as const, groupingTag: null, groupingUpdateMin: 5, groupingRepeatMin: null };
      await repo.saveProjectAlerting(orgId, projectId, { ...own, custom: false });
      expect(await repo.getDefaultAlerting(orgId)).toEqual({ reminderIntervalMin: null, reminderEmail: false, escalation: [], groupingMode: "off", groupingTag: null, groupingUpdateMin: 5, groupingRepeatMin: null });
      // following an empty default: nothing escalates
      const quiet = await incident({ startedAt: ago(20) });
      await repo.scheduleFollowUps(quiet, projectId);
      expect((await get(quiet.id)).nextEscalationAt).toBeNull();
      await repo.resolveIncident(quiet.id, "ok");

      const def = { reminderIntervalMin: 15, reminderEmail: true, escalation: [{ channelIds: [channelId], escalateAfterMin: 5 }], groupingMode: "tag" as const, groupingTag: "api", groupingUpdateMin: 10, groupingRepeatMin: 30 };
      expect(await repo.saveDefaultAlerting(orgId, def)).toEqual(def);
      expect(await repo.getProjectAlerting(orgId, projectId)).toEqual({ ...def, custom: false });
      const inc = await incident({ startedAt: ago(20) });
      await repo.scheduleFollowUps(inc, projectId);
      const got = await claim(inc.id);
      expect(got).toHaveLength(1);
      expect(got[0].step.channelIds).toEqual([channelId]);
      expect((await get(inc.id)).nextReminderAt).not.toBeNull();
      await repo.resolveIncident(inc.id, "ok");

      // its own rules win over the default, and the default survives untouched
      expect(await repo.saveProjectAlerting(orgId, projectId, own)).toEqual({ ...own, custom: true });
      const mine = await incident({ startedAt: ago(5) });
      await repo.scheduleFollowUps(mine, projectId);
      expect(await claim(mine.id)).toHaveLength(0);
      expect((await get(mine.id)).nextReminderAt).toBeNull();
      await repo.resolveIncident(mine.id, "ok");
      expect(await repo.getDefaultAlerting(orgId)).toEqual(def);
      await repo.saveDefaultAlerting(orgId, { reminderIntervalMin: null, reminderEmail: false, escalation: [], groupingMode: "off", groupingTag: null, groupingUpdateMin: 5, groupingRepeatMin: null });
    });
  });

  describe("push devices", () => {
    it("keeps critical unless re-registered with a value, and housekeeping drops devices unseen for 180 days", async () => {
      const tok = (c: string) => `${c}`.repeat(64).slice(0, 64);
      const [fresh, old] = [tok("e"), tok("f")];
      const d = await repo.upsertPushDevice(userId, { token: fresh, platform: "ios", environment: "production" });
      expect(d.critical).toBe(false);
      expect((await repo.upsertPushDevice(userId, { token: fresh, platform: "ios", environment: "production", critical: true })).critical).toBe(true);
      expect((await repo.upsertPushDevice(userId, { token: fresh, platform: "ios", environment: "production" })).critical).toBe(true);
      expect((await repo.upsertPushDevice(userId, { token: fresh, platform: "ios", environment: "production", critical: false })).critical).toBe(false);

      await repo.upsertPushDevice(userId, { token: old, platform: "ios", environment: "production" });
      await db.update(schema.pushDevice).set({ lastSeenAt: new Date(Date.now() - 181 * 864e5) }).where(eq(schema.pushDevice.token, old));
      await repo.purgeExpired();
      const left = (await repo.listPushDevices(userId)).map((x) => x.token);
      expect(left).toContain(fresh);
      expect(left).not.toContain(old);
    });
  });
});

describe.skipIf(!url)("status page reminders and monthly reports", () => {
  const orgId = `test-org-${crypto.randomUUID()}`;
  const hour = 3600_000;

  beforeAll(async () => {
    await db.insert(schema.organization).values({ id: orgId, name: "Test", slug: orgId, createdAt: new Date() });
  });
  afterAll(async () => {
    await db.delete(schema.organization).where(eq(schema.organization.id, orgId));
  });

  async function page(reminderHours: number) {
    const [pr] = await db.insert(schema.project).values({ organizationId: orgId, name: `P${Math.random()}` }).returning();
    const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pr.id, name: "api", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
    const p = (await repo.createStatusPage(orgId, pr.id, { slug: `s${crypto.randomUUID().slice(0, 8)}`, title: "Acme" }))!;
    await repo.updateStatusPage(orgId, p.id, null, { maintenanceReminderHours: reminderHours });
    await db.insert(schema.statusPageComponent).values({ statusPageId: p.id, monitorId: m.id });
    return { p, m };
  }
  const sub = (pageId: string, email: string, confirmed: boolean, monitorIds: string[] = []) =>
    db.insert(schema.statusSubscriber).values({ statusPageId: pageId, email, token: crypto.randomUUID(), confirmedAt: confirmed ? new Date() : null, monitorIds });

  it("claims each due reminder once, for confirmed subscribers who follow an affected component", async () => {
    const { p, m } = await page(24);
    const other = (await db.insert(schema.monitor).values({ organizationId: orgId, projectId: p.projectId, name: "other", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning())[0];
    await sub(p.id, "all@example.com", true);
    await sub(p.id, "api@example.com", true, [m.id]);
    await sub(p.id, "other@example.com", true, [other.id]);
    await sub(p.id, "pending@example.com", false);
    await db.insert(schema.maintenanceWindow).values({
      organizationId: orgId, projectId: p.projectId, name: "soon", startsAt: new Date(Date.now() + 10 * hour), endsAt: new Date(Date.now() + 11 * hour), monitorIds: [m.id],
    });
    const mine = (r: Awaited<ReturnType<typeof repo.claimMaintenanceReminders>>) => r.filter((x) => x.page.id === p.id);
    const claims = (await Promise.all([repo.claimMaintenanceReminders(50), repo.claimMaintenanceReminders(50), repo.claimMaintenanceReminders(50)])).flatMap(mine);
    expect(claims).toHaveLength(1);
    expect(claims[0].subscribers.map((s) => s.email).sort()).toEqual(["all@example.com", "api@example.com"]);
    expect(mine(await repo.claimMaintenanceReminders(50))).toHaveLength(0);
  });

  it("leaves a window unclaimed while nobody could be reminded, and gives a claim back on request", async () => {
    const { p, m } = await page(24);
    await db.insert(schema.maintenanceWindow).values({ organizationId: orgId, projectId: p.projectId, name: "soon", startsAt: new Date(Date.now() + 10 * hour), endsAt: new Date(Date.now() + 11 * hour), monitorIds: [m.id] });
    const mine = (r: Awaited<ReturnType<typeof repo.claimMaintenanceReminders>>) => r.filter((x) => x.page.id === p.id);
    await sub(p.id, "pending@example.com", false);
    expect(mine(await repo.claimMaintenanceReminders(100))).toHaveLength(0);
    // a subscriber who confirms later still gets the reminder
    await sub(p.id, "late@example.com", true);
    const [claim] = mine(await repo.claimMaintenanceReminders(100));
    expect(claim.subscribers.map((x) => x.email)).toEqual(["late@example.com"]);
    expect(mine(await repo.claimMaintenanceReminders(100))).toHaveLength(0);
    // a send that failed gives the claim back, and the next tick picks it up
    await repo.releaseMaintenanceReminder(claim.window.id, p.id);
    expect(mine(await repo.claimMaintenanceReminders(100))).toHaveLength(1);
  });

  it("does not remind early, when the page turned reminders off, or after the window started", async () => {
    const { p } = await page(0);
    const { p: later } = await page(2);
    await sub(p.id, "a@example.com", true);
    await sub(later.id, "b@example.com", true);
    for (const [name, start] of [["far", 30 * hour], ["past", -hour]] as const) {
      await db.insert(schema.maintenanceWindow).values({ organizationId: orgId, projectId: p.projectId, name, startsAt: new Date(Date.now() + start), endsAt: new Date(Date.now() + start + hour), monitorIds: [] });
      await db.insert(schema.maintenanceWindow).values({ organizationId: orgId, projectId: later.projectId, name, startsAt: new Date(Date.now() + start), endsAt: new Date(Date.now() + start + hour), monitorIds: [] });
    }
    // 10h ahead is inside 24h but outside this page's 2h lead
    await db.insert(schema.maintenanceWindow).values({ organizationId: orgId, projectId: later.projectId, name: "mid", startsAt: new Date(Date.now() + 10 * hour), endsAt: new Date(Date.now() + 11 * hour), monitorIds: [] });
    const got = (await repo.claimMaintenanceReminders(100)).filter((x) => x.page.id === p.id || x.page.id === later.id);
    expect(got).toHaveLength(0);
  });

  it("removes raw checks past each workspace's retention in batches and keeps the rest", async () => {
    const [pr] = await db.insert(schema.project).values({ organizationId: orgId, name: "Retention" }).returning();
    const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pr.id, name: "retention", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
    const checks = (days: number, n: number) => Array.from({ length: n }, (_, i) => ({ monitorId: m.id, ok: true, checkedAt: new Date(Date.now() - days * 864e5 - i * 1000) }));
    const left = async () => (await db.select().from(schema.checkResult).where(eq(schema.checkResult.monitorId, m.id))).length;
    await db.insert(schema.checkResult).values([...checks(100, 7), ...checks(40, 5), ...checks(1, 3)]);
    // more rows than one batch: all of them go
    await db.update(schema.workspaceSetting).set({ checkRetentionDays: 90 }).where(eq(schema.workspaceSetting.organizationId, orgId));
    await purgeCheckResults(db, { batch: 2 });
    expect(await left()).toBe(8);
    await db.insert(schema.workspaceSetting).values({ organizationId: orgId, checkRetentionDays: 30 }).onConflictDoUpdate({ target: schema.workspaceSetting.organizationId, set: { checkRetentionDays: 30 } });
    // out of time after the first batch: what was removed stays removed
    await purgeCheckResults(db, { batch: 2, budgetMs: 0 });
    expect(await left()).toBe(6);
    await purgeCheckResults(db, { batch: 2 });
    expect(await left()).toBe(3);
  });

  it("claims a monthly report once per workspace and month", async () => {
    await db.insert(schema.workspaceSetting).values({ organizationId: orgId, monthlyReport: true }).onConflictDoUpdate({ target: schema.workspaceSetting.organizationId, set: { monthlyReport: true, lastReportMonth: null } });
    const month = "2026-09";
    const claims = (await Promise.all([repo.claimMonthlyReports(month, 500), repo.claimMonthlyReports(month, 500)])).flat().filter((id) => id === orgId);
    expect(claims).toHaveLength(1);
    expect((await repo.claimMonthlyReports("2026-10", 500)).filter((id) => id === orgId)).toHaveLength(1);
  });

  it("summarises a month per component: uptime, downtime and incidents", async () => {
    const [pr] = await db.insert(schema.project).values({ organizationId: orgId, name: "Reports" }).returning();
    const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pr.id, name: "aaa-report", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
    const from = new Date("2026-09-01T00:00:00Z");
    const to = new Date("2026-10-01T00:00:00Z");
    await db.insert(schema.checkRollup).values({ monitorId: m.id, bucket: new Date("2026-09-10T00:00:00Z"), total: 1000, ok: 990 } as never);
    await db.insert(schema.incident).values({ monitorId: m.id, organizationId: orgId, projectId: pr.id, title: "down", status: "resolved", startedAt: new Date("2026-09-10T10:00:00Z"), resolvedAt: new Date("2026-09-10T10:30:00Z") } as never);
    const row = (await repo.monthlyReport(orgId, from, to)).find((c) => c.name === "aaa-report");
    expect(row).toEqual({ name: "aaa-report", uptime: 99, downtimeMinutes: 30, incidents: 1 });
    expect((await repo.ownerContacts(orgId)).length).toBe(0);
  });
});

describe.skipIf(!url)("manual incidents stay inside their project", () => {
  const orgId = `test-org-${crypto.randomUUID()}`;
  beforeAll(async () => {
    await db.insert(schema.organization).values({ id: orgId, name: "Test", slug: orgId, createdAt: new Date() });
  });
  afterAll(async () => {
    await db.delete(schema.organization).where(eq(schema.organization.id, orgId));
  });

  it("shows a monitor-less incident only on pages and to subscribers of its own project", async () => {
    const [pa] = await db.insert(schema.project).values({ organizationId: orgId, name: "A", createdAt: new Date(Date.now() - 1000) }).returning();
    const [pb] = await db.insert(schema.project).values({ organizationId: orgId, name: "B" }).returning();
    const pageA = (await repo.createStatusPage(orgId, pa.id, { slug: `a${crypto.randomUUID().slice(0, 8)}`, title: "A" }))!;
    const pageB = (await repo.createStatusPage(orgId, pb.id, { slug: `b${crypto.randomUUID().slice(0, 8)}`, title: "B" }))!;
    const secondPageA = (await repo.createStatusPage(orgId, pa.id, { slug: `n${crypto.randomUUID().slice(0, 8)}`, title: "N" }))!;
    for (const [pg, email] of [[pageA, "a@x.test"], [pageB, "b@x.test"], [secondPageA, "n@x.test"]] as const) {
      await db.insert(schema.statusSubscriber).values({ statusPageId: pg.id, email, token: crypto.randomUUID(), confirmedAt: new Date() });
    }
    const inc = await repo.createIncident({ organizationId: orgId, projectId: pb.id, title: "only-b", auto: false }, { status: "investigating", body: "x", visibility: "public" });
    expect(inc.projectId).toBe(pb.id);

    const titles = async (pg: typeof pageA) => [(await repo.pageIncidents(pg, { limit: 10 })).map((i) => i.title), (await repo.statusBoard(pg)).incidents.map((i) => i.title)];
    expect(await titles(pageB)).toEqual([["only-b"], ["only-b"]]);
    expect(await titles(pageA)).toEqual([[], []]);
    expect(await titles(secondPageA)).toEqual([[], []]);
    expect((await repo.subscribersFor(orgId, null, pb.id)).map((s) => s.email)).toEqual(["b@x.test"]);
    expect((await repo.subscribersFor(orgId, null, pa.id)).map((s) => s.email).sort()).toEqual(["a@x.test", "n@x.test"]);

    const first = await repo.createIncident({ organizationId: orgId, projectId: pa.id, title: "only-a", auto: false });
    expect((await repo.pageIncidents(secondPageA, { limit: 10 })).map((i) => i.title)).toEqual([first.title]);
  });

  it("scopes status-page writes and detail reads to their workspace and projects", async () => {
    const [pa] = await db.insert(schema.project).values({ organizationId: orgId, name: "Scoped A" }).returning();
    const [pb] = await db.insert(schema.project).values({ organizationId: orgId, name: "Scoped B" }).returning();
    const [ma] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pa.id, name: "scoped-a", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
    const [mb] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pb.id, name: "scoped-b", type: "tcp", target: "127.0.0.1:2", intervalSec: 60 }).returning();
    const page = (await repo.createStatusPage(orgId, pa.id, { slug: `s${crypto.randomUUID().slice(0, 8)}`, title: "Scoped" }))!;
    expect(await repo.createStatusPage(orgId, pb.id, { slug: page.slug, title: "Duplicate" })).toBeNull();

    expect(await repo.monitorDetail(orgId, ma.id, [pb.id])).toBeNull();
    expect(await repo.monitorDetail(orgId, ma.id, [pa.id])).not.toBeNull();
    expect(await repo.monitorDetail(crypto.randomUUID(), ma.id, null)).toBeNull();
    const inc = await repo.createIncident({ organizationId: orgId, projectId: pa.id, title: "scoped incident", auto: false });
    expect(await repo.incidentDetail(orgId, inc.id, [pb.id])).toBeNull();
    expect(await repo.incidentDetail(orgId, inc.id, [pa.id])).not.toBeNull();
    expect(await repo.incidentDetail(crypto.randomUUID(), inc.id, null)).toBeNull();

    expect(await repo.setPageComponents(page.id, orgId, [{ monitorId: ma.id }, { monitorId: mb.id }], [pa.id])).toBe(true);
    expect((await repo.pageComponents(page.id)).map((x) => x.monitorId)).toEqual([ma.id]);
    expect(await repo.setPageComponents(page.id, crypto.randomUUID(), [{ monitorId: mb.id }], null)).toBe(false);
    expect((await repo.pageComponents(page.id)).map((x) => x.monitorId)).toEqual([ma.id]);

    expect(await repo.updateStatusPage(crypto.randomUUID(), page.id, null, { title: "Wrong workspace" })).toBe(false);
    expect(await repo.updateStatusPage(orgId, page.id, [pb.id], { title: "Wrong project" })).toBe(false);
    expect((await repo.getStatusPage(orgId, page.id, null))?.title).toBe("Scoped");
    expect(await repo.updateStatusPage(orgId, page.id, [pa.id], { title: "Updated" })).toBe(true);
    expect((await repo.getStatusPage(orgId, page.id, null))?.title).toBe("Updated");
    expect(await repo.deleteStatusPage(orgId, page.id, [pb.id])).toBe(false);
    expect(await repo.deleteStatusPage(orgId, page.id, [pa.id])).toBe(true);
    expect(await repo.getStatusPage(orgId, page.id, null)).toBeNull();
  });


  it("serializes concurrent status-page component replacement", async () => {
    const [pr] = await db.insert(schema.project).values({ organizationId: orgId, name: "Concurrent page" }).returning();
    const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pr.id, name: "shared", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
    const page = (await repo.createStatusPage(orgId, pr.id, { slug: `r${crypto.randomUUID().slice(0, 8)}`, title: "Race" }))!;
    const rows = (groupName: string) => Array.from({ length: 50 }, () => ({ monitorId: m.id, groupName }));
    expect(await repo.setPageComponents(page.id, orgId, rows("initial"), null)).toBe(true);

    expect(await Promise.all([repo.setPageComponents(page.id, orgId, rows("first"), null), repo.setPageComponents(page.id, orgId, rows("second"), null)])).toEqual([true, true]);
    const finalRows = await repo.pageComponents(page.id);
    expect(finalRows).toHaveLength(50);
    expect([...new Set(finalRows.map((x) => x.groupName))]).toHaveLength(1);
    expect(["first", "second"]).toContain(finalRows[0].groupName);
  });

  it("scopes channel usage and subscriber management to authorized projects", async () => {
    const [pa] = await db.insert(schema.project).values({ organizationId: orgId, name: "Subscriber A" }).returning();
    const [pb] = await db.insert(schema.project).values({ organizationId: orgId, name: "Subscriber B" }).returning();
    const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pa.id, name: "subscriber-monitor", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
    const channelId = crypto.randomUUID();
    await db.update(schema.monitor).set({ channelIds: [channelId] }).where(eq(schema.monitor.id, m.id));
    expect(await repo.monitorsUsingChannel(orgId, channelId, [pb.id])).toEqual([]);
    expect(await repo.monitorsUsingChannel(orgId, channelId, [pa.id])).toEqual([{ id: m.id, name: m.name }]);
    expect(await repo.monitorsUsingChannel(orgId, channelId, null)).toEqual([{ id: m.id, name: m.name }]);

    const [channel] = await db.insert(schema.alertChannel).values({ organizationId: orgId, projectId: pa.id, type: "email", name: "scoped-channel" }).returning();
    expect(await repo.deleteChannel(crypto.randomUUID(), channel.id, null)).toBe(false);
    expect(await repo.deleteChannel(orgId, channel.id, [pb.id])).toBe(false);
    expect(await repo.deleteChannel(orgId, channel.id, [pa.id])).toBe(true);

    const page = (await repo.createStatusPage(orgId, pa.id, { slug: `u${crypto.randomUUID().slice(0, 8)}`, title: "Subscribers" }))!;
    const [subscriber] = await db.insert(schema.statusSubscriber).values({ statusPageId: page.id, email: "scoped@example.test", token: crypto.randomUUID(), confirmedAt: new Date() }).returning();
    expect(await repo.listSubscribers(crypto.randomUUID(), page.id, null)).toEqual([]);
    expect(await repo.listSubscribers(orgId, page.id, [pb.id])).toEqual([]);
    expect((await repo.listSubscribers(orgId, page.id, [pa.id])).map((x) => x.email)).toEqual(["scoped@example.test"]);

    const incident = await repo.createIncident({ organizationId: orgId, projectId: pa.id, title: "scoped-incident" }, { status: "investigating", body: "x" });
    const [delivery] = await db.insert(schema.alertDelivery).values({ organizationId: orgId, projectId: pa.id, incidentId: incident.id, channelName: "Scoped", channelType: "email", kind: "incident.opened", ok: true }).returning();
    expect(await repo.incidentDeliveries(crypto.randomUUID(), incident.id, null)).toEqual([]);
    expect(await repo.incidentDeliveries(orgId, incident.id, [pb.id])).toEqual([]);
    expect((await repo.incidentDeliveries(orgId, incident.id, [pa.id])).map((x) => x.id)).toEqual([delivery.id]);

    await repo.deleteSubscriber(crypto.randomUUID(), page.id, subscriber.id, null);
    await repo.deleteSubscriber(orgId, page.id, subscriber.id, [pb.id]);
    expect(await db.select().from(schema.statusSubscriber).where(eq(schema.statusSubscriber.id, subscriber.id))).toHaveLength(1);
    await repo.deleteSubscriber(orgId, page.id, subscriber.id, [pa.id]);
    expect(await db.select().from(schema.statusSubscriber).where(eq(schema.statusSubscriber.id, subscriber.id))).toHaveLength(0);
  });

  it("lets a repeated sign-up update a pending subscriber but never a confirmed one", async () => {
    const pr = (await db.insert(schema.project).values({ organizationId: orgId, name: "C" }).returning())[0];
    const pg = (await repo.createStatusPage(orgId, pr.id, { slug: `c${crypto.randomUUID().slice(0, 8)}`, title: "C" }))!;
    const mid = crypto.randomUUID();
    const rows = () => db.select().from(schema.statusSubscriber).where(eq(schema.statusSubscriber.statusPageId, pg.id));
    await repo.addSubscriber({ pageId: pg.id, email: "p@x.test", token: "t1", locale: "zh-CN", monitorIds: [] });
    // still pending: the newest language and choice win, the token stays
    const again = await repo.addSubscriber({ pageId: pg.id, email: "p@x.test", token: "t2", locale: "en", monitorIds: [mid] });
    expect(again).toMatchObject({ locale: "en", token: "t1", confirmed: false, created: false });
    expect((await rows())[0]).toMatchObject({ locale: "en", monitorIds: [mid] });
    // confirmed: left alone
    await db.update(schema.statusSubscriber).set({ confirmedAt: new Date() }).where(eq(schema.statusSubscriber.statusPageId, pg.id));
    const third = await repo.addSubscriber({ pageId: pg.id, email: "p@x.test", token: "t3", locale: "zh-CN", monitorIds: [] });
    expect(third).toMatchObject({ locale: "en", token: "t1", confirmed: true, created: false });
    expect((await rows())[0]).toMatchObject({ locale: "en", monitorIds: [mid] });
  });

  it("closes a deleted monitor's open incident and keeps its incidents off the project's pages", async () => {
    const pr = (await db.insert(schema.project).values({ organizationId: orgId, name: "E" }).returning())[0];
    const pg = (await repo.createStatusPage(orgId, pr.id, { slug: `e${crypto.randomUUID().slice(0, 8)}`, title: "E" }))!;
    const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pr.id, name: "gone", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
    const open = await repo.createIncident({ organizationId: orgId, monitorId: m.id, projectId: pr.id, title: "auto-open", auto: true });
    await repo.createIncident({ organizationId: orgId, projectId: pr.id, title: "by-hand", auto: false });
    const [kept] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pr.id, name: "kept", type: "tcp", target: "127.0.0.1:2", intervalSec: 60 }).returning();
    const other = await repo.createIncident({ organizationId: orgId, monitorId: kept.id, projectId: pr.id, title: "still-open", auto: true });
    // another workspace cannot delete it, and nothing is closed then
    await repo.deleteMonitor(crypto.randomUUID(), m.id, null);
    expect((await db.select().from(schema.incident).where(eq(schema.incident.id, open.id)))[0].resolvedAt).toBeNull();
    await repo.deleteMonitor(orgId, m.id, null);

    const [row] = await db.select().from(schema.incident).where(eq(schema.incident.id, open.id));
    expect(row).toMatchObject({ monitorId: null, status: "resolved" });
    expect(row.resolvedAt).not.toBeNull();
    expect((await db.select().from(schema.incidentUpdate).where(eq(schema.incidentUpdate.incidentId, open.id))).map((u) => [u.status, u.body])).toContainEqual(["resolved", "The monitor was deleted."]);
    expect((await db.select().from(schema.incident).where(eq(schema.incident.id, other.id)))[0].resolvedAt).toBeNull();
    expect((await repo.pageIncidents(pg, { limit: 10 })).map((i) => i.title)).toEqual(["by-hand"]);
  });

  it("gives 7-, 30- and 90-day uptime from daily history and finds the incidents open on a day", async () => {
    const pr = (await db.insert(schema.project).values({ organizationId: orgId, name: "D" }).returning())[0];
    const pg = (await repo.createStatusPage(orgId, pr.id, { slug: `d${crypto.randomUUID().slice(0, 8)}`, title: "D" }))!;
    const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pr.id, name: "ranged", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
    await db.insert(schema.statusPageComponent).values({ statusPageId: pg.id, monitorId: m.id });
    const ago = (d: number) => new Date(Date.now() - d * 864e5);
    // all fine this week, a bad day 20 days ago, a worse one 60 days ago
    await db.insert(schema.checkRollup).values([
      { monitorId: m.id, bucket: ago(1), total: 100, ok: 100 },
      { monitorId: m.id, bucket: ago(20), total: 100, ok: 50 },
      { monitorId: m.id, bucket: ago(60), total: 100, ok: 0 },
    ] as never);
    const [c] = (await repo.statusBoard(pg)).components;
    expect(c).toMatchObject({ uptime7d: 100, uptime30d: 75, uptime90d: 50 });

    await db.insert(schema.incident).values([
      { organizationId: orgId, monitorId: m.id, projectId: pr.id, title: "that-day", startedAt: ago(20.5), resolvedAt: ago(20.4) },
      { organizationId: orgId, monitorId: m.id, projectId: pr.id, title: "still-open", startedAt: ago(25) },
      { organizationId: orgId, monitorId: m.id, projectId: pr.id, title: "earlier", startedAt: ago(30), resolvedAt: ago(29) },
    ] as never);
    const day = ago(20.5);
    const from = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
    const open = await repo.pageIncidents(pg, { limit: 10, overlapping: { from, to: new Date(from.getTime() + 864e5) } });
    expect(open.map((i) => i.title).sort()).toEqual(["still-open", "that-day"]);
  });
});

describe.skipIf(!url)("maintenance windows and status pages", () => {
  const orgId = `test-org-${crypto.randomUUID()}`;
  const hour = 3600_000;
  beforeAll(async () => {
    await db.insert(schema.organization).values({ id: orgId, name: "Test", slug: orgId, createdAt: new Date() });
  });
  afterAll(async () => {
    await db.delete(schema.organization).where(eq(schema.organization.id, orgId));
  });

  it("shows a page only the maintenance of its own project", async () => {
    const [oldest] = await db.insert(schema.project).values({ organizationId: orgId, name: "Old", createdAt: new Date(Date.now() - 5000) }).returning();
    const [newer] = await db.insert(schema.project).values({ organizationId: orgId, name: "New" }).returning();
    const created = (await repo.createStatusPage(orgId, oldest.id, { slug: `m${crypto.randomUUID().slice(0, 8)}`, title: "M" }))!;
    await repo.updateStatusPage(orgId, created.id, null, { maintenanceReminderHours: 24 });
    const win = (projectId: string, name: string) =>
      db.insert(schema.maintenanceWindow).values({ organizationId: orgId, projectId, name, startsAt: new Date(Date.now() + 2 * hour), endsAt: new Date(Date.now() + 3 * hour), monitorIds: [] });
    await win(oldest.id, "oldest");
    await win(newer.id, "newer");
    expect((await repo.pageMaintenance(created, { limit: 10 })).map((w) => w.name)).toEqual(["oldest"]);
    // the reminders agree
    await db.insert(schema.statusSubscriber).values({ statusPageId: created.id, email: "m@x.test", token: crypto.randomUUID(), confirmedAt: new Date() });
    const names = (await repo.claimMaintenanceReminders(100)).filter((x) => x.page.id === created.id).map((x) => x.window.name);
    expect(names).toEqual(["oldest"]);
  });

  it("does not let windows nobody follows use up the claim limit", async () => {
    const [pr] = await db.insert(schema.project).values({ organizationId: orgId, name: "Starve" }).returning();
    const mk = async (title: string) => {
      const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pr.id, name: title, type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
      const p = (await repo.createStatusPage(orgId, pr.id, { slug: `x${crypto.randomUUID().slice(0, 8)}`, title }))!;
      await repo.updateStatusPage(orgId, p.id, null, { maintenanceReminderHours: 24 });
      await db.insert(schema.statusPageComponent).values({ statusPageId: p.id, monitorId: m.id });
      return { p, m };
    };
    const quiet = await mk("quiet");
    const busy = await mk("busy");
    // the quiet page's only subscriber follows a component the windows do not touch
    const [elsewhere] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId: pr.id, name: "else", type: "tcp", target: "127.0.0.1:1", intervalSec: 60 }).returning();
    await db.insert(schema.statusPageComponent).values({ statusPageId: quiet.p.id, monitorId: elsewhere.id });
    await db.insert(schema.statusSubscriber).values({ statusPageId: quiet.p.id, email: "q@x.test", token: crypto.randomUUID(), confirmedAt: new Date(), monitorIds: [elsewhere.id] });
    await db.insert(schema.statusSubscriber).values({ statusPageId: busy.p.id, email: "b@x.test", token: crypto.randomUUID(), confirmedAt: new Date() });
    const at = (n: number) => ({ startsAt: new Date(Date.now() + n * 60_000), endsAt: new Date(Date.now() + n * 60_000 + hour) });
    // the quiet page's window is earlier than the busy one
    await db.insert(schema.maintenanceWindow).values({ organizationId: orgId, projectId: pr.id, name: "for-quiet", monitorIds: [quiet.m.id], ...at(60) });
    await db.insert(schema.maintenanceWindow).values({ organizationId: orgId, projectId: pr.id, name: "for-busy", monitorIds: [busy.m.id], ...at(120) });
    const got = (await repo.claimMaintenanceReminders(100)).filter((x) => x.page.id === quiet.p.id || x.page.id === busy.p.id);
    expect(got.map((x) => x.window.name)).toEqual(["for-busy"]);
    expect(await db.select().from(schema.maintenanceReminder).where(eq(schema.maintenanceReminder.statusPageId, quiet.p.id))).toHaveLength(0);
  });
});

// The "All projects" view: lists over several projects of one workspace, never another's.
describe.skipIf(!url)("lists across projects", () => {
  const orgId = `test-org-${crypto.randomUUID()}`;
  const otherOrg = `test-org-${crypto.randomUUID()}`;
  let a: string;
  let b: string;
  let foreign: string;

  beforeAll(async () => {
    await db.insert(schema.organization).values([
      { id: orgId, name: "Test", slug: orgId, createdAt: new Date() },
      { id: otherOrg, name: "Other", slug: otherOrg, createdAt: new Date() },
    ]);
    [{ id: a }] = await db.insert(schema.project).values({ organizationId: orgId, name: "A" }).returning({ id: schema.project.id });
    [{ id: b }] = await db.insert(schema.project).values({ organizationId: orgId, name: "B" }).returning({ id: schema.project.id });
    [{ id: foreign }] = await db.insert(schema.project).values({ organizationId: otherOrg, name: "F" }).returning({ id: schema.project.id });
  });
  afterAll(async () => {
    await db.delete(schema.organization).where(eq(schema.organization.id, orgId));
    await db.delete(schema.organization).where(eq(schema.organization.id, otherOrg));
  });

  const mon = async (org: string, project: string, name: string, status: "up" | "down" = "up") =>
    (await db.insert(schema.monitor).values({ organizationId: org, projectId: project, name, type: "tcp" as const, target: "127.0.0.1:1", intervalSec: 60, status }).returning())[0];

  it("lists the monitors of several projects, and an empty list of none", async () => {
    await mon(orgId, a, "in-a");
    await mon(orgId, b, "in-b", "down");
    await mon(otherOrg, foreign, "elsewhere");
    expect((await repo.listMonitors(orgId, a)).map((m) => m.name)).toEqual(["in-a"]);
    expect((await repo.listMonitors(orgId, [a, b])).map((m) => [m.name, m.projectId])).toEqual([["in-a", a], ["in-b", b]]);
    expect(await repo.listMonitors(orgId, [])).toEqual([]);
    // a project of another workspace yields nothing, even when asked for by id
    expect(await repo.listMonitors(orgId, [foreign])).toEqual([]);
    expect((await repo.listMonitors(orgId, [a, foreign])).map((m) => m.name)).toEqual(["in-a"]);
  });

  it("lists incidents of several projects with their project, newest first", async () => {
    const ma = await mon(orgId, a, "ia");
    const mb = await mon(orgId, b, "ib");
    const ia = await repo.createIncident({ organizationId: orgId, monitorId: ma.id, projectId: a, title: "ia" });
    const ib = await repo.createIncident({ organizationId: orgId, monitorId: mb.id, projectId: b, title: "ib" });
    const orphan = await repo.createIncident({ organizationId: orgId, projectId: b, title: "no-monitor" });
    const other = await repo.createIncident({ organizationId: otherOrg, projectId: foreign, title: "theirs" });
    const ids = (await repo.listIncidents(orgId, [a, b])).map((i) => i.id);
    expect(ids).toEqual(expect.arrayContaining([ia.id, ib.id, orphan.id]));
    expect(ids).not.toContain(other.id);
    expect((await repo.listIncidents(orgId, [a])).map((i) => i.id)).toEqual([ia.id]);
    expect(await repo.listIncidents(orgId, [])).toEqual([]);
    expect(await repo.listIncidents(orgId, [foreign])).toEqual([]);
  });

  it("counts monitors, monitors down and open incidents per project, within the scope", async () => {
    const r = await repo.projectOverview(orgId, null);
    expect(r.map((p) => p.id)).toEqual([a, b]);
    const byId = Object.fromEntries(r.map((p) => [p.id, p]));
    expect(byId[a]).toMatchObject({ name: "A", monitors: 2, down: 0, openIncidents: 1 });
    expect(byId[b]).toMatchObject({ name: "B", monitors: 2, down: 1, openIncidents: 2 });
    expect((await repo.projectOverview(orgId, [b])).map((p) => p.id)).toEqual([b]);
    expect(await repo.projectOverview(orgId, [foreign])).toEqual([]);
    // resolved incidents do not count
    const [inc] = await repo.listIncidents(orgId, [a]);
    await repo.resolveIncident(inc.id, "ok");
    expect((await repo.projectOverview(orgId, [a]))[0].openIncidents).toBe(0);
  });

  it("lists open incidents older than the newest 100 after them", async () => {
    const [{ id: c }] = await db.insert(schema.project).values({ organizationId: orgId, name: "C" }).returning({ id: schema.project.id });
    const m = await mon(orgId, c, "many");
    const now = Date.now();
    const [old] = await db.insert(schema.incident).values({ organizationId: orgId, monitorId: m.id, projectId: c, title: "still open", startedAt: new Date(now - 86_400_000) }).returning();
    await db.insert(schema.incident).values(
      Array.from({ length: 100 }, (_, k) => ({ organizationId: orgId, monitorId: m.id, projectId: c, title: `r${k}`, startedAt: new Date(now - k * 1000), resolvedAt: new Date(now) })),
    );
    const list = await repo.listIncidents(orgId, [c]);
    expect(list).toHaveLength(101);
    expect(list.at(-1)?.id).toBe(old.id);
    expect(new Set(list.map((i) => i.id)).size).toBe(101);
    // once it is resolved it falls outside the newest 100 like any other
    await db.update(schema.incident).set({ resolvedAt: new Date() }).where(eq(schema.incident.id, old.id));
    expect(await repo.listIncidents(orgId, [c])).toHaveLength(100);
  });

  it("lists the status pages of several projects, never another workspace's", async () => {
    const pa = (await repo.createStatusPage(orgId, a, { slug: `pa${crypto.randomUUID().slice(0, 8)}`, title: "PA" }))!;
    const pb = (await repo.createStatusPage(orgId, b, { slug: `pb${crypto.randomUUID().slice(0, 8)}`, title: "PB" }))!;
    await repo.createStatusPage(otherOrg, foreign, { slug: `pf${crypto.randomUUID().slice(0, 8)}`, title: "PF" });
    expect((await repo.listStatusPages(orgId, [a, b, foreign])).map((p) => p.id).sort()).toEqual([pa.id, pb.id].sort());
    expect((await repo.listStatusPages(orgId, a)).map((p) => p.id)).toEqual([pa.id]);
    expect(await repo.listStatusPages(orgId, [])).toEqual([]);
  });

  it("gives each monitor the share of passed checks in each of the last 24 hours", async () => {
    const [{ id: h }] = await db.insert(schema.project).values({ organizationId: orgId, name: "H" }).returning({ id: schema.project.id });
    const m = await mon(orgId, h, "hourly");
    const hour = Math.floor(Date.now() / 36e5) * 36e5;
    await db.insert(schema.checkRollup).values([
      { monitorId: m.id, bucket: new Date(hour), total: 4, ok: 3 },
      { monitorId: m.id, bucket: new Date(hour - 2 * 36e5), total: 10, ok: 10 },
      { monitorId: m.id, bucket: new Date(hour - 30 * 36e5), total: 5, ok: 0 },
    ]);
    const [row] = await repo.listMonitors(orgId, [h]);
    expect(row.hourly).toHaveLength(24);
    expect(row.hourly[23]).toBe(0.75);
    expect(row.hourly[21]).toBe(1);
    expect(row.hourly.filter((v) => v !== null)).toHaveLength(2);
  });
});


describe.skipIf(!url)("atomic recovery progress", () => {
  const orgId = `recovery-progress-${crypto.randomUUID()}`;
  let projectId: string;
  beforeAll(async () => {
    await db.insert(schema.organization).values({ id: orgId, name: "Recovery", slug: orgId, createdAt: new Date() });
    projectId = (await db.insert(schema.project).values({ organizationId: orgId, name: "Default" }).returning({ id: schema.project.id }))[0].id;
  });
  afterAll(async () => { if (url) await db.delete(schema.organization).where(eq(schema.organization.id, orgId)); });

  it("counts concurrent successes once each and respects intervening failures despite stale snapshots", async () => {
    const [m] = await db.insert(schema.monitor).values({ organizationId: orgId, projectId, name: "Service", target: "https://example.com", status: "down", recoveryThreshold: 3 }).returning();
    const results = await Promise.all([repo.recordRecoveryProgress(m, true), repo.recordRecoveryProgress(m, true)]);
    expect(results.map((r) => r!.successes).sort()).toEqual([1, 2]);
    expect(await repo.recordRecoveryProgress(m, false)).toEqual({ successes: 0, ready: false });
    expect(await repo.recordRecoveryProgress({ ...m, consecutiveSuccesses: 2 }, true)).toEqual({ successes: 1, ready: false });
    const noOp = await repo.updateMonitor(orgId, m.id, null, { paused: false, status: "pending", nextCheckAt: new Date() });
    expect(noOp).toMatchObject({ consecutiveSuccesses: 1, status: "down" });
    const incident = await repo.openAutoIncident({ organizationId: orgId, monitorId: m.id, title: "Down", auto: true }, { status: "investigating", body: "Failed" });
    expect(incident).not.toBeNull();
    await repo.recordRecoveryProgress(m, true);
    expect(await repo.recordRecoveryProgress(m, true)).toMatchObject({ ready: true });
    await repo.recordRecoveryProgress(m, false);
    expect(await repo.completeRecovery(m, "up", 0)).toBeNull();
    expect((await repo.openIncidents(m.id, false)).map((i) => i.id)).toContain(incident!.id);
    expect((await repo.getMonitor(orgId, m.id, null))?.status).toBe("down");
    await repo.updateMonitor(orgId, m.id, null, { recoveryThreshold: 1 });
    expect(await repo.recordRecoveryProgress(m, true)).toEqual({ successes: 1, ready: true });
    const committed = await Promise.all([repo.completeRecovery(m, "up", 0), repo.completeRecovery(m, "up", 0)]);
    expect(committed.filter((r) => r !== null)).toHaveLength(1);
    expect(committed.flatMap((r) => r ?? []).map((i) => i.id)).toEqual([incident!.id]);
    expect((await repo.getMonitor(orgId, m.id, null))?.status).toBe("up");
    await repo.updateMonitor(orgId, m.id, null, { paused: true });
    expect(await repo.recordRecoveryProgress(m, true)).toBeNull();
    expect((await repo.getMonitor(orgId, m.id, null))?.consecutiveSuccesses).toBe(0);
  });
});

describe.skipIf(!url)("marking an incident as a false alarm", () => {
  const orgId = `test-org-${crypto.randomUUID()}`;
  const otherOrg = `${orgId}-other`;
  let projectId: string;
  const userId = `user-${crypto.randomUUID()}`;
  // a past hour, so every result below lands in one rollup bucket and none is "now"
  const hour = new Date(Math.floor((Date.now() - 6 * 36e5) / 36e5) * 36e5);
  const at = (min: number) => new Date(hour.getTime() + min * 6e4);

  beforeAll(async () => {
    await db.insert(schema.organization).values({ id: orgId, name: "Test", slug: orgId, createdAt: new Date() });
    await db.insert(schema.user).values({ id: userId, name: "Tester", email: `${userId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    [{ id: projectId }] = await db.insert(schema.project).values({ organizationId: orgId, name: "A" }).returning({ id: schema.project.id });
  });
  afterAll(async () => {
    await db.delete(schema.organization).where(eq(schema.organization.id, orgId));
    await db.delete(schema.user).where(eq(schema.user.id, userId));
  });

  const monitorWith = async (minRegionsFailing = 0) =>
    (await db.insert(schema.monitor).values({ organizationId: orgId, projectId, name: "m", type: "tcp" as const, target: "127.0.0.1:1", intervalSec: 60, minRegionsFailing }).returning())[0];
  /** One run per entry: its minute and the verdict of each region. The rollup counts a run once, by the verdict `ok`. */
  const seed = async (monitorId: string, runs: { min: number; regions: boolean[]; ok: boolean }[]) => {
    for (const r of runs) {
      await db.insert(schema.checkResult).values(r.regions.map((ok, i) => ({ monitorId, region: `r${i}`, ok, checkedAt: at(r.min) })));
    }
    await db.insert(schema.checkRollup).values({ monitorId, bucket: hour, total: runs.length, ok: runs.filter((r) => r.ok).length });
  };
  const state = async (monitorId: string) => {
    const [roll] = await db.select().from(schema.checkRollup).where(eq(schema.checkRollup.monitorId, monitorId));
    const raw = await db.select().from(schema.checkResult).where(eq(schema.checkResult.monitorId, monitorId)).orderBy(schema.checkResult.checkedAt, schema.checkResult.region);
    return { total: roll.total, ok: roll.ok, raw: raw.map((r) => [(r.checkedAt.getTime() - hour.getTime()) / 6e4, r.region, r.ok]) };
  };
  const resolvedIncident = async (monitorId: string | null, startMin: number, endMin: number) => {
    const inc = await repo.createIncident({ organizationId: orgId, projectId, monitorId, title: "429", auto: true });
    await db.update(schema.incident).set({ startedAt: at(startMin), resolvedAt: at(endMin), status: "resolved" }).where(eq(schema.incident.id, inc.id));
    return inc;
  };

  it("counts the incident's failed runs as healthy, leaves earlier failures alone, and can be undone", async () => {
    const m = await monitorWith();
    await seed(m.id, [
      { min: 1, regions: [false], ok: false }, // before the last healthy run: not part of this incident
      { min: 5, regions: [true], ok: true },
      { min: 10, regions: [false], ok: false }, // the failures that led to the incident
      { min: 11, regions: [false], ok: false },
      { min: 12, regions: [false], ok: false },
      { min: 20, regions: [true], ok: true },
    ]);
    const inc = await resolvedIncident(m.id, 11, 19);

    const r = await repo.markIncidentFalseAlarm(orgId, inc.id, userId, "rate limited, not down");
    expect(r).toMatchObject({ ok: true, checks: 3, incident: { falseAlarmReason: "rate limited, not down" } });
    expect(r.ok && r.incident.falseAlarmAt).toBeInstanceOf(Date);
    expect(await state(m.id)).toEqual({
      total: 6, ok: 5,
      raw: [[1, "r0", false], [5, "r0", true], [10, "r0", true], [11, "r0", true], [12, "r0", true], [20, "r0", true]],
    });

    const undone = await repo.clearIncidentFalseAlarm(orgId, inc.id);
    expect(undone).toMatchObject({ ok: true, checks: 3, incident: { falseAlarmAt: null, falseAlarmReason: null } });
    expect(await state(m.id)).toEqual({
      total: 6, ok: 2,
      raw: [[1, "r0", false], [5, "r0", true], [10, "r0", false], [11, "r0", false], [12, "r0", false], [20, "r0", true]],
    });
  });

  it("judges a multi-region run the way the monitor does", async () => {
    const m = await monitorWith(); // a strict majority of the answering regions
    await seed(m.id, [
      { min: 5, regions: [true, true, true], ok: true },
      { min: 10, regions: [true, false, false], ok: false }, // 2 of 3: the run failed
      { min: 11, regions: [true, true, false], ok: true }, // 1 of 3: the run was healthy and stays as recorded
      { min: 20, regions: [true, true, true], ok: true },
    ]);
    const inc = await resolvedIncident(m.id, 10, 19);
    expect(await repo.markIncidentFalseAlarm(orgId, inc.id, userId, "regional blip")).toMatchObject({ ok: true, checks: 1 });
    const s = await state(m.id);
    expect(s.ok).toBe(4);
    expect(s.raw.filter(([min]) => min === 10).map((r) => r[2])).toEqual([true, true, true]);
    expect(s.raw.filter(([min]) => min === 11).map((r) => r[2])).toEqual([true, true, false]);
  });

  it("uses the configured number of failing regions", async () => {
    const m = await monitorWith(1); // one failing region is enough to fail a run
    await seed(m.id, [
      { min: 5, regions: [true, true], ok: true },
      { min: 11, regions: [true, false], ok: false },
      { min: 20, regions: [true, true], ok: true },
    ]);
    const inc = await resolvedIncident(m.id, 11, 19);
    expect(await repo.markIncidentFalseAlarm(orgId, inc.id, userId, "x")).toMatchObject({ ok: true, checks: 1 });
    expect((await state(m.id)).ok).toBe(3);
  });

  it("refuses an open incident, one without a monitor, a second mark and another workspace's incident", async () => {
    const m = await monitorWith();
    const open = await repo.createIncident({ organizationId: orgId, projectId, monitorId: m.id, title: "open", auto: false });
    expect(await repo.markIncidentFalseAlarm(orgId, open.id, userId, "x")).toEqual({ ok: false, error: "open" });
    const manual = await resolvedIncident(null, 11, 19);
    expect(await repo.markIncidentFalseAlarm(orgId, manual.id, userId, "x")).toEqual({ ok: false, error: "no_monitor" });
    const done = await resolvedIncident(m.id, 11, 19);
    expect(await repo.clearIncidentFalseAlarm(orgId, done.id)).toEqual({ ok: false, error: "not_marked" });
    expect(await repo.markIncidentFalseAlarm(otherOrg, done.id, userId, "x")).toEqual({ ok: false, error: "not_found" });
    expect(await repo.markIncidentFalseAlarm(orgId, done.id, userId, "x")).toMatchObject({ ok: true, checks: 0 });
    expect(await repo.markIncidentFalseAlarm(orgId, done.id, userId, "x")).toEqual({ ok: false, error: "already" });
  });

  it("keeps a false alarm off the status page and out of the monthly report", async () => {
    const m = await monitorWith();
    const [page] = await db.insert(schema.statusPage).values({ organizationId: orgId, projectId, slug: `p${crypto.randomUUID().slice(0, 8)}`, title: "T" }).returning();
    await db.insert(schema.statusPageComponent).values({ statusPageId: page.id, monitorId: m.id });
    const inc = await resolvedIncident(m.id, 11, 19);
    const titles = async () => (await repo.pageIncidents(page as never, { limit: 10 })).map((i) => i.id);
    expect(await titles()).toContain(inc.id);
    await repo.markIncidentFalseAlarm(orgId, inc.id, userId, "x");
    expect(await titles()).not.toContain(inc.id);
    // the team still sees it, flagged
    expect((await repo.listIncidents(orgId, projectId)).find((i) => i.id === inc.id)?.falseAlarmAt).toBeInstanceOf(Date);
    await repo.clearIncidentFalseAlarm(orgId, inc.id);
    expect(await titles()).toContain(inc.id);
  });
});

describe.skipIf(!url)("default email channel", () => {
  const made: { users: string[]; orgs: string[] } = { users: [], orgs: [] };
  afterAll(async () => {
    for (const id of made.orgs) await db.delete(schema.organization).where(eq(schema.organization.id, id));
    for (const id of made.users) await db.delete(schema.user).where(eq(schema.user.id, id));
  });
  const person = async (verified: boolean) => {
    const id = `u-${crypto.randomUUID()}`;
    made.users.push(id);
    await db.insert(schema.user).values({ id, name: "T", email: `${id}@example.test`, emailVerified: verified });
    return { id, email: `${id}@example.test` };
  };
  const workspace = async (ownerId: string) => {
    const id = `o-${crypto.randomUUID()}`;
    made.orgs.push(id);
    await repo.createPersonalWorkspace({ id, name: "W", slug: id, ownerId });
    return id;
  };
  const channels = (orgId: string) => db.select().from(schema.alertChannel).where(eq(schema.alertChannel.organizationId, orgId));

  it("rolls back a personal workspace when membership creation fails", async () => {
    const id = `o-${crypto.randomUUID()}`;
    await expect(repo.createPersonalWorkspace({ id, name: "W", slug: id, ownerId: `missing-${crypto.randomUUID()}` })).rejects.toThrow();
    expect(await db.select().from(schema.organization).where(eq(schema.organization.id, id))).toHaveLength(0);
    expect(await db.select().from(schema.member).where(eq(schema.member.organizationId, id))).toHaveLength(0);
    expect(await db.select().from(schema.project).where(eq(schema.project.organizationId, id))).toHaveLength(0);
  });

  it("gives a verified owner's new workspace a workspace-wide email channel to their address", async () => {
    const u = await person(true);
    const org = await workspace(u.id);
    const list = await channels(org);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ type: "email", name: "Email", projectId: null, enabled: true, autoEnable: true, config: { to: u.email } });
  });

  it("waits for an unverified owner, then adds the channel once, and never twice", async () => {
    const u = await person(false);
    const org = await workspace(u.id);
    expect(await channels(org)).toHaveLength(0);
    await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, u.id));
    expect(await repo.addDefaultEmailChannels({ ownerId: u.id })).toBe(1);
    expect(await repo.addDefaultEmailChannels({ ownerId: u.id })).toBe(0);
    expect(await channels(org)).toHaveLength(1);
  });

  it("leaves a workspace that already has any channel alone, and ignores members who are not owners", async () => {
    const owner = await person(true);
    const org = await workspace(owner.id);
    await db.delete(schema.alertChannel).where(eq(schema.alertChannel.organizationId, org));
    await repo.createChannel(org, null, { type: "webhook", name: "Hook", config: { url: "https://example.com/h" }, enabled: true });
    const guest = await person(true);
    await db.insert(schema.member).values({ id: crypto.randomUUID(), organizationId: org, userId: guest.id, role: "member", createdAt: new Date() });
    expect(await repo.addDefaultEmailChannels({ orgId: org })).toBe(0);
    expect(await repo.addDefaultEmailChannels({ ownerId: guest.id })).toBe(0);
    expect((await channels(org)).map((c) => c.type)).toEqual(["webhook"]);
  });
});

describe.skipIf(!url)("monitor caps and idempotency claims", () => {
  const orgId = `cap-org-${crypto.randomUUID()}`;
  let projectId = "";

  beforeAll(async () => {
    const [org] = await db.insert(schema.organization).values({ id: orgId, name: "Cap", slug: orgId, createdAt: new Date() }).returning({ id: schema.organization.id });
    expect(org.id).toBe(orgId);
    const [project] = await db.insert(schema.project).values({ organizationId: orgId, name: "P" }).returning({ id: schema.project.id });
    projectId = project.id;
  });
  afterAll(async () => {
    await db.delete(schema.organization).where(eq(schema.organization.id, orgId));
  });

  const input = (name: string): NewMonitor => ({
    name, type: "tcp", target: "127.0.0.1:1", method: "GET", mcpConfig: null, requestBody: null, domainExpiryWarnDays: 30,
    expectedStatus: 200, acceptedStatuses: null, intervalSec: 60, timeoutMs: 10000, failureThreshold: 3, recoveryThreshold: 1,
    regions: ["auto"], dnsRecordType: "A", dnsExpectedValue: null, dnsMatchMode: "exact", graceSec: 0, channelIds: [], tags: [],
    slowThresholdMs: 1500, slowAlertAfter: 0, dependsOnMonitorId: null, minRegionsFailing: 0,
    keyword: null, keywordMode: "contains", expectedLocation: null, jsonAssertions: [], apiFlow: null, headers: {}, wsMessage: null,
  });

  it("admits only up to the cap when creates race", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => repo.createMonitorWithinCap(orgId, projectId, input(`race${i}`), 2)));
    const created = results.filter((r) => !("limit" in r));
    const refused = results.filter((r) => "limit" in r);
    expect(created).toHaveLength(2);
    expect(refused).toHaveLength(4);
    for (const r of refused) expect(r).toMatchObject({ limit: { active: 2, max: 2 } });
    expect(await repo.activeMonitorCount(orgId)).toBe(2);
  });

  it("refuses a resume that would pass the cap, and allows it once a slot frees", async () => {
    const monitors = await repo.listMonitors(orgId, projectId);
    const [paused] = monitors;
    expect(paused).toBeDefined();
    await repo.updateMonitor(orgId, paused.id, null, { paused: true, status: "paused" });
    expect(await repo.activeMonitorCount(orgId)).toBe(1);

    const refused = await repo.updateMonitorWithinCap(orgId, paused.id, null, { paused: false, status: "pending" }, 1);
    expect(refused).toMatchObject({ limit: { active: 1, max: 1 } });
    expect((await repo.getMonitor(orgId, paused.id, null))?.status).toBe("paused");

    await repo.deleteMonitor(orgId, monitors[1].id, null);
    const resumed = await repo.updateMonitorWithinCap(orgId, paused.id, null, { paused: false, status: "pending" }, 1);
    expect(resumed).toMatchObject({ id: paused.id, paused: false });
    expect(await repo.activeMonitorCount(orgId)).toBe(1);
  });

  it("claims, completes, replays, and releases idempotency keys", async () => {
    const claim = { scope: "session:user-1", organizationId: orgId, method: "POST", path: "/api/monitors", key: `k-${crypto.randomUUID()}`, requestHash: "hash-a" };
    const first = await repo.claimIdempotencyKey(claim);
    expect(first).toMatchObject({ claimed: true });
    if (!first.claimed) throw new Error("unreachable");
    const claimId = first.claimId;
    expect(claimId).toBeTruthy();

    const concurrent = await repo.claimIdempotencyKey(claim);
    expect(concurrent).toMatchObject({ claimed: false, record: { state: "in_progress", requestHash: "hash-a" } });

    await repo.completeIdempotencyKey(claim, claimId, { status: 201, body: '{"id":"m1"}', contentType: "application/json" });
    expect(await repo.claimIdempotencyKey(claim)).toMatchObject({
      claimed: false,
      record: { state: "completed", requestHash: "hash-a", responseStatus: 201, responseBody: '{"id":"m1"}' },
    });

    // releasing a completed claim changes nothing; a released in-progress claim can be claimed again
    await repo.releaseIdempotencyKey(claim, claimId);
    expect(await repo.claimIdempotencyKey(claim)).toMatchObject({ claimed: false, record: { state: "completed" } });

    const other = { ...claim, key: `${claim.key}-released` };
    const released = await repo.claimIdempotencyKey(other);
    expect(released).toMatchObject({ claimed: true });
    if (!released.claimed) throw new Error("unreachable");
    await repo.releaseIdempotencyKey(other, released.claimId);
    expect(await repo.claimIdempotencyKey(other)).toMatchObject({ claimed: true });

    // completing with a claim id that is not the owner's touches nothing
    const stray = { ...claim, key: `${claim.key}-stray` };
    const strayClaim = await repo.claimIdempotencyKey(stray);
    if (!strayClaim.claimed) throw new Error("unreachable");
    await repo.completeIdempotencyKey(stray, crypto.randomUUID(), { status: 500, body: "nope", contentType: null });
    expect(await repo.claimIdempotencyKey(stray)).toMatchObject({ claimed: false, record: { state: "in_progress", requestHash: "hash-a" } });

    // the same key and scope with a different request is distinguishable by its hash
    const clash = await repo.claimIdempotencyKey({ ...claim, requestHash: "hash-b" });
    expect(clash).toMatchObject({ claimed: false, record: { requestHash: "hash-a" } });
  });
});
