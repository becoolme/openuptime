import { log } from "@openuptime/kit/logger";
import { metrics } from "@openuptime/kit/metrics";
import { runCheck, type CheckInput, type CheckOutcome } from "../../api/src/checker";
import { configureTargetPolicy, targetProblem } from "../../api/src/netguard";
import { OUTBOUND_PROBE_CAPABILITY } from "../../api/src/probe-protocol";
import { parseCheck } from "./handler";
import { parseTargetPolicy, type TargetPolicy } from "./target-policy";
import { PROBE_VERSION } from "./version";

export const OUTBOUND_CONCURRENCY_DEFAULT = 4;
export const OUTBOUND_CONCURRENCY_MAX = 16;
export const OUTBOUND_POLL_MS_DEFAULT = 1000;

export type ClaimedJob = {
  id: string;
  region: string;
  payload: unknown;
  leaseToken: string;
};

export type OutboundProbeOptions = {
  /** Base origin of the OpenUptime API, e.g. https://status.example.com. */
  apiUrl: string;
  token: string;
  concurrency?: number;
  pollMs?: number;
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
  readonly policy: TargetPolicy;
  private readonly token: string;
  private readonly version: string;
  private readonly fetchImpl: typeof fetch;
  private readonly runCheckImpl: (input: CheckInput) => Promise<CheckOutcome>;
  private readonly targetProblemImpl: (type: string, target: string) => Promise<string | null>;
  private readonly logger: Pick<typeof log, "info" | "warn" | "error">;
  private readonly active = new Set<Promise<void>>();
  private stopped = false;
  private starting = false;
  private wake: (() => void) | null = null;

  constructor(o: OutboundProbeOptions) {
    this.apiUrl = o.apiUrl.replace(/\/+$/, "");
    this.token = o.token;
    this.concurrency = Number.isInteger(o.concurrency) && (o.concurrency ?? 0) > 0 ? Math.min(OUTBOUND_CONCURRENCY_MAX, o.concurrency!) : OUTBOUND_CONCURRENCY_DEFAULT;
    this.pollMs = Number.isInteger(o.pollMs) && (o.pollMs ?? 0) > 0 ? o.pollMs! : OUTBOUND_POLL_MS_DEFAULT;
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

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, "content-type": "application/json" };
  }

  private async claim(limit: number): Promise<ClaimedJob[]> {
    const res = await this.fetchImpl(`${this.apiUrl}/api/probe/claim`, {
      method: "POST", redirect: "manual", headers: this.headers(),
      body: JSON.stringify({ limit, leaseSec: 60, capabilities: [OUTBOUND_PROBE_CAPABILITY], version: this.version }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 401 || res.status === 403) {
        // rotated or revoked token: stop polling instead of hammering the API every interval
        this.stopped = true;
        this.logger.error("outbound probe token was rejected; polling stopped", { status: res.status });
      } else this.logger.warn("outbound probe claim refused", { status: res.status });
      return [];
    }
    const body = await res.json().catch(() => null) as { jobs?: unknown } | null;
    if (!Array.isArray(body?.jobs)) return [];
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
    const capacity = this.concurrency - this.active.size;
    if (capacity <= 0) return;
    let jobs: ClaimedJob[];
    try {
      jobs = await this.claim(capacity);
    } catch (e) {
      this.logger.warn("outbound probe could not reach the coordinator", { reason: e instanceof Error ? e.name : "error" });
      return;
    }
    for (const job of jobs) {
      if (this.active.size >= this.concurrency) break;
      const running = this.runJob(job);
      this.active.add(running);
      void running.then(() => this.active.delete(running), () => this.active.delete(running));
    }
  }

  private async submit(job: ClaimedJob, result: unknown): Promise<void> {
    try {
      const res = await this.fetchImpl(`${this.apiUrl}/api/probe/jobs/${encodeURIComponent(job.id)}/result`, {
        method: "POST", redirect: "manual", headers: this.headers(),
        body: JSON.stringify({ leaseToken: job.leaseToken, result }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        this.logger.warn("outbound probe result was not accepted", { status: res.status, jobId: job.id });
      } else await res.body?.cancel().catch(() => {});
    } catch (e) {
      this.logger.warn("outbound probe could not submit a result", { jobId: job.id, reason: e instanceof Error ? e.name : "error" });
    }
  }

  private async runJob(job: ClaimedJob): Promise<void> {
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
      if (!this.stopped) await this.wait(this.pollMs);
    }
    await Promise.allSettled(this.active);
    this.starting = false;
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }
}
