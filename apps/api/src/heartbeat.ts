import type { Monitor, Repo } from "@openuptime/repo";
import type { Entitlements } from "./entitlements";
import { completeRecovery } from "./scheduler";

/**
 * Counts a ping of a heartbeat monitor: moves its deadline, records a passing check and, once enough pings came in,
 * resolves the outage. False when the monitor is paused and the ping changes nothing.
 */
export async function acceptHeartbeat(repo: Repo, m: Monitor, entitlements: Entitlements): Promise<boolean> {
  if (m.status === "paused") return false;
  const accepted = await repo.recordHeartbeatObservation(m);
  if (!accepted) return false;
  await repo.recordCheck({ monitorId: m.id, ok: true });
  await recoverIfReady(repo, accepted, entitlements);
  return true;
}

/**
 * Accepts the ping of something seen at `seenAt` that may have been counted before its sender lost the answer. A ping
 * already counted is not counted again, which would shorten the recovery threshold, but an unfinished recovery is.
 */
export async function acceptHeartbeatOnce(repo: Repo, m: Monitor, seenAt: Date, entitlements: Entitlements): Promise<void> {
  // the ping's time is bounded by the database clock, which may run a little behind the one `seenAt` came from; reports
  // are at least 10 s apart, so the ping before it stays outside these 5 s. A missed deadline also moves lastCheckedAt,
  // but sets the successes back to 0.
  const counted = !!m.lastCheckedAt && m.lastCheckedAt.getTime() >= seenAt.getTime() - 5_000 && (m.consecutiveSuccesses ?? 0) > 0;
  if (!counted) await acceptHeartbeat(repo, m, entitlements);
  else if (m.status !== "paused") await recoverIfReady(repo, m, entitlements);
}

async function recoverIfReady(repo: Repo, accepted: Monitor, entitlements: Entitlements) {
  const wasDown = accepted.status === "down";
  const ready = (accepted.consecutiveSuccesses ?? 0) >= (accepted.recoveryThreshold ?? 1);
  // the status stays "down" until the incident is resolved, so a failed resolve is retried by the next ping
  if (wasDown && ready) await completeRecovery(repo, accepted, "up", 0, entitlements);
}
