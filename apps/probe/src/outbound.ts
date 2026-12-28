import { log } from "@openuptime/kit/logger";
import { metrics } from "@openuptime/kit/metrics";
import { runCheck, type CheckInput, type CheckOutcome } from "../../api/src/checker";
import { configureTargetPolicy, targetProblem } from "../../api/src/netguard";
import { OUTBOUND_PROBE_CAPABILITY } from "../../api/src/probe-protocol";
import { parseCheck, probeCapabilities } from "./handler";
import { parseTargetPolicy, type TargetPolicy } from "./target-policy";
import { PROBE_VERSION } from "./version";

export const OUTBOUND_CONCURRENCY_DEFAULT = 16;
export const OUTBOUND_CONCURRENCY_MAX = 16;
export const OUTBOUND_POLL_MS_DEFAULT = 1000;
/** Pause between attempts while the API refuses the token. A refusal may be transient (a gateway, a restore), so it is never final. */
export const OUTBOUND_REJECTED_MS_DEFAULT = 60_000;
/** How often a probe with every slot in use still reports that it is alive. */
export const OUTBOUND_HEARTBEAT_MS_DEFAULT = 10_000;
const LEASE_SEC = 60;
/** Pauses before a result is sent again after a network error or a 5xx. */
const SUBMIT_RETRY_MS = [500, 2000];

export type ClaimedJob = {
  id: string;
  region: string;
  payload: unknown;
  leaseToken: string;
};

type RunningJob = ClaimedJob & { claimedAt: number };

export type OutboundProbeOptions = {
  /** Base origin of the OpenUptime API, e.g. https://status.example.com. */
  apiUrl: string;
  token: string;
  concurrency?: number;
  pollMs?: number;
  rejectedMs?: number;
  heartbeatMs?: number;
  policy?: TargetPolicy;
  version?: string;
  fetchImpl?: typeof fetch;
  runCheckImpl?: (input: CheckInput) => Promise<CheckOutcome>;
  targetProblemImpl?: (type: string, target: string) => Promise<string | null>;
  log?: Pick<typeof log, "info" | "warn" | "error">;
};

/**
 * The outbound-only probe: it never listens for scheduler requests. It polls the coordinator over HTTPS, claims
 * time-limited jobs for its own project, runs them with bounded concurrency and submits each result against its lease.
 * Local target restrictions are enforced before any connection is made; payloads, tokens and raw errors are never logged.
 */
export class OutboundProbe {
  readonly apiUrl: string;
  readonly concurrency: number;
  readonly pollMs: number;
  private readonly rejectedMs: number;
  private readonly heartbeatMs: number;
  readonly policy: TargetPolicy;
  private readonly token: string;
  private readonly version: string;
  private readonly fetchImpl: typeof fetch;
  private readonly runCheckImpl: (input: CheckInput) => Promise<CheckOutcome>;
  private readonly targetProblemImpl: (type: string, target: string) => Promise<string | null>;
  private readonly logger: Pick<typeof log, "info" | "warn" | "error">;
  private readonly active = new Set<Promise<void>>();
  private stopped = false;
  private tokenRejected = false;
  private lastClaimAt = 0;
  private starting = false;
  private wake: (() => void) | null = null;

  constructor(o: OutboundProbeOptions) {
    this.apiUrl = o.apiUrl.replace(/\/+$/, "");
    this.token = o.token;
    this.concurrency = Number.isInteger(o.concurrency) && (o.concurrency ?? 0) > 0 ? Math.min(OUTBOUND_CONCURRENCY_MAX, o.concurrency!) : OUTBOUND_CONCURRENCY_DEFAULT;
    this.pollMs = Number.isInteger(o.pollMs) && (o.pollMs ?? 0) > 0 ? o.pollMs! : OUTBOUND_POLL_MS_DEFAULT;
    this.rejectedMs = o.rejectedMs ?? OUTBOUND_REJECTED_MS_DEFAULT;
    this.heartbeatMs = o.heartbeatMs ?? OUTBOUND_HEARTBEAT_MS_DEFAULT;
    this.policy = o.policy ?? parseTargetPolicy(undefined);
    this.version = o.version ?? PROBE_VERSION;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.runCheckImpl = o.runCheckImpl ?? ((input) => runCheck(input));
    this.targetProblemImpl = o.targetProblemImpl ?? targetProblem;
    this.logger = o.log ?? log;
    // the policy applies to the initial target, TCP dials and every HTTP redirect hop
    configureTargetPolicy(this.policy.restricted ? (host, port) => this.policy.allowsHostPort(host, port) : null);
  }

  get inFlight(): number { return this.active.size; }

  /** The API refused the token on the last claim; cleared as soon as one succeeds. */
  get rejected(): boolean { return this.tokenRejected; }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, "content-type": "application/json" };
  }

  /** Claims up to `limit` jobs; 0 only reports that the probe is alive. */
  private async claim(limit: number): Promise<ClaimedJob[]> {
    this.lastClaimAt = Date.now();
    const res = await this.fetchImpl(`${this.apiUrl}/api/probe/claim`, {
      method: "POST", redirect: "manual", headers: this.headers(),
      body: JSON.stringify({ limit, leaseSec: LEASE_SEC, capabilities: [...await probeCapabilities(), OUTBOUND_PROBE_CAPABILITY], version: this.version }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 401 || res.status === 403) {
        // rotated or revoked token: slow down instead of hammering the API every interval, and say so once
        if (!this.tokenRejected) this.logger.error("outbound probe token was rejected; trying again later", { status: res.status, retryMs: this.rejectedMs });
        this.tokenRejected = true;
      } else this.logger.warn("outbound probe claim refused", { status: res.status });
      return [];
    }
    if (this.tokenRejected) this.logger.info("outbound probe token was accepted again");
    this.tokenRejected = false;
    const body = await res.json().catch(() => null) as { jobs?: unknown } | null;
    if (!limit || !Array.isArray(body?.jobs)) return [];
    const out: ClaimedJob[] = [];
    for (const raw of body.jobs) {
      const job = raw as Record<string, unknown> | null;
      if (!job || typeof job.id !== "string" || typeof job.leaseToken !== "string") continue;
      out.push({ id: job.id, region: typeof job.region === "string" ? job.region : "", payload: job.payload, leaseToken: job.leaseToken });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** One claim round, starting jobs up to the concurrency bound. */
  async pollOnce(): Promise<void> {
    if (this.stopped) return;
    const capacity = Math.max(0, this.concurrency - this.active.size);
    // a full probe takes no more work, but must not look disconnected while it runs what it has
    if (!capacity && Date.now() - this.lastClaimAt < this.heartbeatMs) return;
    let jobs: ClaimedJob[];
    try {
      jobs = await this.claim(capacity);
    } catch (e) {
      this.logger.warn("outbound probe could not reach the coordinator", { reason: e instanceof Error ? e.name : "error" });
      return;
    }
    for (const job of jobs) {
      if (this.active.size >= this.concurrency) break;
      const running = this.runJob({ ...job, claimedAt: this.lastClaimAt });
      this.active.add(running);
      void running.then(() => this.active.delete(running), () => this.active.delete(running));
    }
  }

  /** Sends a result, again after a network error or a 5xx while the lease can still be valid. */
  private async submit(job: RunningJob, result: unknown): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      let reason: Record<string, unknown>;
      try {
        const res = await this.fetchImpl(`${this.apiUrl}/api/probe/jobs/${encodeURIComponent(job.id)}/result`, {
          method: "POST", redirect: "manual", headers: this.headers(),
          body: JSON.stringify({ leaseToken: job.leaseToken, result }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) { await res.body?.cancel().catch(() => {}); return; }
        const code = (await res.json().catch(() => null) as { code?: unknown } | null)?.code;
        // the answer to an earlier attempt was lost, not the result itself
        if (attempt && res.status === 409 && code === "duplicate_result") return;
        reason = { status: res.status };
        if (res.status < 500) attempt = SUBMIT_RETRY_MS.length;
      } catch (e) {
        reason = { reason: e instanceof Error ? e.name : "error" };
      }
      const pause = SUBMIT_RETRY_MS[attempt];
      if (pause === undefined || Date.now() + pause >= job.claimedAt + LEASE_SEC * 1000) {
        this.logger.warn("outbound probe could not submit a result", { jobId: job.id, ...reason });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }

  private async runJob(job: RunningJob): Promise<void> {
    const parsed = parseCheck(job.payload);
    if ("error" in parsed) {
      await this.submit(job, { ok: false, inconclusive: true, error: "Invalid probe job payload" });
      return;
    }
    const input = parsed.input;
    if (!(input.type === "tcp" || (input.type === "http" && (input.method || "GET") === "GET" && !input.apiFlow?.steps?.length))) {
      metrics.inc("openuptime_probe_refused_total", 1, { reason: "policy" });
      await this.submit(job, { ok: false, inconclusive: true, error: "This probe only runs HTTP GET and TCP checks" });
      return;
    }
    if (!this.policy.allows(input.type, input.target)) {
      metrics.inc("openuptime_probe_refused_total", 1, { reason: "policy" });
      await this.submit(job, { ok: false, inconclusive: true, error: "Target is not allowed by this probe" });
      return;
    }
    let blocked: string | null;
    try {
      blocked = await this.targetProblemImpl(input.type, input.target);
    } catch {
      blocked = "Target could not be validated";
    }
    if (blocked) {
      metrics.inc("openuptime_probe_refused_total", 1, { reason: "target" });
      await this.submit(job, { ok: false, inconclusive: true, error: "Target is not allowed by this probe" });
      return;
    }
    try {
      const outcome = await this.runCheckImpl(input);
      // a target or redirect refused by the local policy is inconclusive, not a target outage
      if (!outcome.ok && outcome.diagnosis?.kind === "blocked") {
        metrics.inc("openuptime_probe_refused_total", 1, { reason: "target" });
        await this.submit(job, { ok: false, inconclusive: true, error: "Target is not allowed by this probe" });
        return;
      }
      metrics.inc("openuptime_probe_checks_total", 1, { type: input.type, outcome: outcome.ok ? "ok" : outcome.inconclusive ? "inconclusive" : "failed" });
      await this.submit(job, outcome);
    } catch {
      // Never log the raw error: it can echo targets, headers or request bodies.
      this.logger.error("outbound probe check failed", { jobId: job.id, type: input.type });
      await this.submit(job, { ok: false, inconclusive: true, error: "Probe check failed" });
    }
  }

  /** Claims and runs until no job is in flight (used by tests and one-shot runs). */
  async runUntilIdle(): Promise<void> {
    while (!this.stopped) {
      await this.pollOnce();
      if (!this.active.size) break;
      await Promise.allSettled(this.active);
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.wake === finish) this.wake = null;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.wake = finish;
    });
  }

  /** Polls continuously; the returned promise settles only after stop() and in-flight jobs finish. */
  async start(): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    while (!this.stopped) {
      await this.pollOnce();
      if (!this.stopped) await this.wait(this.tokenRejected ? this.rejectedMs : this.pollMs);
    }
    await Promise.allSettled(this.active);
    this.starting = false;
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }
}
