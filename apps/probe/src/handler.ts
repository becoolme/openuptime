import { mcpConfigSchema, mcpToolsSchema } from "../../api/src/mcp-config";
import { HTTP_METHODS, HTTP_REQUEST_CAPABILITY, requestBodyProblem } from "../../api/src/http-request";
import { runCheck, type CheckInput } from "../../api/src/checker";
import { BODY_CHANGES_CAPABILITY, FIELD_CHANGES_CAPABILITY, changePathsSchema, fieldConfigProblem } from "../../api/src/field-changes";
import { MONITOR_METRICS_CAPABILITY, metricConfigProblem, monitorMetricsSchema } from "../../api/src/monitor-metric-schema";
import { JSON_ASSERT_CAPABILITY, JSON_ASSERT_V2_CAPABILITY, JSON_ASSERT_V3_CAPABILITY, jsonAssertionsSchema } from "../../api/src/json-assert";
import { KEYWORD_MODES, KEYWORD_REGEX_CAPABILITY, keywordProblem, MAX_KEYWORD_LENGTH } from "../../api/src/keyword";
import { API_FLOW_CAPABILITY, apiFlowSchema } from "../../api/src/api-flow";
import { targetProblem } from "../../api/src/netguard";
import { parseStatusSpec, STATUS_SPEC_CAPABILITY } from "../../api/src/status-spec";
import { ICMP_PING_CAPABILITY, pingAvailable } from "../../api/src/ping";
import { ENVELOPE_HEADER, MAX_SKEW_SEC, MCP_MONITOR_CAPABILITY, SIGNATURE_HEADER, TIMESTAMP_HEADER, probeHeadersPlausible, verifyProbe, verifyProbeEnvelope } from "../../api/src/probe-protocol";
import { HTTP_RESPONSE_PREVIEW_CAPABILITY } from "../../api/src/response-preview";
import { metrics } from "@openuptime/kit/metrics";
import { PROBE_VERSION } from "./version";

/** Any request whose length is not vouched for by a valid envelope signature: every non-MCP check fits. */
export const SMALL_BODY_BYTES = 64 * 1024;
/**
 * Upper bound for a body whose declared length the scheduler signed (MCP schema baselines may occupy up to 4 MiB;
 * the remaining room covers the configuration and headers). Only MCP checks may use more than SMALL_BODY_BYTES.
 */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Checks one probe instance runs at once before it answers 429. Each scheduler run already sends up to 20, and several
 * runs (queue consumers, API replicas) share a probe, so the cap sits well above one run's batch.
 */
export const MAX_CONCURRENT_CHECKS = 64;

let runningChecks = 0;

const seenSignatures = new Map<string, number>();
let nextSignaturePrune = 0;

function pruneSeenSignatures(now: number) {
  for (const [signature, until] of seenSignatures) if (until <= now) seenSignatures.delete(signature);
}

function reserveSignature(timestamp: string, signature: string): (() => void) | null {
  const now = Date.now();
  if (now >= nextSignaturePrune) {
    pruneSeenSignatures(now);
    nextSignaturePrune = now + 30_000;
  }
  const key = signature.toLowerCase();
  if ((seenSignatures.get(key) ?? 0) > now) return null;
  const until = (Number(timestamp) + MAX_SKEW_SEC + 2) * 1000;
  seenSignatures.set(key, until);
  return () => seenSignatures.delete(key);
}

function enterCheck(): boolean {
  if (runningChecks >= MAX_CONCURRENT_CHECKS) return false;
  runningChecks++;
  return true;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** What this probe can run, for the capability answer and for outbound claims alike. */
export async function probeCapabilities(): Promise<string[]> {
  return [
    BODY_CHANGES_CAPABILITY, FIELD_CHANGES_CAPABILITY, HTTP_REQUEST_CAPABILITY, MCP_MONITOR_CAPABILITY, JSON_ASSERT_CAPABILITY,
    JSON_ASSERT_V2_CAPABILITY, JSON_ASSERT_V3_CAPABILITY, STATUS_SPEC_CAPABILITY, KEYWORD_REGEX_CAPABILITY, API_FLOW_CAPABILITY, MONITOR_METRICS_CAPABILITY, HTTP_RESPONSE_PREVIEW_CAPABILITY,
    ...(await pingAvailable() ? [ICMP_PING_CAPABILITY] : []),
  ];
}

/** Outbound mode as the health answers see it: running with an accepted token, or refused by the API. */
export type OutboundState = "active" | "rejected";

/** The scheduler's request, or the reason it is not acceptable. Only the types a probe runs; nothing else is let through. */
export function parseCheck(raw: unknown): { input: CheckInput } | { error: string } {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "Expected a JSON object" };
  if (o.type !== "http" && o.type !== "tcp" && o.type !== "websocket" && o.type !== "mcp" && o.type !== "ping") return { error: "type must be http, tcp, websocket, mcp or ping" };
  if (typeof o.target !== "string" || !o.target || o.target.length > 2048) return { error: "target is required" };
  const method = o.method ?? "GET";
  if (typeof method !== "string" || !(HTTP_METHODS as readonly string[]).includes(method)) return { error: "Unsupported HTTP method" };
  const requestBody = o.requestBody ?? null;
  if (requestBody !== null && typeof requestBody !== "string") return { error: "requestBody must be a string" };
  const problem = requestBodyProblem({ type: o.type, method, requestBody });
  if (problem) return { error: problem };
  const expectedStatus = o.expectedStatus ?? 200;
  if (!Number.isInteger(expectedStatus) || (expectedStatus as number) < 100 || (expectedStatus as number) > 599) return { error: "expectedStatus is out of range" };
  const acceptedStatuses = o.acceptedStatuses ?? null;
  if (acceptedStatuses !== null && (typeof acceptedStatuses !== "string" || "error" in parseStatusSpec(acceptedStatuses))) return { error: "acceptedStatuses is not a valid status list" };
  const timeoutMs = o.timeoutMs ?? 10000;
  if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < (o.type === "mcp" ? 1 : 1000) || (timeoutMs as number) > 30000) return { error: "timeoutMs is outside the permitted range" };
  const keyword = o.keyword ?? null;
  if (keyword !== null && (typeof keyword !== "string" || keyword.length > MAX_KEYWORD_LENGTH)) return { error: "keyword must be a string" };
  const keywordMode = o.keywordMode ?? "contains";
  if (typeof keywordMode !== "string" || !(KEYWORD_MODES as readonly string[]).includes(keywordMode)) return { error: `keywordMode must be ${KEYWORD_MODES.join(", ")}` };
  const keywordInvalid = keyword ? keywordProblem(keyword as string, keywordMode) : null;
  if (keywordInvalid) return { error: keywordInvalid };
  const expectedLocation = o.expectedLocation ?? null;
  if (expectedLocation !== null && (typeof expectedLocation !== "string" || expectedLocation.length > 2048)) return { error: "expectedLocation must be a string" };
  const headers = o.headers ?? {};
  if (typeof headers !== "object" || Array.isArray(headers) || headers === null) return { error: "headers must be an object" };
  const entries = Object.entries(headers as Record<string, unknown>);
  if (entries.length > 50 || entries.some(([k, v]) => typeof v !== "string" || k.length > 100 || v.length > (o.type === "mcp" && k.toLowerCase() === "authorization" ? 8200 : 2000))) return { error: "headers are not acceptable" };
  const captureResponse = o.captureResponse ?? false;
  if (typeof captureResponse !== "boolean" || (captureResponse && o.type !== "http")) return { error: "captureResponse must be a boolean for an HTTP check" };
  const wsMessage = o.wsMessage ?? null;
  if (wsMessage !== null && (typeof wsMessage !== "string" || wsMessage.length > 2000)) return { error: "wsMessage must be a string" };
  const changePaths = changePathsSchema.safeParse(o.changePaths ?? []);
  if (!changePaths.success) return { error: "changePaths are not acceptable" };
  const fieldProblem = fieldConfigProblem({ type: String(o.type), method: String(method), changePaths: changePaths.data });
  if (fieldProblem) return { error: fieldProblem };
  const jsonAssertions = jsonAssertionsSchema.safeParse(o.jsonAssertions ?? []);
  if (!jsonAssertions.success) return { error: "jsonAssertions are not acceptable" };
  const parsedMetrics = monitorMetricsSchema.safeParse(o.metrics ?? []);
  if (!parsedMetrics.success) return { error: "metrics are not acceptable" };
  const metricProblem = metricConfigProblem({ type: String(o.type), method: String(method), metrics: parsedMetrics.data });
  if (metricProblem) return { error: metricProblem };
  const apiFlow = o.type === "http" && o.apiFlow != null ? apiFlowSchema.safeParse(o.apiFlow) : null;
  if (apiFlow && !apiFlow.success) return { error: "apiFlow is not acceptable" };
  const mcpConfig = o.type === "mcp" ? mcpConfigSchema.nullable().safeParse(o.mcpConfig ?? null) : null;
  const mcpBaseline = o.type === "mcp" ? mcpToolsSchema.nullable().safeParse(o.mcpBaseline ?? null) : null;
  if (mcpConfig && !mcpConfig.success) return { error: "Invalid MCP configuration" };
  if (mcpBaseline && !mcpBaseline.success) return { error: "Invalid MCP baseline" };
  // OAuth grants are coordinated centrally so regions never race rotating a refresh token.
  if (mcpConfig?.success && mcpConfig.data?.oauth) return { error: "Resolve MCP OAuth before dispatching to a probe" };
  return {
    input: {
      type: o.type, target: o.target, method, expectedStatus: expectedStatus as number, acceptedStatuses: acceptedStatuses as string | null, timeoutMs: timeoutMs as number,
      keyword: keyword as string | null, keywordMode, expectedLocation: expectedLocation as string | null, headers: Object.fromEntries(entries) as Record<string, string>,
      wsMessage: wsMessage as string | null, requestBody, jsonAssertions: jsonAssertions.data, changePaths: changePaths.data, metrics: parsedMetrics.data,
      ...(captureResponse ? { captureResponse: true } : {}),
      ...(apiFlow?.success ? { apiFlow: apiFlow.data } : {}),
      ...(mcpConfig?.success ? { mcpConfig: mcpConfig.data } : {}),
      ...(mcpBaseline?.success ? { mcpBaseline: mcpBaseline.data } : {}),
    },
  };
}

/** Compares digests, so the time taken says nothing about how much of the secret matched. */
async function sameSecret(given: string | null, expected: string): Promise<boolean> {
  if (!given) return false;
  const digest = async (v: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * One check on request. The same code answers on every platform (Vercel function, plain Node server); only the thin
 * adapters around it differ. Nothing here depends on where it runs, so the region a result comes from is the place the
 * function is deployed to.
 */
export async function handleProbe(req: Request, o: { secret: string | undefined; region?: string; outbound?: () => OutboundState | undefined }): Promise<Response> {
  // Liveness is process-only. Readiness is "can accept signed checks": without a secret this probe refuses every
  // check, so it must not report ready. They are answered at the root (the Node server) and under a Vercel region
  // function (/api/probe/<region>/live); a plain GET elsewhere keeps answering the capability list the scheduler
  // discovers probes with. Metrics need the probe secret as a bearer token, so a public probe does not publish them.
  const path = new URL(req.url).pathname;
  const at = (name: string) => path === `/${name}` || new RegExp(`^/api/probe/[A-Za-z0-9_-]+/${name}$`).test(path);
  const outbound = o.outbound?.();
  if (req.method === "GET" && at("live")) return json(200, { ok: true, region: o.region ?? null, version: PROBE_VERSION });
  if (req.method === "GET" && at("ready")) return !o.secret && outbound === "rejected"
    ? json(503, { ok: false, ready: false, region: o.region ?? null, error: "Probe token was rejected", version: PROBE_VERSION })
    : o.secret || outbound
      ? json(200, { ok: true, ready: true, region: o.region ?? null, version: PROBE_VERSION, ...(outbound ? { outbound: true } : {}) })
      : json(503, { ok: false, ready: false, region: o.region ?? null, error: "Probe has no PROBE_SECRET or PROBE_TOKEN configured", version: PROBE_VERSION });
  if (req.method === "GET" && at("metrics")) {
    if (!o.secret || !(await sameSecret(req.headers.get("authorization"), `Bearer ${o.secret}`))) {
      return json(401, { error: "Send the probe secret as a bearer token" });
    }
    return new Response(metrics.render(), { status: 200, headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" } });
  }
  if (req.method === "GET") return json(200, { ok: true, ready: Boolean(o.secret), region: o.region ?? null, version: PROBE_VERSION, capabilities: await probeCapabilities() });
  if (req.method !== "POST") return json(405, { error: "POST a check to this endpoint", code: "bad_request" });
  if (!o.secret) { metrics.inc("openuptime_probe_refused_total", 1, { reason: "no_secret" }); return json(503, { error: "Probe has no PROBE_SECRET configured", code: "probe_not_ready" }); }
  const declared = req.headers.get("content-length");
  const length = declared !== null && /^\d{1,10}$/.test(declared) ? Number(declared) : null;
  if (length !== null && length > MAX_BODY_BYTES) { metrics.inc("openuptime_probe_refused_total", 1, { reason: "too_large" }); return json(413, { error: "Request too large", code: "too_large" }); }
  // Nothing is buffered for a request that cannot be the scheduler's: stale or missing timestamp, no signature.
  const timestamp = req.headers.get(TIMESTAMP_HEADER), signature = req.headers.get(SIGNATURE_HEADER);
  if (!probeHeadersPlausible({ timestamp, signature })) { metrics.inc("openuptime_probe_refused_total", 1, { reason: "signature" }); return json(401, { error: "Bad or expired signature", code: "bad_signature" }); }
  if (runningChecks >= MAX_CONCURRENT_CHECKS) { metrics.inc("openuptime_probe_refused_total", 1, { reason: "busy" }); return json(429, { error: "Probe is busy", code: "probe_busy" }); }
  // A large body is read only when the scheduler signed its exact length; anyone else gets the small limit.
  const vouched = length !== null && length > SMALL_BODY_BYTES
    && await verifyProbeEnvelope(o.secret, { timestamp, envelope: req.headers.get(ENVELOPE_HEADER), byteLength: length });
  if (length !== null && length > SMALL_BODY_BYTES && !vouched) { metrics.inc("openuptime_probe_refused_total", 1, { reason: "too_large" }); return json(413, { error: "Request too large", code: "too_large" }); }
  const limit = vouched ? length! : SMALL_BODY_BYTES;
  const reader = req.body?.getReader();
  if (!reader) return json(400, { error: "Body is required", code: "bad_request" });
  let bytes = 0;
  let store = new Uint8Array(4096);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) { metrics.inc("openuptime_probe_refused_total", 1, { reason: "too_large" }); return json(413, { error: "Request too large", code: "too_large" }); }
      if (bytes > store.length) {
        const next = new Uint8Array(Math.min(limit, Math.max(bytes, store.length * 2)));
        next.set(store.subarray(0, bytes - value.byteLength));
        store = next;
      }
      store.set(value, bytes - value.byteLength);
    }
  } finally { void reader.cancel().catch(() => {}); }
  const text = new TextDecoder().decode(store.subarray(0, bytes));
  const release = reserveSignature(timestamp!, signature!);
  // Said apart from a bad signature: the first copy of this request may be running, so the scheduler must not reassign it.
  if (!release) { metrics.inc("openuptime_probe_refused_total", 1, { reason: "signature" }); return json(401, { error: "Bad or expired signature", code: "duplicate_request" }); }
  let verified = false;
  try {
    verified = await verifyProbe(o.secret, { timestamp, signature, body: text });
  } finally {
    if (!verified) release();
  }
  if (!verified) { metrics.inc("openuptime_probe_refused_total", 1, { reason: "signature" }); return json(401, { error: "Bad or expired signature", code: "bad_signature" }); }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return json(400, { error: "Body is not valid JSON", code: "bad_request" }); }
  const parsed = parseCheck(raw);
  if ("error" in parsed) return json(400, { error: parsed.error, code: "bad_request" });
  if (bytes > SMALL_BODY_BYTES && parsed.input.type !== "mcp") { metrics.inc("openuptime_probe_refused_total", 1, { reason: "too_large" }); return json(413, { error: "Request too large", code: "too_large" }); }
  if (!enterCheck()) { metrics.inc("openuptime_probe_refused_total", 1, { reason: "busy" }); return json(429, { error: "Probe is busy", code: "probe_busy" }); }
  try {
    // a signed request is still not allowed to aim the probe at a private address
    const blocked = await targetProblem(parsed.input.type, parsed.input.target);
    if (blocked) return json(400, { error: blocked, code: "target_not_allowed" });
    const outcome = await runCheck(parsed.input);
    metrics.inc("openuptime_probe_checks_total", 1, { type: parsed.input.type, outcome: outcome.ok ? "ok" : outcome.inconclusive ? "inconclusive" : "failed" });
    return json(200, outcome);
  } finally {
    runningChecks--;
  }
}
