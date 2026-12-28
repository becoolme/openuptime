import { log } from "@openuptime/kit/logger";
import type { AddressInfo } from "node:net";
import { configureNetGuard, configureTargetPolicy } from "../../api/src/netguard";
import { createProbeServer } from "./node-server";
import { OutboundProbe, OUTBOUND_CONCURRENCY_DEFAULT, OUTBOUND_CONCURRENCY_MAX, OUTBOUND_POLL_MS_DEFAULT } from "./outbound";
import { parseTargetPolicy } from "./target-policy";

// A probe on any machine you run:  PROBE_SECRET=… node dist/server.mjs  (or the Docker image), then list its URL in
// the API's PROBE_REGIONS. Or run it outbound-only: OPENUPTIME_URL=… PROBE_TOKEN=… node dist/server.mjs; it then polls
// the coordinator and never needs an inbound connection.
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST || "0.0.0.0";
const region = process.env.PROBE_REGION?.trim() || undefined;
const secret = process.env.PROBE_SECRET?.trim() || undefined;
const outboundUrl = process.env.OPENUPTIME_URL?.trim() || undefined;
const outboundToken = process.env.PROBE_TOKEN?.trim() || undefined;
const policy = parseTargetPolicy(process.env.PROBE_ALLOWED_TARGETS);
const concurrencyRaw = Number(process.env.PROBE_CONCURRENCY ?? OUTBOUND_CONCURRENCY_DEFAULT);
const concurrency = Number.isInteger(concurrencyRaw) && concurrencyRaw >= 1 ? Math.min(OUTBOUND_CONCURRENCY_MAX, concurrencyRaw) : OUTBOUND_CONCURRENCY_DEFAULT;

// Same names as on the API, so the probe's requests look like the scheduler's. Private targets stay refused unless the
// operator of this probe opts in: that is how a probe inside an office or home network checks internal services.
configureNetGuard({ CHECK_USER_AGENT: process.env.CHECK_USER_AGENT, CHECK_SIGNING_KEY: process.env.CHECK_SIGNING_KEY, CHECK_SIGNATURE_AGENT: process.env.CHECK_SIGNATURE_AGENT, ALLOW_PRIVATE_TARGETS: process.env.ALLOW_PRIVATE_TARGETS, OUTBOUND_PROXY: process.env.OUTBOUND_PROXY });
configureTargetPolicy(policy.restricted ? (targetHost, targetPort) => policy.allowsHostPort(targetHost, targetPort) : null);

function outboundUrlProblem(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    if (u.protocol === "https:" || (local && u.protocol === "http:")) return null;
  } catch { /* reported below */ }
  return "OPENUPTIME_URL must be an https:// origin (http:// is accepted for localhost only)";
}
const outboundProblem = outboundToken && !outboundUrl ? "PROBE_TOKEN is set but OPENUPTIME_URL is not; outbound mode is disabled"
  : outboundUrl && !outboundToken ? "OPENUPTIME_URL is set but PROBE_TOKEN is not; outbound mode is disabled"
  : outboundUrl ? outboundUrlProblem(outboundUrl) : null;
const outbound = outboundToken && outboundUrl && !outboundProblem
  ? new OutboundProbe({ apiUrl: outboundUrl, token: outboundToken, concurrency, pollMs: OUTBOUND_POLL_MS_DEFAULT, policy, log })
  : null;

const server = createProbeServer({ secret, region, outbound: outbound ? () => outbound.rejected ? "rejected" : "active" : undefined });
server.listen(port, host, () => log.info("probe listening", { host, port: (server.address() as AddressInfo).port, region: region ?? null, outbound: Boolean(outbound) }));

if (outboundProblem) log.error(outboundProblem);
for (const bad of policy.invalid) log.warn("PROBE_ALLOWED_TARGETS entry is not valid and was ignored", { entry: bad });
if (policy.restricted) log.info("probe target allowlist active", { entries: policy.rules.length });
const outboundRun = outbound
  ? (log.info("outbound probe mode enabled", { concurrency }), outbound.start().catch((e) => log.error("outbound probe stopped", { reason: e instanceof Error ? e.name : "error" })))
  : null;
if (!secret && !outbound) log.warn("PROBE_SECRET and PROBE_TOKEN are not set: every check request will be refused");
else if (secret && secret.length < 16) log.warn("PROBE_SECRET is short: use a long random value (openssl rand -hex 32)");
if (process.env.ALLOW_PRIVATE_TARGETS === "true") log.warn("ALLOW_PRIVATE_TARGETS is on: this probe can reach private and internal addresses");

// a container is stopped with SIGTERM: finish the checks in flight, then leave
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    log.info("probe shutting down", { signal: sig });
    outbound?.stop();
    server.closeIdleConnections();
    void Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      outboundRun ?? Promise.resolve(),
    ]).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 35_000).unref();
  });
}
