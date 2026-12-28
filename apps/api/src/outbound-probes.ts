import type { CheckInput } from "./checker";
import type { EnrolledProbe } from "@openuptime/repo";

/** A probe that has not called claim within this window is shown as disconnected and receives no new private jobs. */
export const PROBE_CONNECTED_MS = 15_000;
/** How long the coordinator waits for a connected probe's result beyond the check's own timeout. */
export const PROBE_JOB_GRACE_MS = 8_000;
/** How often the coordinator checks the database for a completed job. */
export const PROBE_WAIT_POLL_MS = 100;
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

/** Removes URLs, endpoint addresses and control characters from an operator-visible probe error. */
export function redactProbeText(value: string): string {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[target]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[target]")
    .replace(/\[[0-9a-f:]{2,}\](?::\d+)?/gi, "[target]")
    .replace(/\blocalhost(?::\d+)?\b/gi, "[target]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

/** The check fields a probe needs; mirrors the synchronous probe body so both run the same checker. */
export function probeJobPayload(input: CheckInput): Record<string, unknown> {
  return {
    type: input.type, target: input.target, method: input.method, expectedStatus: input.expectedStatus, timeoutMs: input.timeoutMs,
    keyword: input.keyword ?? null, keywordMode: input.keywordMode ?? "contains", expectedLocation: input.expectedLocation ?? null, headers: input.headers ?? {},
    wsMessage: input.wsMessage ?? null, requestBody: input.requestBody ?? null,
    ...(input.type === "http" && input.changePaths?.length ? { changePaths: input.changePaths } : {}),
    ...(input.type === "http" && input.jsonAssertions?.length ? { jsonAssertions: input.jsonAssertions } : {}),
    ...(input.type === "http" && input.acceptedStatuses ? { acceptedStatuses: input.acceptedStatuses } : {}),
    ...(input.type === "http" && input.apiFlow?.steps.length ? { apiFlow: input.apiFlow } : {}),
    ...(input.type === "mcp" ? { mcpConfig: input.mcpConfig ?? null, mcpBaseline: input.mcpBaseline ?? null } : {}),
  };
}
