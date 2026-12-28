import { Hono } from "hono";
import type { AppEnv } from "../env";
import type { EnrolledProbe, Repo } from "@openuptime/repo";
import { hashProbeToken, PROBE_TOKEN_PATTERN } from "../probe-protocol";
import { parseProbeAdvertisement, probeReason } from "../probe-info";
import { probeJobResultOf } from "../probe-outcome";
import { PROBE_CLAIM_DEFAULT, PROBE_CLAIM_MAX, PROBE_LEASE_DEFAULT_SEC, PROBE_JOB_GRACE_MS, PROBE_LEASE_MAX_SEC } from "../outbound-probes";

/** The bearer token of an enrolled probe, if present in the expected shape. */
export function probeTokenOf(header: string | undefined): string | null {
  const m = header?.match(/^Bearer\s+(\S+)\s*$/i);
  return m && PROBE_TOKEN_PATTERN.test(m[1]) ? m[1] : null;
}

export async function authenticateProbe(header: string | undefined, repo: Repo): Promise<{ probe: EnrolledProbe; token: string } | null> {
  const token = probeTokenOf(header);
  if (!token) return null;
  const probe = await repo.enrolledProbeByTokenHash(await hashProbeToken(token));
  return probe ? { probe, token } : null;
}

const validInt = (v: unknown, fallback: number, min: number, max: number) =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : fallback;

/** A probe polls this endpoint over its outbound HTTPS connection to claim time-limited private checks. */
export const probeJobs = new Hono<AppEnv>()
  .post("/claim", async (c) => {
    const repo = c.get("repo");
    const auth = await authenticateProbe(c.req.header("authorization"), repo);
    if (!auth) return c.json({ error: "Missing or invalid probe token", code: "invalid_probe_token" }, 401);
    const raw = await c.req.json().catch(() => null);
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    if (raw !== null && (typeof raw !== "object" || Array.isArray(raw))) return c.json({ error: "Expected a JSON object" }, 400);
    // 0 only says the probe is alive: one with every slot in use must not look disconnected.
    const limit = validInt(body.limit, PROBE_CLAIM_DEFAULT, 0, PROBE_CLAIM_MAX);
    const leaseSec = validInt(body.leaseSec, PROBE_LEASE_DEFAULT_SEC, 1, PROBE_LEASE_MAX_SEC);
    const advertised = parseProbeAdvertisement(body);
    const capabilities = advertised?.capabilities ?? auth.probe.capabilities;
    const version = advertised?.version ?? auth.probe.version;
    const now = new Date();
    const alive = await repo.touchEnrolledProbe(auth.probe.id, { at: now, capabilities, version, claimed: limit > 0 });
    if (!alive) return c.json({ error: "Probe was revoked", code: "probe_revoked" }, 401);
    const jobs = limit ? await repo.claimProbeJobs(auth.probe.id, limit, leaseSec, now, PROBE_JOB_GRACE_MS) : [];
    c.header("cache-control", "no-store");
    return c.json({
      jobs: jobs.map((job) => ({
        id: job.id, region: job.region, payload: job.payload, leaseToken: job.leaseToken,
        leaseUntil: job.leaseUntil, expiresAt: job.expiresAt, attempts: job.attempts,
      })),
    });
  })
  .post("/jobs/:id/result", async (c) => {
    const repo = c.get("repo");
    const auth = await authenticateProbe(c.req.header("authorization"), repo);
    if (!auth) return c.json({ error: "Missing or invalid probe token", code: "invalid_probe_token" }, 401);
    const jobId = c.req.param("id");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) return c.json({ error: "Job not found" }, 404);
    const raw = await c.req.json().catch(() => null);
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    if (!body) return c.json({ error: "Expected a JSON object" }, 400);
    const leaseToken = typeof body.leaseToken === "string" ? body.leaseToken : "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(leaseToken)) return c.json({ error: "leaseToken is required" }, 400);
    const result = probeJobResultOf(body.result);
    if (!result) return c.json({ error: "Invalid result" }, 400);
    const now = new Date();
    const outcome = await repo.completeProbeJob({ probeId: auth.probe.id, jobId, leaseToken, result, now });
    if (outcome === "accepted") {
      const error = result.inconclusive ? probeReason(result.error ?? "") || "Probe refused the check" : null;
      await repo.recordEnrolledProbeResult(auth.probe.id, { at: now, error });
      c.header("cache-control", "no-store");
      return c.json({ accepted: true });
    }
    if (outcome === "duplicate") return c.json({ error: "Result already submitted", code: "duplicate_result" }, 409);
    if (outcome === "stale") return c.json({ error: "Lease expired or superseded", code: "stale_lease" }, 409);
    if (outcome === "expired") return c.json({ error: "Job expired", code: "job_expired" }, 410);
    if (outcome === "revoked") return c.json({ error: "Probe was revoked", code: "probe_revoked" }, 403);
    return c.json({ error: "Job not found" }, 404);
  });
