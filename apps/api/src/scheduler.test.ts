import type { Monitor, Repo } from "@openuptime/repo";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureProbes } from "./probes";
import { resetSelfCheck } from "@openuptime/kit/selfcheck";
import { unmetered, type Entitlements } from "./entitlements";
import { MESSAGE_SIZE, checkOne, diagnosticsOf, resolveIncident, nextAfter, oneAtATime, processCheckMessage, runDueChecks, slotOf, type CheckMessage } from "./scheduler";
import { setPingRunner } from "./ping";

describe("runDueChecks", () => {
  it("packs due monitors into queue messages, each monitor exactly once", async () => {
    const due = Array.from({ length: 130 }, () => ({ id: crypto.randomUUID(), nextCheckAt: new Date("2026-10-23T12:00:00Z"), runGeneration: 7 }) as Monitor);
    let first = true;
    const repo = {
      // one lease round returns everything, the next is empty
      claimDue: async () => (first ? ((first = false), due) : []),
      claimRetries: async () => [],
      sweepStuckDeliveries: async () => 0,
      claimReminders: async () => [],
      claimEscalations: async () => [],
      purgeExpired: async () => {},
      claimPeriodicWork: async () => false,
    } as unknown as Repo;
    const sent: { body: CheckMessage; delaySeconds?: number }[] = [];
    const n = await runDueChecks(repo, { sendBatch: async (m) => void sent.push(...m) });
    expect(n).toBe(130);
    const ids = sent.flatMap((m) => m.body.ids);
    expect(ids).toHaveLength(130);
    expect(new Set(ids)).toEqual(new Set(due.map((m) => m.id)));
    expect(sent.every((m) => m.body.ids.length <= MESSAGE_SIZE)).toBe(true);
    expect(sent.every((m) => m.body.generations?.length === m.body.ids.length && m.body.generations.every((g) => g === 7))).toBe(true);
    // every message only holds monitors of one delay slot
    expect(sent.every((m) => new Set(m.body.ids.map(slotOf)).size === 1)).toBe(true);
  });
});

describe("housekeeping", () => {
  /** A repo with nothing due to check, recording which housekeeping claims the tick made. */
  function idleRepo(pending: (() => Promise<{ mcpAlerts: boolean; deliveries: boolean; followUps: boolean; inventories?: boolean }>) | undefined) {
    const called: string[] = [];
    const record = <T,>(name: string, value: T) => async () => (called.push(name), value);
    const repo = {
      claimDue: async () => [],
      pendingHousekeeping: pending,
      claimMcpAlerts: record("mcp", []),
      sweepStuckDeliveries: record("sweep", 0),
      claimRetries: record("retry", []),
      claimReminders: record("reminders", []),
      claimEscalations: record("escalations", []),
      purgeExpired: async () => {},
      claimPeriodicWork: async () => false,
      overdueMonitors: async () => 0,
    } as unknown as Repo;
    return { repo, called };
  }

  it("skips every step when nothing is pending", async () => {
    const { repo, called } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: false }));
    await runDueChecks(repo);
    expect(called).toEqual([]);
  });

  it("runs only the steps that may have work", async () => {
    const { repo, called } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: true }));
    await runDueChecks(repo);
    expect(called).toEqual(["reminders", "escalations"]);
    const deliveries = idleRepo(async () => ({ mcpAlerts: false, deliveries: true, followUps: false }));
    await runDueChecks(deliveries.repo);
    expect(deliveries.called).toEqual(["sweep", "retry"]);
  });

  it("finishes the tick while an inventory refresh beside it is still running, and never runs two", async () => {
    const { repo } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: false, inventories: true }));
    let release: (rows: never[]) => void = () => {};
    const claim = vi.fn(() => new Promise<never[]>((resolve) => { release = resolve; }));
    (repo as unknown as { claimDueInventories: typeof claim }).claimDueInventories = claim;
    const background = oneAtATime();
    await runDueChecks(repo, undefined, unmetered, { background });
    await runDueChecks(repo, undefined, unmetered, { background });
    expect(claim).toHaveBeenCalledTimes(1);
    release([]);
    await vi.waitFor(async () => {
      await runDueChecks(repo, undefined, unmetered, { background });
      expect(claim).toHaveBeenCalledTimes(2);
    });
    release([]);
  });

  it("waits for the inventory refresh when the tick is all that keeps the process alive", async () => {
    const { repo } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: false, inventories: true }));
    let finished = false;
    (repo as unknown as { claimDueInventories: () => Promise<never[]> }).claimDueInventories = async () => {
      await new Promise((r) => setTimeout(r, 20));
      finished = true;
      return [];
    };
    await runDueChecks(repo);
    expect(finished).toBe(true);
  });

  it("runs every step when the check is missing or fails", async () => {
    const all = ["mcp", "sweep", "retry", "reminders", "escalations"];
    const missing = idleRepo(undefined);
    await runDueChecks(missing.repo);
    expect(missing.called).toEqual(all);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = idleRepo(async () => { throw new Error("database unavailable"); });
    await runDueChecks(failing.repo);
    expect(failing.called).toEqual(all);
    error.mockRestore();
  });

  it("runs the edition's hourly work before the purge, and keeps going when it fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { repo } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: false }));
      const order: string[] = [];
      let claim = true;
      Object.assign(repo, {
        claimPeriodicWork: async () => claim,
        finishPeriodicWork: async () => {},
        purgeExpired: async () => { order.push("purge"); },
      });
      const entitlements: Entitlements = { ...unmetered, hourly: async () => { order.push("hourly"); throw new Error("retention fit failed"); } };
      await runDueChecks(repo, undefined, entitlements);
      expect(order).toEqual(["hourly", "purge"]);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('"msg":"edition hourly work failed"'));

      // another tick inside the hour finds the lease taken and does neither
      order.length = 0;
      claim = false;
      await runDueChecks(repo, undefined, entitlements);
      expect(order).toEqual([]);
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps the five-minute work when the hourly purge fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { repo } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: false }));
      let stuck = 0;
      Object.assign(repo, {
        purgeExpired: async () => { throw new Error("purge failed"); },
        claimPeriodicWork: async () => true,
        finishPeriodicWork: async () => {},
        overdueMonitors: async () => (stuck++, 0),
      });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      await runDueChecks(repo);
      expect(stuck).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('"msg":"hourly housekeeping failed"'));
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it("ends stuck transactions and reports overdue monitors every five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { repo } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: false }));
      const asked: unknown[] = [];
      Object.assign(repo, {
        overdueMonitors: async (sec: number) => (asked.push(["overdue", sec]), 3),
        endStuckSessions: async (sec: number) => (asked.push(["sessions", sec]), 2),
      });
      vi.setSystemTime(new Date("2026-01-01T00:04:00Z"));
      await runDueChecks(repo);
      expect(asked).toEqual([]);
      vi.setSystemTime(new Date("2026-01-01T00:05:00Z"));
      await runDueChecks(repo);
      expect(asked).toEqual([["overdue", 600], ["sessions", 300]]);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('"ended":2'));
      expect(error).toHaveBeenCalledWith(expect.stringContaining('"overdue":3'));
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    ["is not allowed", async () => null, false],
    ["fails", async () => { throw new Error("db down"); }, true],
  ])("reports overdue monitors when the stuck session check %s", async (_name, endStuckSessions, logged) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { repo } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: false }));
      Object.assign(repo, { overdueMonitors: async () => 3, endStuckSessions });
      vi.setSystemTime(new Date("2026-01-01T00:05:00Z"));
      await runDueChecks(repo);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('"overdue":3'));
      expect(error.mock.calls.some(([line]) => String(line).includes("stuck sessions failed"))).toBe(logged);
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it("drains retry, reminder and escalation backlogs in several batches per tick", async () => {
    const { repo } = idleRepo(async () => ({ mcpAlerts: false, deliveries: true, followUps: true }));
    const monitor = { id: "m", organizationId: "o", projectId: null, name: "API", target: "https://example.com", type: "http", channelIds: [] };
    const incident = { id: "i", organizationId: "o", title: "API is down", startedAt: new Date(), resolvedAt: null, acknowledgedAt: new Date() };
    const retry = (id: string) => ({ delivery: { id, kind: "incident.reminder" }, incident, monitor, channel: { id: "c" } });
    const reminder = (id: string) => ({ incident: { ...incident, id, acknowledgedAt: null }, monitor, project: { reminderEmail: false }, number: 1 });
    const escalation = (id: string) => ({ incident: { ...incident, id, acknowledgedAt: null }, monitor, step: { channelIds: ["c"] }, level: 1 });
    const left = { retry: 2, reminders: 2, escalations: 2 };
    const claims = { retry: 0, reminders: 0, escalations: 0 };
    const batch = <T,>(kind: keyof typeof left, limit: number, make: (id: string) => T) => {
      claims[kind]++;
      if (!left[kind]) return [];
      left[kind]--;
      return Array.from({ length: limit }, (_, i) => make(`${kind}-${left[kind]}-${i}`));
    };
    Object.assign(repo, {
      claimRetries: async (limit: number) => batch("retry", limit, retry),
      claimReminders: async (limit: number) => batch("reminders", limit, reminder),
      claimEscalations: async (limit: number) => batch("escalations", limit, escalation),
      finishDelivery: async () => {},
      channelsToAlert: async () => [],
      channelsByIds: async () => [],
      underMaintenance: async () => false,
      logDeliveries: async () => {},
    });
    await runDueChecks(repo, { sendBatch: async () => {} });
    expect(claims).toEqual({ retry: 3, reminders: 3, escalations: 3 });
  });

  it("leaves a failed purge leased instead of making it due on the next tick", async () => {
    const { repo } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: false }));
    const finished: boolean[] = [];
    Object.assign(repo, {
      claimPeriodicWork: async () => true,
      finishPeriodicWork: async (_key: string, ok: boolean) => void finished.push(ok),
      purgeExpired: async () => { throw new Error("canceling statement due to statement timeout"); },
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runDueChecks(repo);
      expect(finished).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  it("leases the purge on any minute and finishes the lease with its result", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { repo } = idleRepo(async () => ({ mcpAlerts: false, deliveries: false, followUps: false }));
      const calls: string[] = [];
      const finished: boolean[] = [];
      let claim = true;
      let purges = 0;
      Object.assign(repo, {
        claimPeriodicWork: async (key: string, options: unknown) => (calls.push(`${key}:${JSON.stringify(options)}`), claim),
        finishPeriodicWork: async (_key: string, ok: boolean) => void finished.push(ok),
        purgeExpired: async () => void purges++,
      });
      vi.setSystemTime(new Date("2026-01-01T00:37:00Z"));
      await runDueChecks(repo);
      expect(purges).toBe(1);
      expect(finished).toEqual([true]);
      expect(calls[0]).toBe('scheduler:purge-expired:{"windowSec":3600,"leaseSec":600}');
      claim = false;
      await runDueChecks(repo);
      expect(purges).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("queue delivery", () => {
  const at = new Date("2026-01-01T00:01:00.000Z");
  const http = (id: string, over: Partial<Monitor> = {}) => ({ id, organizationId: "o", type: "http", target: "not a url", paused: false, nextCheckAt: at, ...over }) as Monitor;

  /** A repo whose beginRuns remembers tokens like the database does; `ran` collects the monitors that were actually checked. */
  function consumerRepo(monitors: Monitor[]) {
    const seen = new Map<string, number>();
    const ran: string[] = [];
    const repo = {
      monitorsByIds: async (ids: string[]) => monitors.filter((m) => ids.includes(m.id)),
      beginRuns: async (runs: { id: string; token: Date }[]) =>
        runs.filter((r) => seen.get(r.id) !== r.token.getTime()).map((r) => (seen.set(r.id, r.token.getTime()), r.id)),
    } as unknown as Repo;
    return { repo, ran };
  }

  it("bills and checks a redelivered message only once", async () => {
    const { repo } = consumerRepo([http("a"), http("b")]);
    let spent = 0;
    const entitlements: Entitlements = { ...unmetered, spendCredits: async (_w, n) => ((spent += n), n), creditBalance: async () => null };
    const msg: CheckMessage = { ids: ["a", "b"], at: [at.toISOString(), at.toISOString()] };
    await processCheckMessage(repo, msg, entitlements).catch(() => {});
    await processCheckMessage(repo, msg, entitlements).catch(() => {});
    expect(spent).toBe(2);
  });

  it("does not report a heartbeat that was pinged after it was claimed", async () => {
    const claimed = http("h", { type: "heartbeat" });
    const pinged = { ...claimed, nextCheckAt: new Date(at.getTime() + 90_000) };
    const { repo } = consumerRepo([pinged]);
    await processCheckMessage(repo, { ids: ["h"], at: [at.toISOString()] });
    // it was never started, so the run is still unclaimed
    const started = await repo.beginRuns([{ id: "h", token: at }]);
    expect(started).toEqual(["h"]);
  });

  it("hands the monitors back when they could not be queued", async () => {
    const due = Array.from({ length: 3 }, (_, i) => http(`m${i}`));
    let first = true;
    const released: string[] = [];
    const repo = {
      claimDue: async () => (first ? ((first = false), due) : []),
      releaseClaims: async (runs: { id: string }[]) => void released.push(...runs.map((r) => r.id)),
      claimRetries: async () => [],
      sweepStuckDeliveries: async () => 0,
      claimReminders: async () => [],
      claimEscalations: async () => [],
      purgeExpired: async () => {},
      claimPeriodicWork: async () => false,
    } as unknown as Repo;
    const n = await runDueChecks(repo, { sendBatch: async () => { throw new Error("queue down"); } });
    expect(new Set(released)).toEqual(new Set(["m0", "m1", "m2"]));
    expect(n).toBe(0);
  });
});

describe("nextAfter", () => {
  it("adds the grace period for heartbeats only", () => {
    const t = 1_000_000;
    expect(nextAfter({ intervalSec: 60, graceSec: 300, type: "heartbeat" }, t).getTime()).toBe(t + 360_000);
    expect(nextAfter({ intervalSec: 60, graceSec: 300, type: "http" }, t).getTime()).toBe(t + 60_000);
  });
});

/** A tiny in-memory repo: just what one failed heartbeat check touches. */
function fakeRepo(opts: { failCreate?: () => boolean; maintenance?: boolean; monitors?: Monitor[]; reopenable?: boolean; handled?: boolean; reopenedMuted?: boolean; alertedAgoMin?: number; history?: { kind: string; agoMin: number; status?: string }[]; historyFails?: boolean; recent?: boolean; scheduled?: { id: string }[] } = {}) {
  const incidents: { id: string; title: string; auto: boolean; severity: string; resolved: boolean; note?: string | null }[] = [];
  const reopened: string[] = [];
  /** what happened, in order: follow-up clocks set ("schedule") and alert fan-out begun ("alert") */
  const order: string[] = [];
  const states: Record<string, unknown>[] = [];
  const deliveries: { kind: string; createdAt: Date }[] = [];
  const marked: string[] = [];
  const repo = {
    withMonitorResult: async (snapshot: Monitor, apply: (tx: Repo, current: Monitor) => Promise<unknown>) => apply(repo, snapshot),
    underMaintenance: async () => !!opts.maintenance,
    monitorsByIds: async (ids: string[]) => (opts.monitors ?? []).filter((m) => ids.includes(m.id)),
    reopenIncident: async (_id: string, _since: Date, _body: string, note: string) => {
      if (!opts.reopenable) return null;
      reopened.push(note);
      return { id: "old", startedAt: new Date(Date.now() - 3_600_000), resolvedAt: null, title: "API is down" };
    },
    outageHandledByPerson: async () => !!opts.handled,
    recordRecoveryProgress: async (m: Monitor, ok: boolean) => {
      const successes = ok ? Math.min((m.consecutiveSuccesses ?? 0) + 1, m.recoveryThreshold ?? 1) : 0;
      states.push({ consecutiveSuccesses: successes });
      return { successes, ready: successes >= (m.recoveryThreshold ?? 1) };
    },
    completeRecovery: async (m: Monitor, status: "up" | "degraded", consecutiveSlow: number) => {
      const resolved = [];
      for (const inc of await repo.openIncidents(m.id, false)) {
        if (await repo.resolveIncident(inc.id, "Checks are passing again.")) resolved.push({ ...inc, resolvedAt: new Date() });
      }
      await repo.setMonitorState(m.id, { status, consecutiveSlow });
      return resolved;
    },
    recordObservation: async () => true,
    recordCheck: async () => {},
    recordRegionResults: async () => {},
    acceptDomainExpiry: async (_m: Monitor, expiry: unknown) => { states.push({ domainExpiry: expiry }); return true; },
    setMonitorState: async (_id: string, s: Record<string, unknown>) => void states.push(s),
    hasOpenIncident: async (_id: string, slow: boolean) => incidents.some((i) => !i.resolved && (i.auto && i.severity === "minor") === slow),
    openIncidents: async (_id: string, slow: boolean) => incidents.filter((i) => !i.resolved && (i.auto && i.severity === "minor") === slow),
    hadIncidentSince: async () => !!opts.recent,
    resolveIncident: async (id: string) => {
      const i = incidents.find((x) => x.id === id)!;
      if (i.resolved) return false;
      i.resolved = true;
      return true;
    },
    incidentDeliveries: async () => [
      ...(opts.historyFails ? (() => { throw new Error("db down"); })() : []),
      ...(opts.history ?? []).map((h) => ({ kind: h.kind, status: h.status, createdAt: new Date(Date.now() - h.agoMin * 60_000) })),
      ...(opts.reopenedMuted ? [{ kind: "incident.muted", createdAt: new Date() }] : []),
      ...(opts.alertedAgoMin !== undefined ? [{ kind: "incident.opened", createdAt: new Date(Date.now() - opts.alertedAgoMin * 60_000) }] : []),
      ...deliveries,
    ],
    openAutoIncident: async (inc: { title: string; auto?: boolean; severity?: string; evaluationNote?: string | null }) => {
      if (opts.failCreate?.()) throw new Error("db down");
      const row = { id: crypto.randomUUID(), title: inc.title, auto: !!inc.auto, severity: inc.severity ?? "major", resolved: false, note: inc.evaluationNote };
      incidents.push(row);
      return { ...row, startedAt: new Date(), resolvedAt: null };
    },
    channelsToAlert: async () => (order.push("alert"), []),
    queueDeliveries: async () => [],
    scheduleFollowUps: async (inc: { id: string; startedAt: Date }) => void (opts.scheduled?.push({ id: inc.id }), order.push("schedule", `at:${inc.startedAt.getTime() > Date.now() - 60_000}`)),
    subscribersFor: async () => [],
    logDeliveries: async (rows: { kind: string }[]) => void rows.forEach((r) => { marked.push(r.kind); deliveries.push({ kind: r.kind, createdAt: new Date() }); }),
  } as unknown as Repo;
  return { repo, incidents, states, reopened, order, marked };
}

const hb = (over: Partial<Monitor> = {}) =>
  ({ id: "m1", organizationId: "o", projectId: "p", name: "API", type: "heartbeat", target: "", intervalSec: 60, graceSec: 30, status: "up", consecutiveFailures: 0, consecutiveSlow: 0, failureThreshold: 1, slowThresholdMs: 1000, slowAlertAfter: 3, channelIds: [], paused: false, ...over }) as Monitor;

describe("checkOne", () => {
  it("reports whether a check was attempted, so a prober that cannot run it is not charged for", async () => {
    const { repo } = fakeRepo();
    const record = vi.fn(); repo.recordCheck = record;
    expect(await checkOne(repo, hb())).toBe(true);
    expect(record).toHaveBeenCalled();
    // the ping binary is missing here: the check is inconclusive, records nothing, and counts as not attempted
    setPingRunner(async () => ({ code: null, stdout: "", stderr: "", killed: false, missing: true }));
    try {
      const ping = hb({ type: "ping", target: "93.184.216.34", timeoutMs: 2000, regions: ["auto"] });
      expect(await checkOne(repo, ping)).toBe(false);
      expect(record).toHaveBeenCalledTimes(1);
    } finally {
      setPingRunner(null);
    }
  });

  it("drops a fenced observation before recording history or changing incidents", async () => {
    const { repo, states, incidents } = fakeRepo();
    repo.recordObservation = async () => false;
    const record = vi.fn(); repo.recordCheck = record;
    await checkOne(repo, hb());
    expect(record).not.toHaveBeenCalled(); expect(states).toHaveLength(0); expect(incidents).toHaveLength(0);
  });

  it("carries the queue generation rather than a newer generation loaded from the monitor", async () => {
    const due = new Date("2026-10-28T00:00:00Z");
    const m = hb({ runGeneration: 8, nextCheckAt: due });
    const { repo } = fakeRepo({ monitors: [m] });
    repo.beginRuns = async () => [m.id];
    const record = vi.fn(async () => false); repo.recordObservation = record;
    await processCheckMessage(repo, { ids: [m.id], at: [due.toISOString()], generations: [7] });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ runGeneration: 7 }), expect.objectContaining({ ok: false }), { generation: 7 });
  });

  it("keeps the measured snapshot's coverage fence while reading the locked current row", async () => {
    const measured = hb({ coverageRevision: 1 });
    const current = hb({ coverageRevision: 2 });
    const { repo } = fakeRepo();
    repo.withMonitorResult = async (_snapshot, apply) => apply(repo, current);
    const record = vi.fn(async () => false);
    repo.recordObservation = record;
    await checkOne(repo, measured);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ coverageRevision: 1 }), expect.objectContaining({ ok: false }), { generation: undefined });
  });

  it("dispatches notifications only for the committed attempt when a result is replayed", async () => {
    const discarded = fakeRepo();
    const { repo, order } = fakeRepo();
    repo.withMonitorResult = async (snapshot, apply) => {
      await apply(discarded.repo, snapshot);
      return apply(repo, snapshot);
    };
    await checkOne(repo, hb());
    expect(discarded.incidents).toHaveLength(1);
    expect(order.filter(step => step === "alert")).toHaveLength(1);
  });

  it("counts interleaved failures against the locked current monitor, not their stale snapshots", async () => {
    const { repo, states } = fakeRepo();
    const current = hb({ failureThreshold: 3, consecutiveFailures: 0 });
    let chain = Promise.resolve();
    repo.withMonitorResult = async (_snapshot, apply) => {
      const run = chain.then(() => apply(repo, current));
      chain = run.then(() => undefined, () => undefined);
      return run;
    };
    repo.setMonitorState = async (_id, state) => { states.push(state); Object.assign(current, state); };
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    repo.recordCheck = async () => {
      if (first) {
        first = false;
        entered();
        await gate;
      }
    };
    const snapshot = hb({ failureThreshold: 3, consecutiveFailures: 0 });
    const one = checkOne(repo, snapshot);
    await inside;
    const two = checkOne(repo, snapshot);
    release();
    await Promise.all([one, two]);
    expect(current.consecutiveFailures).toBe(2);
  });

  it("opens an outage even while a latency incident is open, and supersedes the latency one", async () => {
    const { repo, incidents } = fakeRepo();
    incidents.push({ id: "slow", title: "slow", auto: true, severity: "minor", resolved: false });
    await checkOne(repo, hb({ consecutiveSlow: 3, status: "degraded" }));
    expect(incidents.find((i) => i.id === "slow")!.resolved).toBe(true);
    expect(incidents.filter((i) => !i.resolved).map((i) => i.title)).toEqual(["API is down"]);
  });

  it("does not record the outage as down until its incident exists, so a failed create is retried", async () => {
    let fail = true;
    const { repo, incidents, states } = fakeRepo({ failCreate: () => fail });
    await expect(checkOne(repo, hb())).rejects.toThrow("db down");
    // the failure was stored, the status transition was not
    expect(states.some((s) => s.status === "down")).toBe(false);
    expect(incidents).toHaveLength(0);
    // next check (monitor still reads "up"): the incident is created and only then is the status set
    fail = false;
    await checkOne(repo, hb());
    expect(incidents.filter((i) => !i.resolved)).toHaveLength(1);
    expect(states.at(-1)).toMatchObject({ status: "down" });
  });

  it("keeps what each region saw with the incident it opens", async () => {
    const { repo } = fakeRepo();
    const opened = vi.fn(repo.openAutoIncident);
    repo.openAutoIncident = opened;
    await checkOne(repo, hb());
    const diagnostics = opened.mock.calls[0][0].diagnostics!;
    expect(diagnostics.regions).toEqual([expect.objectContaining({ region: "auto", ok: false, error: expect.any(String) })]);
    expect(Date.parse(diagnostics.checkedAt)).not.toBeNaN();
  });

  it("builds diagnostics only from region results, capped in size", () => {
    expect(diagnosticsOf([])).toBeNull();
    const many = Array.from({ length: 30 }, (_, i) => ({ region: `r${i}`, ok: false, error: "x".repeat(900), diagnosis: { kind: "http" as const } }));
    const d = diagnosticsOf(many)!;
    expect(d.regions).toHaveLength(20);
    expect(d.regions[0].error).toHaveLength(500);
    expect(d.regions[0].diagnosis).toEqual({ kind: "http" });
  });

  it("keeps a regular monitor's lease-assigned due time", async () => {
    const { repo, states } = fakeRepo();
    // a heartbeat gets a due time from the grace period; nothing else sets one here
    await checkOne(repo, hb());
    expect(states.some((s) => s.nextCheckAt instanceof Date)).toBe(true);
  });
});

describe("checkOne noise rules", () => {
  afterEach(() => vi.restoreAllMocks());

  it("opens nothing during maintenance, keeps the status, and still resolves an open incident when the check passes", async () => {
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
    const { repo, incidents, states } = fakeRepo({ maintenance: true });
    await checkOne(repo, hb());
    expect(incidents).toHaveLength(0);
    expect(states.every((s) => !("status" in s))).toBe(true);
    expect(quiet).toHaveBeenCalledWith(expect.stringContaining("suppressed: maintenance"));
  });

  const parent = (status: Monitor["status"]) => ({ id: "parent", status, organizationId: "o", projectId: "p" }) as Monitor;

  it("records the child as down but opens no incident while its dependency is down", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { repo, incidents, states } = fakeRepo({ monitors: [parent("down")] });
    await checkOne(repo, hb({ dependsOnMonitorId: "parent" }));
    expect(incidents).toHaveLength(0);
    expect(states.at(-1)).toMatchObject({ status: "down" });
  });

  it("opens the incident when the dependency is up", async () => {
    const { repo, incidents } = fakeRepo({ monitors: [parent("up")] });
    await checkOne(repo, hb({ dependsOnMonitorId: "parent" }));
    expect(incidents.map((i) => i.title)).toEqual(["API is down"]);
  });
  it("never suppresses a service incident because a registration monitor is internally down", async () => {
    const { repo, incidents } = fakeRepo({ monitors: [{ ...parent("down"), type: "domain" }] });
    await checkOne(repo, hb({ dependsOnMonitorId: "parent" }));
    expect(incidents.map((i) => i.title)).toEqual(["API is down"]);
  });

  it("opens the incident late when the dependency recovered but the child is still down", async () => {
    const { repo, incidents } = fakeRepo({ monitors: [parent("up")] });
    await checkOne(repo, hb({ dependsOnMonitorId: "parent", status: "down", consecutiveFailures: 5 }));
    expect(incidents).toHaveLength(1);
    expect(incidents[0].note).toContain("depends on recovered");
  });

  it("does not open it late while the dependency is still down", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { repo, incidents } = fakeRepo({ monitors: [parent("down")] });
    await checkOne(repo, hb({ dependsOnMonitorId: "parent", status: "down", consecutiveFailures: 5 }));
    expect(incidents).toHaveLength(0);
  });

  it("reopens a just-resolved outage instead of opening and alerting a second incident", async () => {
    const { repo, incidents, reopened } = fakeRepo({ reopenable: true });
    await checkOne(repo, hb());
    expect(incidents).toHaveLength(0);
    expect(reopened[0]).toContain("reopened");
  });

  it("tells people a reopened incident is back, and restarts its reminder clocks first", async () => {
    const { repo, reopened, order } = fakeRepo({ reopenable: true });
    await checkOne(repo, hb());
    expect(reopened).toHaveLength(1);
    // clocks are counted from now, not from the original start; they are set before the alert goes out
    expect(order).toEqual(["schedule", "at:true", "alert"]);
  });

  it("does not alert for a reopened incident that was muted as flapping", async () => {
    const { repo, order } = fakeRepo({ reopenable: true, reopenedMuted: true });
    await checkOne(repo, hb());
    // no alert, but the reminder clocks are restarted
    expect(order).toEqual(["schedule", "at:true"]);
  });

  it("keeps follow-ups but skips the \"again\" alert, and mutes the recovery, when the earlier recovery was never announced", async () => {
    const { repo, order, marked } = fakeRepo({ reopenable: true, alertedAgoMin: 5 });
    await checkOne(repo, hb());
    expect(order).toEqual(["schedule", "at:true"]);
    expect(marked).toEqual(["incident.muted"]);
  });

  it("still says \"down again\" after a recovery alert went out: alert 10:00, recovered 10:05, fails 10:10", async () => {
    const { repo, order, marked } = fakeRepo({ reopenable: true, history: [{ kind: "incident.opened", agoMin: 10, status: "sent" }, { kind: "incident.resolved", agoMin: 5, status: "sent" }] });
    await checkOne(repo, hb());
    expect(order).toEqual(["schedule", "at:true", "alert"]);
    expect(marked).not.toContain("incident.muted");
  });

  it("mutes the \"again\" alert when the recovery was skipped or failed, and does not count a skipped original as an alert", async () => {
    for (const status of ["skipped", "failed"]) {
      const { repo, order, marked } = fakeRepo({ reopenable: true, history: [{ kind: "incident.opened", agoMin: 10, status: "sent" }, { kind: "incident.resolved", agoMin: 5, status }] });
      await checkOne(repo, hb());
      expect(order).toEqual(["schedule", "at:true"]);
      expect(marked).toEqual(["incident.muted"]);
    }
    // the only "opened" row never went anywhere: nothing was announced, so this alert is not a repeat
    const { repo, order } = fakeRepo({ reopenable: true, history: [{ kind: "incident.opened", agoMin: 5, status: "skipped" }] });
    await checkOne(repo, hb());
    expect(order).toEqual(["schedule", "at:true", "alert"]);
  });

  it("alerts anyway when the alert history cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { repo, order } = fakeRepo({ reopenable: true, historyFails: true });
    await checkOne(repo, hb());
    expect(order).toEqual(["schedule", "at:true", "alert"]);
  });

  it("follows up a new incident that was muted as flapping, without alerting", async () => {
    const scheduled: { id: string }[] = [];
    const { repo, order, marked } = fakeRepo({ recent: true, scheduled });
    await checkOne(repo, hb());
    expect(marked).toEqual(["incident.muted"]);
    expect(scheduled).toHaveLength(1);
    expect(order).not.toContain("alert");
  });

  it("skips the recovery alert while the latest word on the incident is a mute, and sends it otherwise", async () => {
    for (const [reopenedMuted, alerts] of [[true, 0], [false, 1]] as const) {
      const { repo, incidents, order } = fakeRepo({ reopenedMuted });
      incidents.push({ id: "i", title: "down", auto: true, severity: "major", resolved: false });
      await resolveIncident(repo, hb({ status: "down" }));
      expect(order.filter((o) => o === "alert")).toHaveLength(alerts);
    }
  });

  it("alerts a reopened incident again once the flap window has passed, and its recovery then goes out", async () => {
    const { repo, order, marked } = fakeRepo({ reopenable: true, alertedAgoMin: 20 });
    await checkOne(repo, hb());
    expect(order).toEqual(["schedule", "at:true", "alert"]);
    expect(marked).not.toContain("incident.muted");
  });

  it("sets the follow-up clocks before it alerts a new outage", async () => {
    const down = fakeRepo();
    await checkOne(down.repo, hb());
    expect(down.order.filter((o) => !o.startsWith("at:"))).toEqual(["schedule", "alert"]);
  });

  it("does not open late after a person resolved an incident during the outage", async () => {
    const { repo, incidents } = fakeRepo({ monitors: [parent("up")], handled: true });
    await checkOne(repo, hb({ dependsOnMonitorId: "parent", status: "down", consecutiveFailures: 5 }));
    expect(incidents).toHaveLength(0);
  });

  it("stores why an incident opened", async () => {
    const { repo, incidents } = fakeRepo();
    await checkOne(repo, hb({ failureThreshold: 1 }));
    expect(incidents[0].note).toBe("1 consecutive failed checks");
  });
});

describe("checkOne across regions", () => {
  const url = (r: string) => `https://probe.example.app/api/probe/${r}`;
  const probes = (answers: Record<string, { ok: boolean } | "down">) => {
    configureProbes({ PROBE_REGIONS: JSON.stringify(Object.fromEntries(Object.keys(answers).map((r) => [r, url(r)]))), PROBE_SECRET: "s" });
    vi.stubGlobal("fetch", async (u: string) => {
      const a = answers[u.split("/").pop()!];
      if (a === "down") throw new Error("connect refused");
      return new Response(JSON.stringify({ ok: a.ok, statusCode: a.ok ? 200 : 503, latencyMs: 80, error: a.ok ? undefined : "Expected 200, got 503" }));
    });
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    configureProbes({});
  });

  const web = (over: Partial<Monitor> = {}) => hb({ type: "http", target: "https://example.com", method: "GET", expectedStatus: 200, timeoutMs: 5000, regions: ["us-east", "eu-central", "ap-southeast"], failureThreshold: 1, ...over });

  function repoWithRecords() {
    const f = fakeRepo();
    const recorded = { single: [] as unknown[], many: [] as { monitorId: string; results: { region: string; ok: boolean }[]; summary: { ok: boolean } }[] };
    (f.repo as unknown as Record<string, unknown>).recordCheck = async (r: unknown) => void recorded.single.push(r);
    (f.repo as unknown as Record<string, unknown>).recordRegionResults = async (monitorId: string, results: never, summary: never) => void recorded.many.push({ monitorId, results, summary });
    return { ...f, recorded };
  }

  it("waits for consecutive successful votes and resets after a failed vote", async () => {
    const { repo, incidents, states, recorded } = repoWithRecords();
    incidents.push({ id: "out", title: "down", auto: true, severity: "major", resolved: false });
    const monitor = web({ status: "down", recoveryThreshold: 2, consecutiveSuccesses: 0 });
    const run = async (ok: boolean) => {
      probes({ "us-east": { ok }, "eu-central": { ok }, "ap-southeast": { ok: true } });
      const start = states.length;
      await checkOne(repo, monitor);
      for (const state of states.slice(start)) Object.assign(monitor, state);
    };
    await run(true);
    expect(monitor).toMatchObject({ status: "down", consecutiveSuccesses: 1 });
    expect(incidents[0].resolved).toBe(false);
    await run(false);
    expect(monitor).toMatchObject({ status: "down", consecutiveSuccesses: 0 });
    await run(true);
    expect(incidents[0].resolved).toBe(false);
    await run(true);
    expect(monitor).toMatchObject({ status: "up", consecutiveSuccesses: 2 });
    expect(incidents[0].resolved).toBe(true);
    expect(recorded.many).toHaveLength(4);
  });

  it("does not recover using a success streak captured before a concurrent failure", async () => {
    const { repo, incidents } = fakeRepo();
    incidents.push({ id: "out", title: "down", auto: true, severity: "major", resolved: false });
    const current = web({ status: "down", recoveryThreshold: 2, consecutiveSuccesses: 1, regions: ["us-east"] });
    repo.setMonitorState = async (_id, state) => { Object.assign(current, state); };
    repo.recordRecoveryProgress = async (_m, ok) => {
      current.consecutiveSuccesses = ok ? Math.min((current.consecutiveSuccesses ?? 0) + 1, current.recoveryThreshold ?? 1) : 0;
      return { successes: current.consecutiveSuccesses, ready: current.consecutiveSuccesses >= (current.recoveryThreshold ?? 1) };
    };
    configureProbes({ PROBE_REGIONS: JSON.stringify({ "us-east": url("us-east") }), PROBE_SECRET: "s" });
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    let finish!: (response: Response) => void;
    const slow = new Promise<Response>((resolve) => { finish = resolve; });
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      if (++calls === 1) { started(); return slow; }
      return new Response(JSON.stringify({ ok: false, statusCode: 503, latencyMs: 80 }));
    });
    const pending = checkOne(repo, { ...current });
    await waiting;
    await checkOne(repo, { ...current });
    expect(current.consecutiveSuccesses).toBe(0);
    finish(new Response(JSON.stringify({ ok: true, statusCode: 200, latencyMs: 80 })));
    await pending;
    expect(current.consecutiveSuccesses).toBe(1);
    expect(current.status).toBe("down");
    expect(incidents[0].resolved).toBe(false);
  });

  it("rechecks the streak when committing recovery after a newer failure", async () => {
    const { repo, incidents } = fakeRepo();
    incidents.push({ id: "out", title: "down", auto: true, severity: "major", resolved: false });
    const current = web({ status: "down", recoveryThreshold: 2, consecutiveSuccesses: 1 });
    repo.setMonitorState = async (_id, state) => { Object.assign(current, state); };
    repo.recordRecoveryProgress = async (_m, ok) => {
      current.consecutiveSuccesses = ok ? Math.min((current.consecutiveSuccesses ?? 0) + 1, current.recoveryThreshold ?? 1) : 0;
      return { successes: current.consecutiveSuccesses, ready: current.consecutiveSuccesses >= (current.recoveryThreshold ?? 1) };
    };
    let reached!: () => void;
    const ready = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const commit = repo.completeRecovery;
    repo.completeRecovery = async (...args) => {
      reached(); await gate;
      if ((current.consecutiveSuccesses ?? 0) < (current.recoveryThreshold ?? 1)) return null;
      return commit(...args);
    };
    probes({ "us-east": { ok: true }, "eu-central": { ok: true }, "ap-southeast": { ok: true } });
    const pending = checkOne(repo, { ...current });
    await ready;
    probes({ "us-east": { ok: false }, "eu-central": { ok: false }, "ap-southeast": { ok: false } });
    await checkOne(repo, { ...current });
    release(); await pending;
    expect(current).toMatchObject({ status: "down", consecutiveSuccesses: 0 });
    expect(incidents[0].resolved).toBe(false);
  });

  it("can recover to degraded without opening a latency incident before recovery", async () => {
    probes({ "us-east": { ok: true }, "eu-central": { ok: true }, "ap-southeast": { ok: true } });
    const { repo, states, incidents } = fakeRepo();
    const m = web({ status: "down", recoveryThreshold: 2, slowThresholdMs: 1, slowAlertAfter: 1 });
    await checkOne(repo, m);
    expect(Object.assign({}, ...states)).toMatchObject({ status: "down", consecutiveSuccesses: 1 });
    expect(incidents).toHaveLength(0);
    await checkOne(repo, { ...m, consecutiveSuccesses: 1 });
    expect(states.at(-1)).toMatchObject({ status: "degraded" });
    expect(incidents).toHaveLength(1);
  });

  it("breaks a recovery streak on a maintenance-suppressed failure", async () => {
    const { repo, states, incidents } = fakeRepo({ maintenance: true });
    await checkOne(repo, hb({ status: "down", recoveryThreshold: 3, consecutiveSuccesses: 2 }));
    expect(Object.assign({}, ...states)).toMatchObject({ consecutiveSuccesses: 0 });
    expect(states.at(-1)).not.toHaveProperty("status");
    expect(incidents).toHaveLength(0);
  });

  it("leaves latency-only recovery immediate and retries failed outage resolution", async () => {
    probes({ "us-east": { ok: true }, "eu-central": { ok: true }, "ap-southeast": { ok: true } });
    const { repo, states, incidents } = fakeRepo();
    incidents.push({ id: "slow", title: "slow", auto: true, severity: "minor", resolved: false });
    await checkOne(repo, web({ status: "degraded", consecutiveSlow: 3, recoveryThreshold: 5 }));
    expect(states.at(-1)).toMatchObject({ status: "up" });
    expect(incidents[0].resolved).toBe(true);
    incidents.push({ id: "down", title: "down", auto: true, severity: "major", resolved: false });
    const original = repo.resolveIncident;
    repo.resolveIncident = async () => { throw new Error("db unavailable"); };
    const start = states.length;
    await expect(checkOne(repo, web({ status: "down", recoveryThreshold: 2, consecutiveSuccesses: 1 }))).rejects.toThrow("db unavailable");
    expect(states.slice(start).some((s) => s.status === "up")).toBe(false);
    repo.resolveIncident = original;
    await checkOne(repo, web({ status: "down", recoveryThreshold: 2, consecutiveSuccesses: 2 }));
    expect(incidents[1].resolved).toBe(true);
  });

  it("records one row per region and one run, and stays up when only one region fails", async () => {
    probes({ "us-east": { ok: true }, "eu-central": { ok: true }, "ap-southeast": { ok: false } });
    const { repo, incidents, states, recorded } = repoWithRecords();
    await checkOne(repo, web());
    expect(recorded.single).toHaveLength(0);
    expect(recorded.many).toHaveLength(1);
    expect(recorded.many[0].results.map((r) => r.region).sort()).toEqual(["ap-southeast", "eu-central", "us-east"]);
    expect(recorded.many[0].summary.ok).toBe(true);
    expect(incidents).toHaveLength(0);
    expect(states.at(-1)).toMatchObject({ consecutiveFailures: 0 });
  });

  it("goes down when most regions fail", async () => {
    probes({ "us-east": { ok: false }, "eu-central": { ok: false }, "ap-southeast": { ok: true } });
    const { repo, incidents, recorded } = repoWithRecords();
    await checkOne(repo, web());
    expect(recorded.many[0].summary.ok).toBe(false);
    expect(incidents.map((i) => i.title)).toEqual(["API is down"]);
  });

  it("does not open a latency incident during maintenance, and resolves the outage once checks pass", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    probes({ "us-east": { ok: true }, "eu-central": { ok: true }, "ap-southeast": { ok: true } });
    const slow = fakeRepo({ maintenance: true });
    await checkOne(slow.repo, web({ slowAlertAfter: 1, slowThresholdMs: 1 }));
    expect(slow.incidents).toHaveLength(0);
    // the same check outside maintenance does trip it
    const loud = fakeRepo();
    await checkOne(loud.repo, web({ slowAlertAfter: 1, slowThresholdMs: 1 }));
    expect(loud.incidents.map((i) => i.severity)).toEqual(["minor"]);
    // passing checks resolve an open outage even inside a window
    const { repo, incidents } = fakeRepo({ maintenance: true });
    incidents.push({ id: "out", title: "API is down", auto: true, severity: "major", resolved: false });
    await checkOne(repo, web({ status: "down" }));
    expect(incidents[0].resolved).toBe(true);
  });

  it("goes down on a single failing region when the monitor asks for one", async () => {
    probes({ "us-east": { ok: true }, "eu-central": { ok: true }, "ap-southeast": { ok: false } });
    const { repo, incidents } = repoWithRecords();
    await checkOne(repo, web({ minRegionsFailing: 1 }));
    expect(incidents).toHaveLength(1);
    expect(incidents[0].note).toBe("1 consecutive failed checks; 1 of 3 regions failed");
  });

  it("waits for the agreed number of regions and says so", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    probes({ "us-east": { ok: true }, "eu-central": { ok: false }, "ap-southeast": { ok: false } });
    const { repo, incidents } = repoWithRecords();
    await checkOne(repo, web({ minRegionsFailing: 3 }));
    expect(incidents).toHaveLength(0);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("2 of 3 regions failed, 3 needed"));
    info.mockRestore();
  });

  it("caps the agreed number by the regions that answered, so a dead region cannot block an alert", async () => {
    probes({ "us-east": "down", "eu-central": { ok: false }, "ap-southeast": { ok: false } });
    const { repo, incidents } = repoWithRecords();
    await checkOne(repo, web({ minRegionsFailing: 3 }));
    expect(incidents).toHaveLength(1);
  });

  it("does not take unreachable probes for an outage", async () => {
    probes({ "us-east": "down", "eu-central": { ok: true }, "ap-southeast": "down" });
    const { repo, incidents, recorded } = repoWithRecords();
    await checkOne(repo, web());
    // only the region that answered is recorded, as a single row
    expect(recorded.many).toHaveLength(0);
    expect(recorded.single).toMatchObject([{ region: "eu-central", ok: true }]);
    expect(incidents).toHaveLength(0);
  });

  it("falls back to its own location when every probe is unreachable", async () => {
    probes({ "us-east": "down", "eu-central": "down", "ap-southeast": "down" });
    const { repo, recorded } = repoWithRecords();
    // a closed local port: the fallback check itself fails, which is what a real outage would look like
    await checkOne(repo, web({ type: "tcp", target: "127.0.0.1:1", failureThreshold: 3 }));
    expect(recorded.single).toMatchObject([{ region: "auto", ok: false }]);
  });
  it("records nothing when the prober itself is offline, here or in a region", async () => {
    // every fetch fails: the probes cannot be asked, and the local fallback cannot reach the reference sites either
    configureProbes({ PROBE_REGIONS: JSON.stringify({ "us-east": url("us-east") }), PROBE_SECRET: "s" });
    vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); });
    resetSelfCheck();
    const { repo, incidents, recorded, states } = repoWithRecords();
    const observation = vi.fn(async () => true); repo.recordObservation = observation;
    await checkOne(repo, web({ target: "https://93.184.216.34/", regions: ["us-east"], failureThreshold: 1 }));
    expect(observation).not.toHaveBeenCalled();
    expect(recorded.single).toHaveLength(0);
    expect(recorded.many).toHaveLength(0);
    expect(states).toHaveLength(0);
    expect(incidents).toHaveLength(0);
  });

  it("treats a probe that reports itself offline as unreachable", async () => {
    probes({ "us-east": { ok: true }, "eu-central": { ok: true }, "ap-southeast": { ok: true } });
    vi.stubGlobal("fetch", async (u: string) =>
      new Response(JSON.stringify(u.endsWith("ap-southeast") ? { ok: false, inconclusive: true, error: "ENOTFOUND" } : { ok: true, latencyMs: 50 })));
    const { repo, incidents, recorded } = repoWithRecords();
    await checkOne(repo, web());
    expect(recorded.many[0].results.map((r) => r.region).sort()).toEqual(["eu-central", "us-east"]);
    expect(incidents).toHaveLength(0);
  });
});

it("domain unknown/renewal failures open one accurately titled incident, without duplicates", async () => {
  for (const unknown of [true, false]) {
    const { repo, incidents, states } = fakeRepo();
    repo.cachedRdap = async key => ({ expiresAt: new Date(Date.now() + 3600_000), value: key === "bootstrap:v1" ? { data: {} } : { expiresAt: unknown ? null : new Date(Date.now() + 2 * 864e5).toISOString(), checkedAt: new Date().toISOString(), source: "https://registry.example", error: unknown ? "Registry has no date" : null } });
    const mon = hb({ type: "domain", target: "example.com", timeoutMs: 1000 });
    await checkOne(repo, mon);
    await checkOne(repo, { ...mon, status: "down", consecutiveFailures: 1 });
    expect(incidents).toHaveLength(1);
    expect(incidents[0].title).toBe(unknown ? "API: domain expiry unknown" : "API: domain renewal needed");
    expect(states.some(s => (s.domainExpiry as { state?: string })?.state === (unknown ? "unknown" : "expiring"))).toBe(true);
  }
});

 it("discards all effects when a domain snapshot is refused after its lookup completes", async () => {
  const { repo, incidents, states } = fakeRepo();
  repo.cachedRdap = async key => ({ expiresAt: new Date(Date.now() + 3600_000), value: key === "bootstrap:v1" ? { data: {} } : { expiresAt: null, checkedAt: new Date().toISOString(), source: null, error: "No date" } });
  repo.acceptDomainExpiry = async () => false;
  const record = vi.fn(); repo.recordCheck = record;
  await checkOne(repo, hb({ type: "domain", target: "example.com", timeoutMs: 1000 }));
  expect(record).not.toHaveBeenCalled(); expect(incidents).toHaveLength(0); expect(states).toHaveLength(0);
});
