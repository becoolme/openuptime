import type { EnrolledProbe, ProbeJob, ProbeJobOutcome, ProbeStatus, Repo } from "@openuptime/repo";
import { and, desc, eq, gte, isNull, lte, ne, sql } from "drizzle-orm";
import { type Db, batch, decode, inArray } from "./client";
import * as schema from "./schema";

type ProbeMethods = Pick<Repo,
  | "recordProbeStatus" | "listProbeStatus" | "regionWorkload"
  | "listEnrolledProbes" | "createEnrolledProbe" | "enrolledProbe" | "enrolledProbeByRegion" | "enrolledProbeByTokenHash"
  | "revokeEnrolledProbe" | "rotateEnrolledProbeToken" | "touchEnrolledProbe" | "recordEnrolledProbeResult"
  | "createProbeJob" | "claimProbeJobs" | "completeProbeJob" | "probeJob" | "expireProbeJob">;

const P = schema.enrolledProbe;
const J = schema.probeJob;
const T = schema.probeStatus;

/** The digest that authenticates a probe never leaves the store. */
const probeOf = (row: typeof P.$inferSelect): EnrolledProbe => {
  const { tokenHash: _tokenHash, ...probe } = row;
  return probe;
};
const jobOf = (row: typeof J.$inferSelect): ProbeJob => ({ ...row, result: (row.result ?? null) as ProbeJobOutcome | null });
/** SQLite's scalar max() is null when either side is; an absent field must not erase a known one. */
const newest = (column: string) => sql.raw(`max(coalesce(probe_status.${column}, excluded.${column}), coalesce(excluded.${column}, probe_status.${column}))`);
/** A version 4 UUID evaluated for each updated row. */
const rowUuid = sql.raw("lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))");
/** Closing a job drops its payload, which may hold monitor credentials. */
const closed = { state: "expired" as const, payload: {}, leaseToken: null, leaseUntil: null };
const open = inArray(J.state, ["pending", "leased"]);

/** Status of configured remote probes, and the outbound probes a project enrolls with their jobs. */
export function probeRepo(db: Db): ProbeMethods {
  const scoped = (orgId: string, id: string, scope: string[] | null) =>
    and(eq(P.organizationId, orgId), eq(P.id, id), scope ? inArray(P.projectId, scope) : undefined);
  const find = async (orgId: string, id: string, scope: string[] | null) => {
    const [row] = await db.select().from(P).where(scoped(orgId, id, scope));
    return row ? probeOf(row) : null;
  };
  return {
    async recordProbeStatus(u) {
      const info = u.info;
      const newer = sql`(probe_status.info_observed_at is null or excluded.info_observed_at >= probe_status.info_observed_at)`;
      await db.insert(T).values({
        region: u.region, instance: u.instance,
        lastAttemptAt: u.attemptedAt ?? null, lastSuccessAt: u.succeededAt ?? null, lastFailureAt: u.failedAt ?? null,
        lastFailureReason: u.failedAt ? (u.failureReason ?? null) : null,
        version: info?.version ?? null, capabilities: info?.capabilities ?? null, infoObservedAt: info?.observedAt ?? null,
        updatedAt: new Date(),
      }).onConflictDoUpdate({
        target: [T.region, T.instance],
        set: {
          lastAttemptAt: newest("last_attempt_at"), lastSuccessAt: newest("last_success_at"), lastFailureAt: newest("last_failure_at"),
          lastFailureReason: sql`case when excluded.last_failure_at is not null and (probe_status.last_failure_at is null or excluded.last_failure_at >= probe_status.last_failure_at)
            then excluded.last_failure_reason else probe_status.last_failure_reason end`,
          ...(info ? {
            version: sql`case when ${newer} then excluded.version else probe_status.version end`,
            capabilities: sql`case when ${newer} then excluded.capabilities else probe_status.capabilities end`,
            infoObservedAt: newest("info_observed_at"),
          } : {}),
          updatedAt: sql`excluded.updated_at`,
        },
      });
    },
    async listProbeStatus(regions) {
      if (!regions.length) return [];
      return await db.select().from(T).where(inArray(T.region, regions)) as ProbeStatus[];
    },
    async regionWorkload(orgId, projectId, since) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      const C = schema.checkResult;
      const rows = await db.select({
        region: C.region, checks: sql<number>`count(*)`, failed: sql<number>`sum(case when ${C.ok} then 0 else 1 end)`, last: sql<number>`max(${C.checkedAt})`,
      }).from(C).innerJoin(schema.monitor, eq(schema.monitor.id, C.monitorId))
        .where(and(eq(schema.monitor.organizationId, orgId), inArray(schema.monitor.projectId, ids), gte(C.checkedAt, since), ne(C.region, "auto")))
        .groupBy(C.region);
      return rows.map((r) => ({ region: r.region, checks: Number(r.checks), failed: Number(r.failed), lastCheckAt: r.last == null ? null : new Date(Number(r.last)) }));
    },
    async listEnrolledProbes(orgId, projectId) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      return (await db.select().from(P).where(and(eq(P.organizationId, orgId), inArray(P.projectId, ids))).orderBy(desc(P.createdAt))).map(probeOf);
    },
    async createEnrolledProbe(input) {
      const [row] = await db.insert(P).values(input).onConflictDoNothing().returning();
      return row ? probeOf(row) : null;
    },
    enrolledProbe: find,
    async enrolledProbeByRegion(orgId, projectId, region, options = {}) {
      // An active probe first, then the latest revocation.
      const [row] = await db.select().from(P)
        .where(and(eq(P.organizationId, orgId), eq(P.projectId, projectId), eq(P.region, region), options.includeRevoked ? undefined : isNull(P.revokedAt)))
        .orderBy(sql`${P.revokedAt} is not null`, desc(P.revokedAt)).limit(1);
      return row ? probeOf(row) : null;
    },
    async enrolledProbeByTokenHash(tokenHash) {
      const [row] = await db.select().from(P).where(and(eq(P.tokenHash, tokenHash), isNull(P.revokedAt)));
      return row ? probeOf(row) : null;
    },
    async revokeEnrolledProbe(orgId, id, scope, now = new Date()) {
      const mine = scoped(orgId, id, scope);
      const [, , rows] = await batch(db, [
        db.update(P).set({ revokedAt: now }).where(and(mine, isNull(P.revokedAt))).getSQL(),
        db.update(J).set(closed).where(and(open, inArray(J.probeId, db.select({ id: P.id }).from(P).where(mine)))).getSQL(),
        db.select().from(P).where(mine).getSQL(),
      ]);
      const [row] = decode(P, rows);
      return row ? probeOf(row) : null;
    },
    async rotateEnrolledProbeToken(orgId, id, scope, tokenHash, tokenHint, now = new Date()) {
      const [row] = await db.update(P).set({ tokenHash, tokenHint, rotatedAt: now }).where(and(scoped(orgId, id, scope), isNull(P.revokedAt))).returning();
      return row ? probeOf(row) : null;
    },
    async touchEnrolledProbe(probeId, info) {
      const rows = await db.update(P).set({ lastSeenAt: info.at, capabilities: info.capabilities, version: info.version, ...(info.claimed ? { lastClaimAt: info.at } : {}) })
        .where(and(eq(P.id, probeId), isNull(P.revokedAt))).returning({ id: P.id });
      return rows.length > 0;
    },
    async recordEnrolledProbeResult(probeId, info) {
      await db.update(P).set({ lastResultAt: info.at, lastError: info.error ?? null }).where(eq(P.id, probeId));
    },
    async createProbeJob(input) {
      const [row] = await db.insert(J).values(input).returning();
      return jobOf(row);
    },
    async claimProbeJobs(probeId, limit, leaseSec, now = new Date(), runGraceMs) {
      const max = Math.max(1, Math.min(50, Math.trunc(limit) || 1));
      const lease = Math.max(1, Math.min(300, Math.trunc(leaseSec) || 30));
      const active = sql`exists (select 1 from enrolled_probe where id = ${probeId} and revoked_at is null)`;
      const at = now.getTime();
      const [, rows] = await batch(db, [
        // Expired jobs are closed here so their payloads (and credentials) do not linger.
        db.update(J).set(closed).where(and(eq(J.probeId, probeId), open, lte(J.expiresAt, now), active)).getSQL(),
        // One statement picks and leases the jobs, so two claims never hold the same one. The first claim ends the wait
        // for a slot and starts the time the check itself has; claiming again never extends it.
        sql`update probe_job set state = 'leased', lease_token = ${rowUuid}, lease_until = ${at + lease * 1000}, attempts = attempts + 1
          ${runGraceMs === undefined ? sql`` : sql`, expires_at = case when state = 'pending'
            then ${at + runGraceMs} + coalesce(nullif(cast(json_extract(payload, '$.timeoutMs') as integer), 0), 10000) else expires_at end`}
          where ${active} and id in (select id from probe_job where probe_id = ${probeId} and expires_at > ${at}
            and (state = 'pending' or (state = 'leased' and lease_until <= ${at})) order by created_at, id limit ${max}) returning *`,
      ]);
      return decode(J, rows).map(jobOf).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
    },
    async completeProbeJob(input) {
      const now = input.now ?? new Date();
      const mine = and(eq(J.id, input.jobId), eq(J.probeId, input.probeId));
      // The state is read, and the result stored only if it still holds, inside one transaction.
      const [[probe], jobs, , stored] = await batch(db, [
        db.select({ revoked_at: P.revokedAt }).from(P).where(eq(P.id, input.probeId)).getSQL(),
        db.select().from(J).where(mine).getSQL(),
        db.update(J).set(closed).where(and(mine, open, lte(J.expiresAt, now), sql`exists (select 1 from enrolled_probe where id = ${input.probeId} and revoked_at is null)`)).getSQL(),
        db.update(J).set({ state: "completed", result: input.result as unknown as Record<string, unknown>, completedAt: now, payload: {}, leaseToken: null, leaseUntil: null })
          .where(and(mine, eq(J.state, "leased"), eq(J.leaseToken, input.leaseToken), sql`${J.leaseUntil} > ${now.getTime()}`, sql`${J.expiresAt} > ${now.getTime()}`,
            sql`exists (select 1 from enrolled_probe where id = ${input.probeId} and revoked_at is null)`)).returning({ id: J.id }).getSQL(),
      ]);
      if (stored.length) return "accepted";
      if (!probe) return "not_found";
      if (probe.revoked_at != null) return "revoked";
      const [job] = decode(J, jobs);
      if (!job) return "not_found";
      if (job.state === "completed") return "duplicate";
      return job.state === "expired" || job.state === "cancelled" || job.expiresAt <= now ? "expired" : "stale";
    },
    async probeJob(jobId) {
      const [row] = await db.select({ id: J.id, probeId: J.probeId, state: J.state, result: J.result, expiresAt: J.expiresAt, leaseUntil: J.leaseUntil }).from(J).where(eq(J.id, jobId));
      return row ? { ...row, result: (row.result ?? null) as ProbeJobOutcome | null } : null;
    },
    async expireProbeJob(jobId, now = new Date()) {
      await db.update(J).set(closed).where(and(eq(J.id, jobId), open, lte(J.expiresAt, now)));
    },
  };
}
