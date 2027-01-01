import { log } from "@openuptime/kit/logger";
import { inc, noteSchedulerTickFinished, noteSchedulerTickStarted } from "./metrics";
import type { IncidentDiagnostics, Monitor, RegionResult, Repo, McpCheckDiagnostics } from "@openuptime/repo";
import { dispatchAlert, flushAlertGroups, isGroupKind, retryDeliveries, sendEscalations, sendMaintenanceReminders, sendReminders, sweepDeliveries, wasDelivered } from "./alerts";
import type { CheckOutcome } from "./checker";
import { enqueueMcpAlert, drainMcpAlerts } from "./mcp-outbox";
import { acceptFieldValues, fieldValuesUnchanged } from "./field-change-alerts";
import { advanceMonitorMetrics, enqueueMetricAlerts } from "./monitor-metrics";
import { sendMonthlyReports } from "./reports";
import { measure, type Measured } from "./probes";
import { creditCost, unmetered, type Entitlements } from "./entitlements";
import { refreshDueInventories } from "./inventory";

const CONCURRENCY = 20;

/** Monitors per queue message. One message = 3 billable queue operations, so pack many. */
export const MESSAGE_SIZE = 25;
const CLAIM_LIMIT = 1000;
const MAX_ROUNDS = 10;
/** Without a queue the checks run inside the cron invocation; stay under the Free plan's 50 subrequests. */
const INLINE_LIMIT = 40;
/** No transaction of the app takes minutes; one open this long belongs to a worker that is gone. */
const STUCK_TRANSACTION_SEC = 300;
const OVERDUE_SEC = 600;
/** Alert follow-up work drains several small batches per tick, without letting an endless backlog take over the tick. */
const HOUSEKEEPING_BATCHES = 5;
const PURGE_WORK = "scheduler:purge-expired";
const PURGE_WINDOW_SEC = 3600;
const PURGE_LEASE_SEC = 600;

/** Checks of one cron tick are spread over this many delay slots so they don't all hit the network in the same second. */
const SLOTS = 6;
const SLOT_SECONDS = 8;
/** Stable per-monitor slot: a monitor keeps the same second-offset within the minute on every run. */
export function slotOf(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % SLOTS;
}

/**
 * `at` holds the leased deadlines for heartbeat validation. `generations` names runs independently of interval
 * changes, so an old redelivery cannot repeat a check or advance the monitor after a newer run.
 */
export type CheckMessage = { ids: string[]; at?: string[]; generations?: number[] };
export type CheckQueue = { sendBatch(messages: { body: CheckMessage; delaySeconds?: number }[]): Promise<unknown> };

export type TickOptions = {
  /** Takes slow work off the tick. Only for a process that keeps running; on Workers the tick itself must await it. */
  background?: (run: () => Promise<unknown>) => void;
};

/** A `background` that runs one job at a time and drops a start while the previous one is still going. */
export function oneAtATime(): NonNullable<TickOptions["background"]> {
  let running = false;
  return (run) => {
    if (running) return;
    running = true;
    void run().catch((e) => log.error("background work failed", { err: e })).finally(() => { running = false; });
  };
}

/**
 * Cron entry point. Leases every due monitor and either fans the work out to the queue
 * (production) or runs the checks inline (local dev / no queue bound). Returns how many were due.
 */
export async function runDueChecks(repo: Repo, queue?: CheckQueue, entitlements: Entitlements = unmetered, options: TickOptions = {}) {
  noteSchedulerTickStarted();
  try {
    const total = await runDueChecksInner(repo, queue, entitlements, options);
    noteSchedulerTickFinished(true);
    return total;
  } catch (e) {
    noteSchedulerTickFinished(false);
    throw e;
  }
}

async function runDueChecksInner(repo: Repo, queue?: CheckQueue, entitlements: Entitlements = unmetered, options: TickOptions = {}) {
  let total = 0;
  const limit = queue ? CLAIM_LIMIT : INLINE_LIMIT;
  for (let round = 0; round < (queue ? MAX_ROUNDS : 1); round++) {
    const due = await repo.claimDue(limit);
    inc("openuptime_checks_claimed_total", due.length);
    total += due.length;
    if (queue) {
      const claimed = new Map(due.map((m) => [m.id, m.nextCheckAt] as const));
      const generations = new Map(due.map((m) => [m.id, m.runGeneration] as const));
      const messages: { body: CheckMessage; delaySeconds: number }[] = [];
      for (let slot = 0; slot < SLOTS; slot++) {
        const ids = due.filter((m) => slotOf(m.id) === slot).map((m) => m.id);
        for (let i = 0; i < ids.length; i += MESSAGE_SIZE) {
          const part = ids.slice(i, i + MESSAGE_SIZE);
          const times = part.map((id) => claimed.get(id));
          const body: CheckMessage = times.every(Boolean) ? { ids: part, at: times.map((t) => t!.toISOString()) } : { ids: part };
          const runs = part.map((id) => generations.get(id));
          if (body.at && runs.every((g) => g !== undefined && Number.isSafeInteger(g) && g > 0)) body.generations = runs as number[];
          messages.push({ body, delaySeconds: slot * SLOT_SECONDS });
        }
      }
      // sendBatch accepts at most 100 messages per call
      for (let i = 0; i < messages.length; i += 100) {
        const chunk = messages.slice(i, i + 100);
        try {
          await queue.sendBatch(chunk);
          inc("openuptime_checks_queued_total", chunk.reduce((n, m) => n + m.body.ids.length, 0));
        } catch (e) {
          // Claimed but not queued: without this the monitors would sit idle until their next interval. Hand back everything
          // of this round that was not sent and stop; the next tick picks it up again.
          log.error("could not queue checks, releasing them", { err: e });
          const unsent = messages.slice(i).flatMap((m) => m.body.ids.map((id) => ({ id, token: claimed.get(id)! }))).filter((r) => r.token);
          await repo.releaseClaims(unsent).catch((err) => log.error("could not release claims", err));
          total -= unsent.length;
          return housekeeping(repo, queue, total, entitlements, options);
        }
      }
    } else {
      await checkMany(repo, due, entitlements);
    }
    if (due.length < limit) break;
  }
  return housekeeping(repo, queue, total, entitlements, options);
}

/** One housekeeping step must not stop the next. */
const step = async (what: string, run: () => Promise<unknown>) => {
  try { await run(); } catch (e) { log.error(`${what} failed`, { err: e, step: what }); }
};

/** Empty a backlog in batches; a full batch means more may be waiting, an endless one yields to the next tick. */
async function drainBatch(run: (limit: number) => Promise<number>, limit: number, batches = HOUSEKEEPING_BATCHES) {
  let total = 0;
  for (let round = 0; round < batches; round++) {
    const n = await run(limit);
    total += n;
    if (n < limit) break;
  }
  return total;
}

async function runPurge(repo: Repo) {
  // A failed purge keeps its lease, so it runs again when that ends. Making it due at once would repeat a purge that
  // cannot finish, such as one that hits the statement timeout, on every tick.
  await repo.purgeExpired();
  await repo.finishPeriodicWork(PURGE_WORK, true);
}

async function housekeeping(repo: Repo, queue: CheckQueue | undefined, total = 0, entitlements: Entitlements = unmetered, { background }: TickOptions = {}) {
  // most ticks have nothing to deliver: one read decides which steps run, and a failed read runs them all
  const pending = await repo.pendingHousekeeping?.().catch((e) => (log.error("housekeeping check failed, running every step", e), undefined));
  if (!pending || pending.mcpAlerts) await step("MCP alert outbox", () => drainMcpAlerts(repo, entitlements, queue ? 20 : 5));
  if (!pending || pending.alertGroups) {
    // due grouped chat summaries: state changes and summary rows are committed together, then sent like other alerts
    await step("alert group updates", () => typeof repo.flushAlertGroups === "function"
      ? drainBatch((limit) => flushAlertGroups(repo, entitlements, limit), queue ? 10 : 3, queue ? HOUSEKEEPING_BATCHES : 2)
      : Promise.resolve(0));
  }
  if (!pending || pending.deliveries) {
    // alerts a dead worker left half-sent go back in line before the retries are picked up
    await step("delivery sweep", () => sweepDeliveries(repo));
    // failed incident alerts get another attempt (in batches until the backlog is empty; fewer when everything runs inline)
    await step("alert retry", () => drainBatch((limit) => retryDeliveries(repo, limit, entitlements), queue ? 10 : 3, queue ? HOUSEKEEPING_BATCHES : 2));
  }
  if (!pending || pending.followUps) {
    // incidents nobody has acknowledged: repeat the alert, escalate to the next level
    await step("alert reminders", () => drainBatch((limit) => sendReminders(repo, entitlements, limit), queue ? 10 : 3, queue ? HOUSEKEEPING_BATCHES : 2));
    await step("alert escalations", () => drainBatch((limit) => sendEscalations(repo, entitlements, limit), queue ? 10 : 3, queue ? HOUSEKEEPING_BATCHES : 2));
  }
  // cheap housekeeping once an hour, on a database lease rather than on one particular minute of the hour
  const purge = await repo.claimPeriodicWork(PURGE_WORK, { windowSec: PURGE_WINDOW_SEC, leaseSec: PURGE_LEASE_SEC })
    .catch((e) => (log.error("housekeeping purge lease failed", { err: e }), false));
  if (purge) {
    // the edition first brings stored settings inside its plans, so what a plan no longer keeps goes in this purge
    await step("edition hourly work", async () => void (await entitlements.hourly?.()));
    await step("hourly housekeeping", () => runPurge(repo));
  }
  // reminders and reports are claimed in the database before they are sent, so a coarse cadence is enough
  if (new Date().getMinutes() % 5 === 0) {
    // A worker killed mid-transaction can leave its connection open and its rows locked; claims skip locked monitors
    // without a word, so say when monitors fall behind and end such sessions. Two steps: not every database lets the app
    // look at its sessions, and the overdue count must not depend on it.
    await step("overdue monitors", async () => {
      const overdue = await repo.overdueMonitors(OVERDUE_SEC);
      if (overdue) log.error("monitors overdue", { overdue, overdueSec: OVERDUE_SEC });
    });
    await step("stuck sessions", async () => {
      const ended = await repo.endStuckSessions?.(STUCK_TRANSACTION_SEC);
      if (ended) log.error("ended database sessions stuck in a transaction", { ended });
      if (ended === null) log.debug("skipped the stuck session check: the database does not allow it");
    });
    await sendMaintenanceReminders(repo, entitlements).catch((e) => log.error("maintenance reminders failed", e));
    await sendMonthlyReports(repo, new Date(), entitlements).catch((e) => log.error("monthly reports failed", e));
    await step("edition five-minute work", async () => void (await entitlements.everyFiveMinutes?.()));
  }
  // Opt-in JSON inventories that are due. They wait on servers and resolvers of other people, so they come last and, where
  // the process outlives the tick, run beside it. Each claim is atomic: overlapping ticks refresh a connection once.
  if (!pending || pending.inventories) {
    const refresh = () => step("inventory refresh", () => refreshDueInventories(repo, entitlements));
    if (background) background(refresh);
    else await refresh();
  }
  return total;
}

/**
 * Queue consumer: run the checks for one message. Throws (so the message is retried) only if the monitors cannot be
 * loaded or the runs cannot be marked as started, which happens before anything is checked or billed.
 *
 * Queues deliver at least once. A run is therefore started at most once: it is marked first, then billed and checked, so a
 * redelivery is dropped instead of charging again. The price is that a worker dying in between loses that single check.
 */
export async function processCheckMessage(repo: Repo, msg: CheckMessage, entitlements: Entitlements = unmetered) {
  const monitors = await repo.monitorsByIds(msg.ids);
  const token = new Map(msg.at ? msg.ids.map((id, i) => [id, new Date(msg.at![i])] as const) : []);
  if (msg.generations && (msg.generations.length !== msg.ids.length || !msg.at || msg.generations.some((g) => !Number.isSafeInteger(g) || g <= 0))) throw new Error("Invalid run generations");
  const generation = new Map(msg.generations ? msg.ids.map((id, i) => [id, msg.generations![i]] as const) : []);
  // a heartbeat that was pinged after it was claimed has a new due time and is not missing anything
  const pinged = (m: Monitor) => m.type === "heartbeat" && token.has(m.id) && m.nextCheckAt.getTime() !== token.get(m.id)!.getTime();
  const open = monitors.filter((m) => !m.paused && !pinged(m));
  const runs = open.filter((m) => token.has(m.id)).map((m) => ({ id: m.id, token: token.get(m.id)!, ...(generation.has(m.id) ? { generation: generation.get(m.id)! } : {}) }));
  const started = new Set(runs.length ? await repo.beginRuns(runs) : []);
  await checkMany(repo, open.filter((m) => !token.has(m.id) || started.has(m.id)).map((m) => ({
    ...m, runGeneration: generation.get(m.id),
  })), entitlements);
}

/**
 * The monitors a workspace's remaining credits cover, in the order given; the others are left out for this round.
 * They were already leased, so they come due again after their interval and run once credits are back.
 */
export async function withinCredits(monitors: Monitor[], entitlements: Entitlements): Promise<Monitor[]> {
  const byWorkspace = new Map<string, Monitor[]>();
  for (const m of monitors) byWorkspace.set(m.organizationId, [...(byWorkspace.get(m.organizationId) ?? []), m]);
  const allowed = new Set<string>();
  await Promise.all([...byWorkspace].map(async ([workspaceId, list]) => {
    const wanted = list.reduce((n, m) => n + creditCost(m), 0);
    // a failing ledger must not silence monitoring: the checks run and the gap is only logged
    const granted = wanted === 0 ? 0 : await entitlements.spendCredits(workspaceId, wanted).catch((e) => (log.error("credits unavailable", { err: e, workspaceId }), wanted));
    let left = granted;
    let skipped = 0;
    for (const m of list) {
      const cost = creditCost(m);
      if (cost <= left) {
        left -= cost;
        allowed.add(m.id);
      } else skipped++;
    }
    if (skipped) inc("openuptime_credit_denials_total", skipped);
  }));
  return monitors.filter((m) => allowed.has(m.id));
}

async function checkMany(repo: Repo, due: Monitor[], entitlements: Entitlements) {
  const monitors = await withinCredits(due, entitlements);
  if (monitors.length < due.length) log.warn("credits exhausted", { skipped: due.length - monitors.length, total: due.length });
  for (let i = 0; i < monitors.length; i += CONCURRENCY) {
    // one failing monitor must not take the rest of the batch down with it
    const batch = monitors.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(batch.map((m) => checkOne(repo, m, entitlements, true)));
    results.forEach((r, j) => {
      if (r.status !== "rejected") return;
      inc("openuptime_check_errors_total", 1, { type: batch[j].type });
      log.error("check failed", { err: r.reason, monitorId: batch[j].id, type: batch[j].type });
    });
  }
}

/** Runs one check and applies it. Resolves true when a check was attempted, false when the prober itself could not run it. */
export async function checkOne(repo: Repo, m: Monitor, entitlements: Entitlements = unmetered, scheduled = false): Promise<boolean> {
  // a due heartbeat monitor means no ping arrived in time
  const { out, results, note: regionNote } =
    m.type === "heartbeat"
      ? { out: { ok: false, error: "Heartbeat missed" } as CheckOutcome, results: [{ region: "auto", ok: false, error: "Heartbeat missed" }], note: undefined as string | undefined }
      : await measure(m, repo);
  // the prober itself had no connectivity: the check says nothing about the monitor, so nothing is recorded or counted
  if (out.inconclusive) {
    inc("openuptime_check_outcomes_total", 1, { type: m.type, outcome: "inconclusive" });
    log.warn("check discarded", { monitorId: m.id, type: m.type, error: out.error ?? "this location is offline" });
    return false;
  }
  if (m.type === "mcp") {
    // Apply a result under the monitor row lock. Protocol I/O stays outside the transaction,
    // and notifications run only after the incident, diagnostics and status have committed.
    await repo.withMcpResult(m, async (tx, current) => {
      if (!out.mcp || !(await tx.acceptMcpObservation(m, out.mcp, { generation: scheduled ? m.runGeneration : undefined, ok: out.ok }))) return;
      const accepted = await tx.getMonitor(m.organizationId, m.id, null);
      if (!accepted?.mcpObservation?.id) throw new Error("MCP observation was not persisted");
      const notify: typeof dispatchAlert = (_repo, orgId, event, channels) => enqueueMcpAlert(tx, orgId, event, channels ?? [], accepted.mcpObservation!.id!);
      await applyMeasured(tx, { ...current, mcpObservation: accepted.mcpObservation }, { out, results, note: regionNote }, entitlements, scheduled, notify);
    });
    // Failure here cannot lose the notification: its recipient tasks committed with the incident.
    await step("MCP alert delivery", () => drainMcpAlerts(repo, entitlements, 50, m.id));
    return true;
  }
  // the common case, an unchanged response, needs no row lock: the baseline it matches cannot have been lost
  if (m.type === "http" && m.changePaths?.length && out.ok && out.fieldValues && !fieldValuesUnchanged(m, out.fieldValues)) {
    const queued = await repo.withFieldResult(m, async (tx, current) => {
      // Both baseline and delivery tasks are durable before any provider is called.
      const suppressed = await tx.underMaintenance(current) || await dependencyDown(tx, current);
      return acceptFieldValues(tx, current, out.fieldValues!, suppressed);
    });
    // tasks a crashed run left behind are picked up by the periodic outbox sweep
    if (queued) await step("field change alert delivery", () => drainMcpAlerts(repo, entitlements, 50, m.id));
  }
  type PendingAlert = { orgId: string; event: Parameters<typeof dispatchAlert>[2]; channelIds: string[] };
  const applied = await repo.withMonitorResult(m, async (tx, current) => {
    // A D1 conflict can replay the callback. Only the committed attempt may dispatch its notifications.
    const calls: PendingAlert[] = [];
    const collect: typeof dispatchAlert = async (_repo, orgId, event, channels) => void calls.push({ orgId, event, channelIds: channels ?? [] });
    // The measurement used the snapshot's configuration; the streaks and status are decided from the row as it is now,
    // under its lock. Interleaved manual and scheduled checks therefore apply in completion order instead of overwriting
    // each other from stale snapshots.
    await applyMeasured(tx, current, { out, results, note: regionNote }, entitlements, scheduled, collect, m);
    return calls;
  });
  if (applied === null) return false;
  if (m.metrics?.some(metric => metric.above || metric.below)) await step("metric alert delivery", () => drainMcpAlerts(repo, entitlements, 50, m.id));
  for (const call of applied) await dispatchAlert(repo, call.orgId, call.event, call.channelIds, entitlements);
  return true;
}

async function applyMeasured(repo: Repo, m: Monitor, measured: Measured, entitlements: Entitlements, scheduled: boolean, notify: typeof dispatchAlert = dispatchAlert, observation: Monitor = m) {
  const { out, results, note: regionNote } = measured;
  // a region that failed without the monitor going down leaves a trace, so a skipped change can be explained
  if (regionNote && out.ok) log.info("monitor unchanged", { monitorId: m.id, note: regionNote });
  // The observation fence belongs to the snapshot that was measured; state and counters below belong to the locked current row.
  if (!(await repo.recordObservation(observation, out, { generation: scheduled ? observation.runGeneration : undefined }))) return;
  inc("openuptime_check_outcomes_total", 1, { type: m.type, outcome: out.ok ? "ok" : "failed" });
  if (out.domainExpiry) {
    if (!(await repo.acceptDomainExpiry(observation, out.domainExpiry))) return;
    m = { ...m, domainExpiry: out.domainExpiry };
  }
  const inMaintenance = await repo.underMaintenance(m);
  // A remote probe is bounded, not trusted: keep only the fields this monitor actually configured.
  const metricResults = m.metrics?.length ? results.map(result => result.metricValues ? {
    ...result, metricValues: Object.fromEntries(Object.entries(result.metricValues).filter(([path]) => m.metrics!.some(metric => metric.path === path))),
  } : result) : results;
  // one region is one row; several are rows per region that count as a single run in the rollup
  if (m.type === "mcp" && m.mcpObservation) {
    const observed = m.mcpObservation;
    const history: McpCheckDiagnostics = { id: observed.id, schemaHash: observed.schemaHash, checkedAt: observed.checkedAt,
      stage: observed.stage, timings: observed.timings, changes: observed.changes, drift: observed.drift,
      protocolVersion: observed.protocolVersion, transport: observed.transport, regions: observed.regions };
    await repo.recordCheck({ monitorId: m.id, region: results.length > 1 ? "multi" : results[0]?.region ?? "auto", ok: out.ok,
      statusCode: out.statusCode, latencyMs: out.latencyMs, error: out.error, mcp: history });
  } else if (results.length === 1) await repo.recordCheck({ monitorId: m.id, region: results[0].region, ok: out.ok, statusCode: out.statusCode, latencyMs: out.latencyMs, error: out.error, metrics: metricResults[0].metricValues ?? null });
  else await repo.recordRegionResults(m.id, metricResults, { ok: out.ok, latencyMs: out.latencyMs });
  // Metric warnings are independent of uptime and incidents. During maintenance or while a dependency is
  // down nothing is sent: open warnings stay open, and the consecutive counts start over afterwards.
  if (m.metrics?.length) {
    const metricRun = advanceMonitorMetrics(m, metricResults, new Date(), inMaintenance || await dependencyDown(repo, m));
    await repo.setMonitorState(m.id, { metricStates: metricRun.states });
    if (metricRun.transitions.length) await enqueueMetricAlerts(repo, m, metricRun.transitions);
  }
  // Concurrent manual/scheduled checks must advance the latest streak atomically. A failure that
  // completed while this check was in flight cannot be overwritten by its old success count.
  const recovery = await repo.recordRecoveryProgress(m, out.ok);
  if (!recovery) return;
  // Regular monitors keep the due time the lease gave them (a fixed cadence, whatever the check duration). A heartbeat is
  // due one interval plus grace after this moment.
  const next = m.type === "heartbeat" ? { nextCheckAt: nextAfter(m) } : {};
  // during maintenance keep recording results but leave status, failure count and incidents alone
  if (inMaintenance && !out.ok) {
    log.info("monitor suppressed by maintenance", { monitorId: m.id, reason: SUPPRESSED_MAINTENANCE });
    await repo.setMonitorState(m.id, { lastCheckedAt: new Date(), ...next });
    return;
  }
  const failures = out.ok ? 0 : m.consecutiveFailures + 1;
  const slow = m.type !== "domain" && out.ok && !!out.latencyMs && out.latencyMs > m.slowThresholdMs;
  // a failed check neither extends nor ends a slow streak
  const slowCount = !out.ok ? m.consecutiveSlow : slow ? m.consecutiveSlow + 1 : 0;
  const status = out.ok ? (m.status === "down" && !recovery.ready ? "down" : (slow || out.degraded) ? "degraded" : "up") : failures >= m.failureThreshold ? "down" : m.type === "domain" ? "degraded" : m.status;
  const goingDown = status === "down" && m.status !== "down";
  const recovering = out.ok && m.status === "down" && recovery.ready;
  // a slow streak inside a maintenance window or under a down dependency opens nothing, however long it gets
  const wantsSlowIncident = status !== "down" && !out.degraded && slow && m.slowAlertAfter > 0 && slowCount === m.slowAlertAfter;
  const parentDown = (goingDown || wantsSlowIncident || out.degraded || (!out.ok && status === "down")) && (await dependencyDown(repo, m));
  if (wantsSlowIncident && inMaintenance) log.info("latency incident suppressed by maintenance", { monitorId: m.id, reason: SUPPRESSED_MAINTENANCE });
  if ((goingDown || wantsSlowIncident) && parentDown) log.info("alert suppressed by down dependency", { monitorId: m.id, reason: SUPPRESSED_DEPENDENCY });
  const slowTrips = wantsSlowIncident && !inMaintenance && !parentDown;
  const slowClears = out.ok && !slow && m.consecutiveSlow > 0;
  // An outage ends any latency incident, so the count starts over.
  const finalSlow = status === "down" ? 0 : slowCount;
  // A change that has to open or resolve an incident is committed only after that worked: if the incident step fails,
  // the stored state still reads as before and the next check takes the same transition again, instead of the outage
  // being recorded in the status but never alerted.
  const opensOutage = goingDown && !parentDown;
  // still failing and down since a dependency's outage muted it, and the dependency is back: nobody was told yet
  // (not when a person already resolved an incident during this outage)
  const lateOpen = !out.ok && !goingDown && status === "down" && m.status === "down" && !!m.dependsOnMonitorId && !parentDown && !(await repo.hasOpenIncident(m.id, false)) && !(await repo.outageHandledByPerson(m.id));
  const pending = opensOutage || recovering || slowTrips || slowClears;
  await repo.setMonitorState(m.id, {
    consecutiveFailures: failures,
    ...(pending ? {} : { status, consecutiveSlow: finalSlow }),
    ...(m.type === "heartbeat" ? {} : { lastCheckedAt: new Date() }),
    ...next,
  });

  if (opensOutage || lateOpen) await openIncident(repo, m, out.error ?? "Check failed", evaluation(m, regionNote, lateOpen), entitlements, notify, diagnosticsOf(results));
  if (recovering && !(await completeRecovery(repo, m, (slow || out.degraded) ? "degraded" : "up", finalSlow, entitlements, notify))) return;
  if (slowTrips) await openSlowIncident(repo, m, out.latencyMs!, entitlements, notify);
  if (slowClears) await resolveIncident(repo, m, true, entitlements, notify);
  if (pending && !recovering) await repo.setMonitorState(m.id, { status, consecutiveSlow: finalSlow });
  if (m.type === "mcp" && out.ok && status !== "down") {
    const minor = await repo.openIncidents(m.id, true);
    const drift = minor.filter(incident => incident.evaluationNote === "mcp-schema-drift");
    if (out.degraded && !inMaintenance && !parentDown) {
      for (const old of minor.filter(incident => incident.evaluationNote !== "mcp-schema-drift")) {
        if (await repo.resolveIncident(old.id, "Replaced by a tool schema drift incident.")) await notify(repo, m.organizationId,
          { kind: "incident.resolved", incident: { ...old, resolvedAt: new Date() }, monitor: m, slow: true }, m.channelIds, entitlements);
      }
      if (!drift.length) {
        const reason = out.mcp?.changes[0] ?? "Tool schema changed";
        const incident = await repo.openAutoIncident({ organizationId: m.organizationId, monitorId: m.id,
          title: `${m.name}: tool schema changed`, severity: "minor", auto: true, evaluationNote: "mcp-schema-drift" },
          { status: "investigating", body: reason });
        if (incident) await notify(repo, m.organizationId, { kind: "incident.opened", incident, monitor: m, reason, schemaDrift: true }, m.channelIds, entitlements);
      }
    } else if (!out.degraded) {
      for (const incident of drift) if (await repo.resolveIncident(incident.id, "Tool schema alert cleared.")) {
        await notify(repo, m.organizationId, { kind: "incident.resolved", incident: { ...incident, resolvedAt: new Date() }, monitor: m, schemaDrift: true }, m.channelIds, entitlements);
      }
    }
  }
}

async function openSlowIncident(repo: Repo, m: Monitor, latencyMs: number, entitlements: Entitlements, notify: typeof dispatchAlert = dispatchAlert) {
  if (await repo.hasOpenIncident(m.id, true)) return;
  const reason = `${m.slowAlertAfter} consecutive checks slower than ${m.slowThresholdMs} ms (latest ${latencyMs} ms).`;
  const inc = await repo.openAutoIncident(
    { organizationId: m.organizationId, monitorId: m.id, title: `${m.name} is responding slowly`, auto: true, severity: "minor", evaluationNote: `${m.slowAlertAfter} consecutive slow checks` },
    { status: "investigating", body: reason },
  );
  if (!inc) return; // a concurrent check opened it
  // the follow-up clocks are set before the alert goes out, so a slow channel cannot delay them
  await step("reminder schedule", () => repo.scheduleFollowUps(inc, m.projectId));
  await notify(repo, m.organizationId, { kind: "incident.opened", incident: inc, monitor: m, reason, slow: true }, m.channelIds, entitlements);
}

const SUPPRESSED_MAINTENANCE = "suppressed: maintenance";
const SUPPRESSED_DEPENDENCY = "suppressed: the monitor it depends on is down";

/** Is the monitor this one depends on down right now? */
async function dependencyDown(repo: Repo, m: Monitor) {
  if (!m.dependsOnMonitorId) return false;
  const [parent] = await repo.monitorsByIds([m.dependsOnMonitorId]);
  // Registration dates (including expired or unknown dates) do not prove the service is unavailable.
  return parent?.type !== "domain" && parent?.status === "down";
}

/** The short "why did this open" line stored on an incident. */
function evaluation(m: Monitor, regionNote: string | undefined, lateOpen: boolean) {
  const base = lateOpen ? "still failing after the monitor it depends on recovered" : `${consecutive(m)} consecutive failed checks`;
  return regionNote ? `${base}; ${regionNote}` : base;
}

/** An outage that resolved this recently is reopened by a new failure instead of becoming a second incident. */
export const REOPEN_WINDOW_MS = 10 * 60_000;

/** What each region saw on the run that opened an incident, kept with it; null when the run has no region results. */
export function diagnosticsOf(results: RegionResult[]): IncidentDiagnostics | null {
  if (!results.length) return null;
  return {
    checkedAt: new Date().toISOString(),
    regions: results.slice(0, 20).map((r) => ({ region: r.region, ok: r.ok, statusCode: r.statusCode ?? null, latencyMs: r.latencyMs ?? null, error: r.error ? r.error.slice(0, 500) : null, ...(r.diagnosis ? { diagnosis: r.diagnosis } : {}) })),
  };
}

async function openIncident(repo: Repo, m: Monitor, reason: string, evaluationNote: string, entitlements: Entitlements, notify: typeof dispatchAlert = dispatchAlert, diagnostics: IncidentDiagnostics | null = null) {
  // an outage is not blocked by a latency incident: that one is superseded (resolved without a recovery alert)
  for (const slow of await repo.openIncidents(m.id, true)) await repo.resolveIncident(slow.id, "Superseded: the monitor is down.");
  if (await repo.hasOpenIncident(m.id, false)) return;
  // failing again right after a recovery is the same outage: reopen it (an incident a person resolved stays resolved)
  const reopened = await repo.reopenIncident(m.id, new Date(Date.now() - REOPEN_WINDOW_MS), `Failing again. ${reason}`, `reopened: failed again within ${REOPEN_WINDOW_MS / 60_000} minutes of resolving; ${evaluationNote}`, diagnostics);
  if (reopened) {
    // it starts over as unacknowledged: its reminders and escalation are scheduled again and people are told it is back,
    // unless the first alert was muted as flapping
    const history = await alertHistory(repo, reopened);
    // the follow-up clocks restart either way: a muted incident that lasts is still escalated
    await step("reminder schedule", () => repo.scheduleFollowUps({ ...reopened, startedAt: new Date() }, m.projectId));
    if (history.muted && !history.openedAt) return;
    // A monitor that keeps flipping gets at most one alert per window for the same incident, but only while no recovery
    // went out in between: people who were told it recovered must be told it is down again. When the recovery was muted
    // (or never sent) they were not told it recovered, so the "again" alert is skipped and the next recovery is muted too.
    const recoveryWentOut = history.resolvedAt > history.openedAt;
    if (!recoveryWentOut && history.openedAt && Date.now() - history.openedAt < FLAP_WINDOW_MS) {
      if (!history.muted) await markMuted(repo, m, reopened.id, "Another alert for this incident went out in the last 15 minutes");
      return;
    }
    await notify(repo, m.organizationId, { kind: "incident.opened", incident: reopened, monitor: m, reason, reopened: true }, m.channelIds, entitlements);
    return;
  }
  // a monitor that flaps (down, up, down…) gets one down alert per window, not one per flip
  const recent = await repo.hadIncidentSince(m.id, new Date(Date.now() - FLAP_WINDOW_MS));
  const inc = await repo.openAutoIncident(
    { organizationId: m.organizationId, monitorId: m.id, title: m.type === "domain" ? `${m.name}: ${m.domainExpiry?.state === "unknown" ? "domain expiry unknown" : m.domainExpiry?.state === "expired" ? "registration date passed" : "domain renewal needed"}` : `${m.name} is down`, auto: true, evaluationNote, diagnostics },
    { status: "investigating", body: `${consecutive(m)} consecutive failed checks. ${reason}` },
  );
  if (!inc) return; // a concurrent check opened it
  if (recent) {
    // remember the incident was muted so its recovery mail is skipped too
    await markMuted(repo, m, inc.id, "Another incident for this monitor started in the last 15 minutes");
    // it is still followed up: if it lasts, the project's reminders and escalations tell people it is down
    await step("reminder schedule", () => repo.scheduleFollowUps(inc, m.projectId));
    return;
  }
  await step("reminder schedule", () => repo.scheduleFollowUps(inc, m.projectId));
  await notify(repo, m.organizationId, { kind: "incident.opened", incident: inc, monitor: m, reason }, m.channelIds, entitlements);
}

const FLAP_WINDOW_MS = 15 * 60_000;

/** Records that an incident's alerts were held back as flapping; its recovery alert is skipped while this is the latest word. */
async function markMuted(repo: Repo, m: Monitor, incidentId: string, why: string) {
  await repo.logDeliveries([{
    organizationId: m.organizationId, projectId: m.projectId, channelId: null, channelName: "Muted (flapping)", channelType: "none",
    kind: "incident.muted", incidentId, monitorName: m.name, ok: true, status: "skipped", error: why, statusMessage: `suppressed: flapping, ${why[0].toLowerCase()}${why.slice(1)}`,
  }]);
}

type History = { openedAt: number; resolvedAt: number; muted: boolean };
const NO_HISTORY: History = { openedAt: 0, resolvedAt: 0, muted: false };

/**
 * When an incident last alerted (down, recovered), and whether its alerts are muted now: a mute marker newer than the
 * last alert. A later alert (the window passed) lifts the mute, so its recovery goes out. Skipped and failed rows are not
 * alerts. A grouped summary counts as the down alert only when nobody had been told yet, so its repeats neither lift a
 * mute nor extend the window, and as the recovery when it reported this incident recovered. A history that cannot be read
 * counts as "nothing known": alerts are sent rather than lost.
 */
async function alertHistory(repo: Repo, inc: { id: string; organizationId: string }): Promise<History> {
  try {
    const rows = await repo.incidentDeliveries(inc.organizationId, inc.id, null);
    const h = { openedAt: 0, resolvedAt: 0, mutedAt: 0 };
    for (const r of [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
      const at = r.createdAt.getTime();
      if (r.kind === "incident.muted") h.mutedAt = at;
      if (!wasDelivered(r)) continue;
      const covered = isGroupKind(r.kind) ? r.groupedIncidents?.find((i) => i.id === inc.id)?.kind : undefined;
      if (r.kind === "incident.opened" || (covered === "incident.opened" && h.openedAt <= h.resolvedAt)) h.openedAt = at;
      if (r.kind === "incident.resolved" || covered === "incident.resolved") h.resolvedAt = at;
    }
    return { openedAt: h.openedAt, resolvedAt: h.resolvedAt, muted: h.mutedAt > h.openedAt };
  } catch (e) {
    log.error("alert history unavailable, alerting anyway", { err: e });
    return NO_HISTORY;
  }
}

const consecutive = (m: Monitor) => m.failureThreshold;

/** Commit the recovery decision with its incidents before sending any recovery notifications. */
export async function completeRecovery(repo: Repo, m: Monitor, status: "up" | "degraded", consecutiveSlow: number, entitlements: Entitlements = unmetered, notify: typeof dispatchAlert = dispatchAlert) {
  const resolved = await repo.completeRecovery(m, status, consecutiveSlow);
  for (const inc of resolved ?? []) {
    if ((await alertHistory(repo, inc)).muted) continue;
    await notify(repo, m.organizationId, { kind: "incident.resolved", incident: inc, monitor: m }, m.channelIds, entitlements);
  }
  return resolved !== null;
}

/** Resolve a monitor's open incidents: its outage ones, or with `slow` only the automatic latency ones. */
export async function resolveIncident(repo: Repo, m: Monitor, slow = false, entitlements: Entitlements = unmetered, notify: typeof dispatchAlert = dispatchAlert) {
  for (const inc of await repo.openIncidents(m.id, slow)) {
    // false: a concurrent check resolved it first and sent the recovery alert
    if (!(await repo.resolveIncident(inc.id, slow ? "Response time is back under the threshold." : "Checks are passing again."))) continue;
    if ((await alertHistory(repo, inc)).muted) continue;
    await notify(repo, m.organizationId, { kind: "incident.resolved", incident: { ...inc, resolvedAt: new Date() }, monitor: m, ...(slow ? { slow: true as const } : {}) }, m.channelIds, entitlements);
  }
}

/** Heartbeats are due again one interval plus the grace period after the last expected ping. */
export function nextAfter(m: Pick<Monitor, "intervalSec" | "graceSec" | "type">, from = Date.now()) {
  return new Date(from + (m.intervalSec + (m.type === "heartbeat" ? m.graceSec : 0)) * 1000);
}
