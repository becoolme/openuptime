import type { CheckInput } from "./checker";
import type { EnrolledProbe } from "@openuptime/repo";

/** A probe that has not called claim within this window is shown as disconnected and receives no new private jobs. */
export const PROBE_CONNECTED_MS = 15_000;
/** How long a probe has beyond the check's own timeout, counted from the claim, to submit its result. */
export const PROBE_JOB_GRACE_MS = 8_000;
/** How long a job may wait for a free slot on a connected probe; longer than the longest check, so a full round can finish. */
export const PROBE_QUEUE_WAIT_MS = 35_000;
/** How often the coordinator checks the database for a completed job: quickly at first, then less often. */
export const PROBE_WAIT_POLL_MS = 100;
export const PROBE_WAIT_POLL_MAX_MS = 500;
/** Default and maximum jobs handed to one claim call; the probe enforces its own concurrency bound too. */
export const PROBE_CLAIM_DEFAULT = 4;
export const PROBE_CLAIM_MAX = 20;
export const PROBE_LEASE_DEFAULT_SEC = 60;
export const PROBE_LEASE_MAX_SEC = 300;

export type ProbeConnectionState = "connected" | "disconnected" | "revoked";

export const probeConnectionState = (probe: Pick<EnrolledProbe, "lastSeenAt" | "revokedAt">, now = Date.now()): ProbeConnectionState =>
  probe.revokedAt ? "revoked" : probe.lastSeenAt && now - probe.lastSeenAt.getTime() <= PROBE_CONNECTED_MS ? "connected" : "disconnected";

/** The safe view of an enrolled probe: never its token or hash, only a short hint for telling tokens apart. */
export function enrolledProbeView(probe: EnrolledProbe, now = Date.now()) {
  return {
    id: probe.id, name: probe.name, region: probe.region, projectId: probe.projectId,
    connection: probeConnectionState(probe, now),
    connected: !probe.revokedAt && !!probe.lastSeenAt && now - probe.lastSeenAt.getTime() <= PROBE_CONNECTED_MS,
    tokenHint: probe.tokenHint, capabilities: probe.capabilities, version: probe.version,
    lastSeenAt: probe.lastSeenAt, lastClaimAt: probe.lastClaimAt, lastResultAt: probe.lastResultAt,
    lastError: probe.lastError, createdAt: probe.createdAt, rotatedAt: probe.rotatedAt, revokedAt: probe.revokedAt,
  };
}

/** The check fields a probe needs; mirrors the synchronous probe body so both run the same checker. */
export function probeJobPayload(input: CheckInput): Record<string, unknown> {
  return {
    type: input.type, target: input.target, method: input.method, expectedStatus: input.expectedStatus, timeoutMs: input.timeoutMs,
    keyword: input.keyword ?? null, keywordMode: input.keywordMode ?? "contains", expectedLocation: input.expectedLocation ?? null, headers: input.headers ?? {},
    wsMessage: input.wsMessage ?? null, requestBody: input.requestBody ?? null,
    ...(input.type === "http" && input.captureResponse ? { captureResponse: true } : {}),
    ...(input.type === "http" && input.changePaths?.length ? { changePaths: input.changePaths } : {}),
    ...(input.type === "http" && input.metrics?.length ? { metrics: input.metrics } : {}),
    ...(input.type === "http" && input.jsonAssertions?.length ? { jsonAssertions: input.jsonAssertions } : {}),
    ...(input.type === "http" && input.acceptedStatuses ? { acceptedStatuses: input.acceptedStatuses } : {}),
    ...(input.type === "http" && input.apiFlow?.steps.length ? { apiFlow: input.apiFlow } : {}),
    ...(input.type === "mcp" ? { mcpConfig: input.mcpConfig ?? null, mcpBaseline: input.mcpBaseline ?? null } : {}),
  };
}
