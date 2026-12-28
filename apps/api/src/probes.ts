import { log } from "@openuptime/kit/logger";
import { inc, setGauge } from "./metrics";
import { prepareMcpOAuth, addOAuthTiming } from "./mcp-oauth";
import { mcpToolsEqual } from "./mcp-monitor-schema";
import { mcpObservationSchema } from "./mcp-config";
import { readCapped } from "./netguard";
import { sanitizeDiagnosis, sanitizeSteps } from "./diagnosis";
import { HTTP_REQUEST_CAPABILITY } from "./http-request";
import { BODY_CHANGES_CAPABILITY, FIELD_CHANGES_CAPABILITY, fieldValuesSchema, canonicalValue } from "./field-changes";
import { JSON_ASSERT_CAPABILITY, JSON_ASSERT_V2_CAPABILITY, needsAssertV2 } from "./json-assert";
import { STATUS_SPEC_CAPABILITY } from "./status-spec";
import { isPatternMode, KEYWORD_REGEX_CAPABILITY } from "./keyword";
import { API_FLOW_CAPABILITY } from "./api-flow";
import { ICMP_PING_CAPABILITY } from "./ping";
import type { Monitor, RegionResult, Repo } from "@openuptime/repo";
import { runCheck, type CheckInput, type CheckOutcome } from "./checker";
import { ENVELOPE_HEADER, MCP_MONITOR_CAPABILITY, SIGNATURE_HEADER, TIMESTAMP_HEADER, signProbe, signProbeEnvelope } from "./probe-protocol";
import { AUTO, REGION_ID, REGION_NAMES, effectiveRegions } from "./regions";

/**
 * Remote probes. A region is one or more HTTP endpoints (apps/probe, deployed to several places) that run one check on
 * request and answer with its outcome. Which regions and probe instances exist is deployment configuration:
 *
 *   PROBE_REGIONS = {
 *     "us-east":"https://probe.example.app/api/probe/us-east",
 *     "eu-central":{"url":"…","name":"Frankfurt"},
 *     "us-west":[{"url":"https://probe-1.example.app/"},{"url":"https://probe-2.example.app/"}]
 *   }
 *   PROBE_SECRET  = shared secret the probes verify requests with
 *
 * A region may list several probe instances: `instances` (or `urls`) on its object, or an array as the region's value.
 * An entry is a URL string or `{ "url": "…" }`; `private: true` marks the region and all its probes as private. Existing
 * single-endpoint configuration is unchanged.
 *
 * Nothing configured means only `auto` (the scheduler's own location), exactly as before.
 */
export type ProbeInstance = { id: string; url: string; private?: boolean };
export type ProbeRegion = { id: string; name: string; url: string; private?: boolean; instances: ProbeInstance[] };

let regions = new Map<string, ProbeRegion>();
let secret = "";
let configured: string | undefined;

const MAX_INSTANCES_PER_REGION = 64;

type ParsedRegion = { region: ProbeRegion; problems: string[] };

function parseRegion(id: string, value: unknown): ParsedRegion | { problems: string[] } {
  const problems: string[] = [];
  const wrapper = typeof value === "string" ? { url: value }
    : value && typeof value === "object" ? (Array.isArray(value) ? {} : value as Record<string, unknown>) : null;
  if (!wrapper) return { problems: [`${id}: expected a URL, an object or a list of probe URLs`] };
  let rawInstances: unknown[] | null = null;
  if (Array.isArray(value)) rawInstances = value;
  else if (Array.isArray(wrapper.instances)) rawInstances = wrapper.instances;
  else if (Array.isArray(wrapper.urls)) rawInstances = wrapper.urls;
  else if (typeof wrapper.url === "string") rawInstances = [wrapper];
  if (!rawInstances || !rawInstances.length) return { problems: [`${id}: url is not a valid URL`] };
  if (rawInstances.length > MAX_INSTANCES_PER_REGION) problems.push(`${id}: at most ${MAX_INSTANCES_PER_REGION} probe instances are allowed; extra entries were ignored`);
  const wrapperPrivate = wrapper.private === true;
  const name = typeof wrapper.name === "string" && wrapper.name.trim() ? wrapper.name.trim().slice(0, 60) : (REGION_NAMES[id] ?? id);
  const urls = new Map<string, boolean>();
  for (const item of rawInstances.slice(0, MAX_INSTANCES_PER_REGION)) {
    const entry = typeof item === "string" ? { url: item } : item && typeof item === "object" && !Array.isArray(item) ? item as { url?: unknown; private?: unknown } : null;
    const url = typeof entry?.url === "string" ? entry.url.trim() : "";
    let u: URL;
    try { u = new URL(url); } catch { problems.push(`${id}: url is not a valid URL`); continue; }
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) { problems.push(`${id}: url must use https`); continue; }
    const isPrivate = wrapperPrivate || (entry as { private?: unknown }).private === true;
    const href = u.toString();
    const previous = urls.get(href);
    if (previous !== undefined) {
      if (previous !== isPrivate) problems.push(`${id}: probe instances must share the same private scope`);
      else problems.push(`${id}: duplicate probe URL`);
      continue;
    }
    urls.set(href, isPrivate);
  }
  if (!urls.size) return { problems };
  const scopes = new Set(urls.values());
  if (scopes.size > 1) return { problems: [...problems, `${id}: probe instances must share the same private scope`] };
  const isPrivate = urls.values().next().value === true;
  const instances: ProbeInstance[] = [...urls.entries()].map(([url, priv], i) => ({ id: `${id}#${i + 1}`, url, ...(priv ? { private: true } : {}) }));
  return {
    problems,
    region: { id, name, url: instances[0].url, ...(isPrivate ? { private: true } : {}), instances },
  };
}

/** Parses `PROBE_REGIONS`. Entries that cannot be used are reported in `problems` and left out. */
export function parseProbeRegions(raw: string | undefined): { regions: ProbeRegion[]; problems: string[] } {
  const out: ProbeRegion[] = [];
  const problems: string[] = [];
  if (!raw?.trim()) return { regions: out, problems };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { regions: out, problems: ["PROBE_REGIONS is not valid JSON"] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { regions: out, problems: ["PROBE_REGIONS must be a JSON object of region id to URL"] };
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (id === AUTO || !REGION_ID.test(id)) { problems.push(`${id}: not a valid region id (lowercase letters, digits and dashes, 2 to 24 characters, not "auto")`); continue; }
    const result = parseRegion(id, value);
    problems.push(...result.problems);
    if ("region" in result) out.push(result.region);
  }
  return { regions: out, problems };
}

type ProbeState = {
  inFlight: number;
  lastUsedSeq: number;
  ready: boolean | null;
  checkedAt: number;
  lastContactAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
  busyUntil: number;
  capabilities: string[] | null;
  capabilitiesAt: number;
  version: string | null;
};
const states = new Map<string, ProbeState>();
let useSeq = 0;

function stateOf(instance: ProbeInstance): ProbeState {
  let state = states.get(instance.id);
  if (!state) {
    state = { inFlight: 0, lastUsedSeq: 0, ready: null, checkedAt: 0, lastContactAt: null, lastSuccessAt: null, lastFailureAt: null, lastError: null, busyUntil: 0, capabilities: null, capabilitiesAt: 0, version: null };
    states.set(instance.id, state);
  }
  return state;
}

/** Env values are constant per deployment, so a module-level config is safe in a Worker isolate; parsed once. */
export function configureProbes(env: { PROBE_REGIONS?: string; PROBE_SECRET?: string }) {
  const key = `${env.PROBE_REGIONS ?? ""}\u0000${env.PROBE_SECRET ?? ""}`;
  if (key === configured) return;
  configured = key;
  states.clear();
  useSeq = 0;
  const parsed = parseProbeRegions(env.PROBE_REGIONS);
  for (const p of parsed.problems) log.warn(`probes: ${p}`);
  secret = env.PROBE_SECRET?.trim() ?? "";
  if (parsed.regions.length && !secret) log.warn("probes: PROBE_REGIONS is set but PROBE_SECRET is not; regions stay disabled");
  regions = new Map(secret ? parsed.regions.map((r) => [r.id, r] as const) : []);
}

/** The regions a monitor may use here, `auto` first. */
export function availableRegions(): { id: string; name: string }[] {
  return [{ id: AUTO, name: "Auto" }, ...[...regions.values()].map(({ id, name }) => ({ id, name }))];
}

export const usesOnlyPrivateProbes = (type: string, ids: string[]) => type === "mcp" && ids.length > 0 && ids.every(id => regions.get(id)?.private === true);

export const isRegionConfigured = (id: string) => id === AUTO || regions.has(id);

/** What running a check in one region came to: an outcome, or that the region could not be asked at all. */
export type RegionRun = { region: string; outcome: CheckOutcome } | { region: string; unreachable: string; uncertain?: true };

const outcomeOf = (v: unknown): CheckOutcome | null => {
  const o = v as { ok?: unknown; statusCode?: unknown; latencyMs?: unknown; error?: unknown; mcp?: unknown; degraded?: unknown; diagnosis?: unknown; steps?: unknown; fieldValues?: unknown } | null;
  if (!o || typeof o.ok !== "boolean") return null;
  // a probe's diagnosis is checked and cut to size like everything else it sends; older probes send none
  const diagnosis = o.ok ? undefined : sanitizeDiagnosis(o.diagnosis);
  const steps = sanitizeSteps(o.steps);
  return {
    ...(diagnosis ? { diagnosis } : {}),
    ...(steps ? { steps } : {}),
    ...(o.ok && o.fieldValues && fieldValuesSchema.safeParse(o.fieldValues).success ? { fieldValues: fieldValuesSchema.parse(o.fieldValues) } : {}),
    ok: o.ok,
    ...(typeof o.degraded === "boolean" ? { degraded: o.degraded } : {}),
    ...(o.mcp && mcpObservationSchema.safeParse(o.mcp).success ? { mcp: mcpObservationSchema.parse(o.mcp) } : {}),
    ...(typeof o.statusCode === "number" ? { statusCode: o.statusCode } : {}),
    ...(typeof o.latencyMs === "number" ? { latencyMs: o.latencyMs } : {}),
    ...(typeof o.error === "string" ? { error: o.error.slice(0, 500) } : {}),
  };
};

/**
 * Run a check from `region`. A probe that cannot be reached, refuses us or answers nonsense is `unreachable`: that says
 * nothing about the target, so callers must not count it as a failed check.
 */
const CAPABILITY_TTL_MS = 30_000;
const HEALTH_TTL_MS = 15_000;
const HEALTH_TIMEOUT_MS = 5000;
const BUSY_COOLDOWN_MS = 3000;
/** How long a probe may take beyond the check's own timeout. */
const DISPATCH_GRACE_MS = 8000;
/** Forgets positive capability answers and probe health (tests, and a configuration reload). */
export function resetProbeCapabilities() { states.clear(); useSeq = 0; }

export type CapabilityNeed = { capability: string; reason: string };
export function capabilityNeeds(input: Pick<CheckInput, "type" | "method" | "requestBody" | "acceptedStatuses" | "keyword" | "keywordMode" | "jsonAssertions" | "changePaths" | "apiFlow">): CapabilityNeed[] {
  const needs: CapabilityNeed[] = [];
  if (input.type === "mcp") needs.push({ capability: MCP_MONITOR_CAPABILITY, reason: "Probe upgrade required for MCP monitoring" });
  if (input.type === "http" && (input.requestBody || !["GET", "HEAD", "POST"].includes(input.method))) needs.push({ capability: HTTP_REQUEST_CAPABILITY, reason: "Probe upgrade required for HTTP request bodies and methods" });
  if (input.type === "http" && input.changePaths?.includes("$")) needs.push({ capability: BODY_CHANGES_CAPABILITY, reason: "Probe upgrade required for whole-response change alerts" });
  if (input.type === "http" && input.changePaths?.length) needs.push({ capability: FIELD_CHANGES_CAPABILITY, reason: "Probe upgrade required for field change alerts" });
  if (input.type === "http" && input.jsonAssertions?.length) needs.push({ capability: JSON_ASSERT_CAPABILITY, reason: "Probe upgrade required for JSON assertions" });
  if (input.type === "http" && input.jsonAssertions?.some(needsAssertV2)) needs.push({ capability: JSON_ASSERT_V2_CAPABILITY, reason: "Probe upgrade required for typed JSON assertions and assertions limited to a status" });
  if (input.type === "http" && input.acceptedStatuses) needs.push({ capability: STATUS_SPEC_CAPABILITY, reason: "Probe upgrade required for status lists and ranges" });
  if (input.keyword && isPatternMode(input.keywordMode)) needs.push({ capability: KEYWORD_REGEX_CAPABILITY, reason: "Probe upgrade required for keyword patterns" });
  if (input.type === "http" && input.apiFlow?.steps.length) needs.push({ capability: API_FLOW_CAPABILITY, reason: "Probe upgrade required for multi-step API checks" });
  // a probe offers ping only where it can send ICMP: an old probe and one without permission are told apart by nobody
  if (input.type === "ping") needs.push({ capability: ICMP_PING_CAPABILITY, reason: "This probe cannot run ping checks" });
  return needs;
}

/** Could repeating this check duplicate a side effect? Only reads and connection checks are safe to try on another probe. */
export function isReplaySafe(input: Pick<CheckInput, "type" | "method" | "requestBody" | "apiFlow" | "wsMessage">): boolean {
  if (input.type === "http") return (input.method === "GET" || input.method === "HEAD") && !input.requestBody && !input.apiFlow?.steps?.length;
  if (input.type === "tcp" || input.type === "ping") return true;
  if (input.type === "websocket") return !input.wsMessage;
  return false;
}

/** Removes probe URLs, addresses, secrets and control characters before an error becomes operator-visible text. */
function safeErrorText(value: string): string {
  let text = value;
  if (secret) text = text.split(secret).join("[probe]");
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[probe]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[probe]")
    .replace(/\[[0-9a-f:]{2,}\](?::\d+)?/gi, "[probe]")
    .replace(/\blocalhost(?::\d+)?\b/gi, "[probe]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240) || "network error";
}

function fetchFailureReason(error: unknown, timedOut: boolean): { uncertain: boolean; reason: string } {
  const err = error as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } } | null;
  if (timedOut || err?.name === "TimeoutError") return { uncertain: true, reason: "Probe did not answer in time" };
  const code = err?.code ?? err?.cause?.code ?? "";
  const message = `${err?.message ?? ""} ${err?.cause?.message ?? ""}`.trim();
  const beforeDispatch = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_URL"].includes(code);
  const detail = message.includes(code) || !code ? message : code;
  return { uncertain: !beforeDispatch, reason: `Probe unreachable: ${safeErrorText(detail || code || "network error")}` };
}

/** Race a fetch/read against a deadline even when a transport ignores the abort signal; the losing promise is ignored. */
function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout();
      reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }, ms);
    promise.then(
      (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); },
      (error) => { if (settled) return; settled = true; clearTimeout(timer); reject(error); },
    );
  });
}

type HealthResult = { ok: boolean; reason?: string; capabilities?: string[] | null; version?: string | null };

function parseCapabilities(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  return [...new Set(raw.filter((v): v is string => typeof v === "string").map((v) => v.slice(0, 64)))].slice(0, 64);
}

async function checkInstanceHealth(instance: ProbeInstance): Promise<HealthResult> {
  const controller = new AbortController();
  let timedOut = false;
  try {
    return await withDeadline((async (): Promise<HealthResult> => {
      const res = await fetch(instance.url, { redirect: "manual", signal: controller.signal });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, reason: `Probe answered ${res.status}` };
      }
      const raw = await readCapped(res, 4096);
      if (raw === null) return { ok: false, reason: "Probe answered with something that is not a capability list" };
      let body: unknown;
      try { body = JSON.parse(raw); } catch { body = null; }
      const o = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
      if (!o) return { ok: false, reason: "Probe answered with something that is not a capability list" };
      const capabilities = parseCapabilities(o.capabilities);
      // Current probes advertise readiness on the same GET; an older probe without the field is judged by its answer.
      const notReady = o.ready === false || (o.ok === false && !("statusCode" in o) && !("latencyMs" in o));
      if (notReady) {
        const reason = typeof o.error === "string" && o.error.trim() ? safeErrorText(o.error) : "Probe is not ready";
        return { ok: false, reason, capabilities };
      }
      const version = typeof o.version === "string" && o.version.trim() ? o.version.trim().slice(0, 40) : null;
      return { ok: true, capabilities, version };
    })(), HEALTH_TIMEOUT_MS, () => { timedOut = true; controller.abort(); });
  } catch (e) {
    return { ok: false, reason: fetchFailureReason(e, timedOut).reason };
  }
}

async function refreshHealth(instance: ProbeInstance): Promise<HealthResult> {
  const state = stateOf(instance);
  state.checkedAt = Date.now();
  const result = await checkInstanceHealth(instance);
  const now = Date.now();
  if (result.ok) {
    state.ready = true;
    state.lastContactAt = now;
    state.lastSuccessAt = now;
    state.lastError = null;
    state.version = result.version ?? null;
    state.capabilities = result.capabilities ?? null;
    state.capabilitiesAt = now;
  } else {
    state.ready = false;
    state.lastFailureAt = now;
    state.lastError = result.reason ?? "Probe is not ready";
    if (result.capabilities !== undefined) {
      state.capabilities = result.capabilities;
      state.capabilitiesAt = now;
    }
  }
  return result;
}

async function ensureCapabilities(instance: ProbeInstance, needs: CapabilityNeed[], preloaded?: HealthResult): Promise<{ ok: true } | { ok: false; reason: string; missingFeature: boolean }> {
  if (!needs.length) return { ok: true };
  const state = stateOf(instance);
  const now = Date.now();
  // Keep one capability cache per instance. A new advertisement supersedes every earlier positive answer.
  if (!preloaded && state.capabilities && now - state.capabilitiesAt <= CAPABILITY_TTL_MS && needs.every(({ capability }) => state.capabilities!.includes(capability))) {
    return { ok: true };
  }
  const health = preloaded ?? await refreshHealth(instance);
  if (!health.ok) return { ok: false, reason: health.reason ?? "Probe unreachable", missingFeature: false };
  const missing = needs.find(({ capability }) => !health.capabilities?.includes(capability));
  return missing ? { ok: false, reason: missing.reason, missingFeature: true } : { ok: true };
}

type Attempt =
  | { kind: "outcome"; outcome: CheckOutcome }
  | { kind: "before"; reason: string; busy?: boolean; refused?: boolean }
  | { kind: "uncertain"; reason: string };

/** Every way a probe refuses a request before running it. Older probes send some of these without a code. */
const REFUSALS: Record<string, { status: number; failed?: true; busy?: true }> = {
  probe_busy: { status: 429, busy: true },
  probe_not_ready: { status: 503, failed: true },
  bad_signature: { status: 401, failed: true },
  too_large: { status: 413 },
  target_not_allowed: { status: 400 },
  bad_request: { status: 400 },
};
const LEGACY_REFUSALS: Record<string, string> = {
  "Bad or expired signature": "bad_signature",
  "Probe has no PROBE_SECRET configured": "probe_not_ready",
  "Request too large": "too_large",
  "Probe is busy": "probe_busy",
};

function refusalCode(status: number, body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { code, error } = body as { code?: unknown; error?: unknown };
  if (typeof code === "string") return code;
  if (typeof error !== "string") return null;
  // an older probe answers 400 only while validating the request, with nothing but the reason
  return LEGACY_REFUSALS[error] ?? (status === 400 && Object.keys(body).length === 1 ? "bad_request" : null);
}

async function classifyHttpFailure(res: Response): Promise<Attempt> {
  const reason = `Probe answered ${res.status}`;
  // Gateways can return an error or redirect even after the probe ran the check.
  // Only a refusal from the probe protocol confirms that a replacement is safe.
  if (res.status < 400 || res.status > 503) {
    await res.body?.cancel().catch(() => {});
    return { kind: "uncertain", reason };
  }
  const raw = await readCapped(res, 4096);
  let body: unknown = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { /* unconfirmed */ }
  const code = refusalCode(res.status, body);
  const refusal = code && Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : undefined;
  if (!refusal || refusal.status !== res.status) return { kind: "uncertain", reason };
  return { kind: "before", reason, busy: refusal.busy, refused: !refusal.failed && !refusal.busy };
}

function checkPayload(input: CheckInput): string {
  return JSON.stringify({
    nonce: crypto.randomUUID(),
    type: input.type, target: input.target, method: input.method, expectedStatus: input.expectedStatus, timeoutMs: input.timeoutMs,
    keyword: input.keyword ?? null, keywordMode: input.keywordMode ?? "contains", expectedLocation: input.expectedLocation ?? null, headers: input.headers ?? {},
    wsMessage: input.wsMessage ?? null, requestBody: input.requestBody ?? null,
    ...(input.type === "http" && input.changePaths?.length ? { changePaths: input.changePaths } : {}),
    ...(input.type === "http" && input.jsonAssertions?.length ? { jsonAssertions: input.jsonAssertions } : {}),
    ...(input.type === "http" && input.acceptedStatuses ? { acceptedStatuses: input.acceptedStatuses } : {}),
    ...(input.type === "http" && input.apiFlow?.steps.length ? { apiFlow: input.apiFlow } : {}),
    ...(input.type === "mcp" ? { mcpConfig: input.mcpConfig ?? null, mcpBaseline: input.mcpBaseline ?? null } : {}),
  });
}

async function dispatchTo(instance: ProbeInstance, input: CheckInput): Promise<Attempt> {
  const body = checkPayload(input);
  let receivedHeaders = false;
  const ts = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  let timedOut = false;
  try {
    const headers = {
      "content-type": "application/json",
      [TIMESTAMP_HEADER]: String(ts),
      [SIGNATURE_HEADER]: await signProbe(secret, ts, body),
      [ENVELOPE_HEADER]: await signProbeEnvelope(secret, ts, new TextEncoder().encode(body).byteLength),
    };
    return await withDeadline((async (): Promise<Attempt> => {
      const res = await fetch(instance.url, {
        method: "POST",
        redirect: "manual",
        headers,
        body,
        // the probe enforces timeoutMs itself; this also covers a probe that hangs
        signal: controller.signal,
      });
      receivedHeaders = true;
      if (!res.ok) return classifyHttpFailure(res);
      const raw = await readCapped(res, input.type === "mcp" ? 5 * 1024 * 1024 : 64 * 1024);
      if (raw === null) return { kind: "uncertain", reason: "Probe answered with something that is not a result" };
      let answer: unknown;
      try { answer = JSON.parse(raw); } catch { answer = null; }
      // the probe could not even reach the internet: that says nothing about the target, same as a probe we cannot reach
      if ((answer as { inconclusive?: unknown } | null)?.inconclusive === true) return { kind: "uncertain", reason: "Probe is offline" };
      const outcome = outcomeOf(answer);
      if (!outcome || (input.type === "mcp" && !outcome.mcp)) return { kind: "uncertain", reason: "Probe answered with something that is not a result" };
      return { kind: "outcome", outcome };
    })(), input.timeoutMs + DISPATCH_GRACE_MS, () => { timedOut = true; controller.abort(); });
  } catch (e) {
    const failure = fetchFailureReason(e, timedOut);
    return receivedHeaders || failure.uncertain ? { kind: "uncertain", reason: failure.reason } : { kind: "before", reason: failure.reason };
  }
}

function noteSuccess(instance: ProbeInstance) {
  const state = stateOf(instance);
  const now = Date.now();
  state.ready = true;
  state.lastContactAt = now;
  state.lastSuccessAt = now;
  state.lastFailureAt = null;
  state.lastError = null;
  state.busyUntil = 0;
}

function noteBusy(instance: ProbeInstance) {
  const state = stateOf(instance);
  const now = Date.now();
  state.ready = true;
  state.lastContactAt = now;
  state.lastSuccessAt = now;
  state.lastError = null;
  state.busyUntil = now + BUSY_COOLDOWN_MS;
}

function noteFailure(instance: ProbeInstance, reason: string, reachable = false) {
  const state = stateOf(instance);
  const now = Date.now();
  state.ready = false;
  if (reachable) state.lastContactAt = now;
  state.lastFailureAt = now;
  state.lastError = reason;
}

function knownMissing(instance: ProbeInstance, needs: CapabilityNeed[]): boolean {
  if (!needs.length) return false;
  const state = stateOf(instance);
  const now = Date.now();
  if (!state.capabilities || now - state.capabilitiesAt > CAPABILITY_TTL_MS) return false;
  return needs.some(({ capability }) => !state.capabilities!.includes(capability));
}

export async function runInRegion(region: string, input: CheckInput, repo?: Repo): Promise<RegionRun> {
  if (input.type === "mcp" && input.mcpConfig?.oauth) {
    const snapshot = "id" in input && "organizationId" in input ? input as Monitor : undefined;
    const prepared = await prepareMcpOAuth(input, repo, snapshot);
    if ("outcome" in prepared) return prepared.outcome.inconclusive ? { region, unreachable: "OAuth refresh unavailable" } : { region, outcome: prepared.outcome };
    const result = await runInRegion(region, prepared.input, repo);
    return "outcome" in result ? { ...result, outcome: addOAuthTiming(result.outcome, prepared.elapsedMs) } : result;
  }

  if (region === AUTO) {
    const outcome = await runCheck(input, repo);
    return outcome.inconclusive ? { region, unreachable: input.type === "ping" && outcome.error ? outcome.error : "This location is offline" } : { region, outcome };
  }
  const probe = regions.get(region);
  // Every path below that does not produce an outcome from the probe itself counts as unreachable for it.
  // The label is clamped to configured-looking ids, so a stray region string can never grow the registry.
  const probeLabel = REGION_ID.test(region) ? region : "unconfigured";
  const lost = (unreachable: string, uncertain = false): RegionRun => { inc("openuptime_probe_unreachable_total", 1, { region: probeLabel }); return { region, unreachable, ...(uncertain ? { uncertain: true as const } : {}) }; };
  const answered = (outcome: CheckOutcome): RegionRun => { setGauge("openuptime_probe_last_seen_timestamp_seconds", Math.floor(Date.now() / 1000), { region: probeLabel }); return { region, outcome }; };
  if (!probe) return lost("Region is not configured on this deployment");
  const regionPrivate = probe.private === true;
  // Replacement is always confined to this region and the approved network scope.
  const instances = (probe.instances ?? [{ id: `${probe.id}#1`, url: probe.url, ...(regionPrivate ? { private: true } : {}) }])
    .filter((instance) => (instance.private === true) === regionPrivate);
  if (!instances.length) return lost("Region has no eligible probe in its network scope");
  const needs = capabilityNeeds(input);
  const replaySafe = isReplaySafe(input);
  const now = Date.now();
  const healthThisRun = new Map<string, HealthResult>();
  const lastReason = { value: "No eligible probe answered" };
  let attemptReason: string | undefined;
  let missingReason: string | undefined;
  let ambiguousReason: string | undefined;

  // Readiness and capabilities are cached briefly. While a peer is usable, a failed instance is rechecked beside the run,
  // so an endpoint that hangs cannot delay every check of the region; the run after a good answer uses it again.
  const recheck = async (list: ProbeInstance[]) => {
    await Promise.all(list.map(async (instance) => {
      const result = await refreshHealth(instance);
      healthThisRun.set(instance.id, result);
      if (!result.ok) lastReason.value = result.reason ?? "Probe is not ready";
    }));
  };
  const failed = instances.filter((instance) => stateOf(instance).ready === false);
  await recheck(instances.length > 1 ? instances.filter((instance) => {
    const state = stateOf(instance);
    return state.ready === null || (state.ready && now - state.checkedAt > HEALTH_TTL_MS);
  }) : []);
  if (instances.every((instance) => stateOf(instance).ready === false)) {
    await recheck(failed);
  } else {
    // checkedAt moves when a recheck starts, so parallel runs do not repeat it, nor does one the runtime cut short block the next
    for (const instance of failed) if (now - stateOf(instance).checkedAt > HEALTH_TTL_MS) void refreshHealth(instance);
  }

  const eligible = instances.filter((instance) => stateOf(instance).ready !== false);
  if (!eligible.length) return lost(lastReason.value);
  const tried = new Set<string>();
  let attempts = 0;
  let unanswered = 0;
  while (tried.size < eligible.length) {
    // one replacement for a probe that never answered, and no new attempt once a whole one's time is spent on refusals
    if (unanswered >= 2 || (attempts > unanswered && Date.now() - now > input.timeoutMs + DISPATCH_GRACE_MS)) break;
    const remaining = eligible.filter((instance) => !tried.has(instance.id));
    if (!remaining.length) break;
    remaining.sort((a, b) => {
      const sa = stateOf(a), sb = stateOf(b);
      const am = knownMissing(a, needs) ? 1 : 0, bm = knownMissing(b, needs) ? 1 : 0;
      if (am !== bm) return am - bm;
      const ab = sa.busyUntil > Date.now() ? 1 : 0, bb = sb.busyUntil > Date.now() ? 1 : 0;
      if (ab !== bb) return ab - bb;
      if (sa.inFlight !== sb.inFlight) return sa.inFlight - sb.inFlight;
      if (sa.lastUsedSeq !== sb.lastUsedSeq) return sa.lastUsedSeq - sb.lastUsedSeq;
      return a.id.localeCompare(b.id);
    });
    const instance = remaining[0];
    tried.add(instance.id);
    const state = stateOf(instance);
    if (state.ready === false) { lastReason.value = state.lastError ?? "Probe is not ready"; continue; }
    // Reserve before awaiting capability checks so concurrent runs see work already assigned.
    state.inFlight++;
    let attempt: Attempt;
    try {
      let preloaded = healthThisRun.get(instance.id);
      // MCP is always checked against a current advertisement right before a possibly mutating call.
      if (input.type === "mcp" && (!preloaded || !preloaded.ok)) {
        preloaded = await refreshHealth(instance);
        healthThisRun.set(instance.id, preloaded);
      }
      if (preloaded && !preloaded.ok) {
        lastReason.value = preloaded.reason ?? "Probe is not ready";
        continue;
      }
      if (needs.length) {
        const capabilities = await ensureCapabilities(instance, needs, preloaded);
        if (!capabilities.ok) {
          lastReason.value = capabilities.reason;
          if (capabilities.missingFeature) missingReason ??= capabilities.reason;
          continue;
        }
      }
      state.lastUsedSeq = ++useSeq;
      attempt = await dispatchTo(instance, input);
    } finally {
      state.inFlight = Math.max(0, state.inFlight - 1);
    }
    attempts++;
    if (attempt.kind === "outcome") {
      // A target failure is still a real result: never reassign it to look for a passing answer.
      noteSuccess(instance);
      return answered(attempt.outcome);
    }
    if (attempt.kind === "before") {
      lastReason.value = attempt.reason;
      attemptReason = attempt.reason;
      if (attempt.busy) noteBusy(instance);
      else if (attempt.refused) noteSuccess(instance);
      else noteFailure(instance, attempt.reason);
      continue;
    }
    // Ambiguous execution: the probe may have sent the request. Never replay a mutating check on a peer.
    ambiguousReason ??= attempt.reason;
    attemptReason = attempt.reason;
    lastReason.value = attempt.reason;
    noteFailure(instance, attempt.reason);
    if (!replaySafe) return lost(attempt.reason, true);
    unanswered++;
  }
  if (!attempts && !missingReason && !ambiguousReason) return lost(lastReason.value);
  const reason = attemptReason ?? ambiguousReason ?? missingReason ?? lastReason.value;
  return lost(reason, Boolean(ambiguousReason) && !replaySafe);
}

/** One region's line of a run; a failure keeps its diagnosis, for the incident it may open. */
const regionResult = (a: CheckOutcome & { region: string }): RegionResult => ({ region: a.region, ok: a.ok, statusCode: a.statusCode, latencyMs: a.latencyMs, error: a.error, ...(!a.ok && a.diagnosis ? { diagnosis: a.diagnosis } : {}) });

/** One run of a monitor: what each answering region saw, and the single outcome the state machine works with. */
export type Measured = { out: CheckOutcome; results: RegionResult[]; note?: string };

/** A run that could not be carried out from here at all: nothing is recorded for it. */
const inconclusive = (out: CheckOutcome): Measured => ({ out, results: [] });

/**
 * Fold the answers of several regions into one run. With `minFailing` 0 the run fails when a strict majority of the
 * regions that answered failed; otherwise when at least that many did, never asking for more than the regions that
 * answered (so a region that is down itself cannot keep a real outage from alerting). One region's bad route or outage
 * therefore pages nobody unless the monitor asks for it. Regions that could not be asked are left out: that is our
 * problem, not the target's. `null` when nobody answered. `note` says in a few words how the regions voted.
 */
export function combine(runs: RegionRun[], minFailing = 0): Measured | null {
  const answered = runs.flatMap((r) => ("outcome" in r ? [{ region: r.region, ...r.outcome }] : []));
  if (!answered.length) return null;
  const results: RegionResult[] = answered.map(regionResult);
  if (answered.length === 1) {
    const { region: _, ...out } = answered[0];
    if (runs.length > 1) delete out.fieldValues;
    return { out, results };
  }
  const failed = answered.filter((a) => !a.ok);
  const needed = minFailing > 0 ? Math.min(minFailing, answered.length) : Math.floor(answered.length / 2) + 1;
  if (failed.length >= needed) {
    const first = failed[0];
    const why = first.error ?? (first.statusCode ? `HTTP ${first.statusCode}` : "Check failed");
    return {
      out: { ok: false, statusCode: first.statusCode, latencyMs: first.latencyMs, error: `Failed from ${failed.length} of ${answered.length} regions (${first.region}: ${why})` },
      results,
      note: `${failed.length} of ${answered.length} regions failed`,
    };
  }
  const lat = answered.filter((a) => a.ok && a.latencyMs != null).map((a) => a.latencyMs!);
  const latencyMs = lat.length ? Math.round(lat.reduce((n, v) => n + v, 0) / lat.length) : undefined;
  const best = answered.find((a) => a.ok)!;
  return {
    out: { ok: true, statusCode: best.statusCode, latencyMs,
      // Compare only a complete, agreeing set of healthy regions; partial runs must not move the baseline.
      ...(answered.length === runs.length && answered.every(a => a.ok && a.fieldValues && canonicalValue(a.fieldValues) === canonicalValue(best.fieldValues)) ? { fieldValues: best.fieldValues } : {}),
    },
    results,
    ...(failed.length ? { note: `${failed.length} of ${answered.length} regions failed, ${needed} needed` } : {}),
  };
}

/**
 * Run a monitor's check from the regions it asks for. A monitor on `auto` (the default) never touches a probe. If no
 * probe answers, the check falls back to this location so a probe outage cannot blind monitoring. A private check
 * never moves to another trust scope: once a private region is selected and nothing answers, the run is inconclusive and
 * says why.
 */
export async function measure(m: Monitor, repo?: Repo): Promise<Measured> {
  if (m.type === "mcp" && m.mcpConfig?.oauth) {
    const prepared = await prepareMcpOAuth(m, repo, m);
    if ("outcome" in prepared) return { out: prepared.outcome, results: prepared.outcome.inconclusive ? [] : [{ region: AUTO, ...prepared.outcome }] };
    const result = await measure({ ...m, ...prepared.input }, repo);
    return { ...result, out: addOAuthTiming(result.out, prepared.elapsedMs) };
  }
  const regionList = effectiveRegions(m);
  if (regionList.length === 1 && regionList[0] === AUTO) {
    const out = await runCheck(m, repo);
    if (out.inconclusive) return inconclusive(out);
    return { out, results: [regionResult({ region: AUTO, ...out })] };
  }
  const runs = await Promise.all(regionList.map((r) => runInRegion(r, m, repo)));
  const unavailable = runs.flatMap((r) => ("unreachable" in r ? [{ region: r.region, reason: r.unreachable }] : []));
  if (unavailable.length) log.warn("probes unavailable", { monitorId: m.id, unavailable });
  const combined = combine(runs, m.minRegionsFailing);
  if (combined) {
    if (m.type === "mcp") return combineMcp(runs, combined, m);
    return combined;
  }
  const detail = unavailable.length ? ` (${unavailable.map((u) => `${u.region}: ${u.reason}`).join("; ")})` : "";
  // Choosing a private region says where the target may be reached from; `auto` is not one of those places.
  const privateSelected = regionList.some((r) => regions.get(r)?.private === true);
  // A probe may have sent the request before its answer was lost: never replay a mutating check elsewhere.
  const uncertain = runs.some((r) => "unreachable" in r && r.uncertain === true);
  // An unreachable MCP probe must never cause an extra potentially mutating call elsewhere.
  if (m.type === "mcp") {
    const reason = privateSelected
      ? (uncertain ? "No private probe could confirm the result; its execution is uncertain and was not retried" : "No private probe was eligible")
      : "No MCP probe could execute this check";
    return inconclusive({ ok: false, inconclusive: true, error: `${reason}${detail}` });
  }
  if (privateSelected) {
    const reason = uncertain
      ? "No private probe could confirm the result; its execution is uncertain and was not retried"
      : "No private probe was eligible for this check";
    return inconclusive({ ok: false, inconclusive: true, error: `${reason}${detail}` });
  }
  if (uncertain) return inconclusive({ ok: false, inconclusive: true, error: `Probe execution was uncertain and was not retried${detail}` });
  const out = await runCheck(m, repo);
  if (out.inconclusive) return inconclusive(out);
  // A fallback location must not replace the configured regions' field baseline.
  delete out.fieldValues;
  return { out, results: [regionResult({ region: AUTO, ...out })] };
}


function combineMcp(runs: RegionRun[], combined: Measured, m: Monitor): Measured {
  const answered = runs.flatMap(r => "outcome" in r && r.outcome.mcp ? [{ region: r.region, out: r.outcome, mcp: r.outcome.mcp }] : []);
  const chosen = (combined.out.ok ? answered.find(r => r.out.ok && r.out.degraded) ?? answered.find(r => r.out.ok) : answered.find(r => !r.out.ok)) ?? answered[0];
  if (!chosen) return inconclusive({ ok: false, inconclusive: true, error: "MCP probe returned no diagnostics" });
  const timings: Record<string, number> = {};
  for (const r of answered) for (const [stage, ms] of Object.entries(r.mcp.timings)) timings[stage] = Math.max(timings[stage] ?? 0, ms);
  const sameContract = answered.every(r => r.mcp.toolsComplete === true && mcpToolsEqual(r.mcp.tools, chosen.mcp.tools));
  const prefix = (region: string, message: string) => answered.length > 1 ? `[${region}] ${message}`.slice(0, 500) : message;
  const rank = { breaking: 0, warning: 1, info: 2 };
  const drift = answered.flatMap(r => (r.mcp.drift ?? []).map(change => ({ ...change, message: prefix(r.region, change.message) })))
    .sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, 100);
  const changes = answered.flatMap(r => r.mcp.changes.map(change => prefix(r.region, change))).slice(0, 100);
  const observation = { ...chosen.mcp, toolsComplete: sameContract, changes, drift, timings, regions: answered.map(r => ({ region: r.region, ok: r.out.ok, stage: r.mcp.stage, timings: r.mcp.timings, error: r.out.error, degraded: r.out.degraded })) };
  if (!m.mcpBaseline && m.mcpConfig?.schemaCheck && (answered.some(r => !r.out.ok) || !sameContract)) {
    return { ...combined, out: { ...combined.out, ok: false, error: "MCP schema: regions disagree; baseline was not established", mcp: { ...observation, toolsComplete: false, stage: "schema", changes: ["Regions returned different tool schemas or incomplete discovery"] } } };
  }
  return { ...combined, out: { ...combined.out, ...(combined.out.ok && answered.some(r => r.out.ok && r.out.degraded) ? { degraded: true } : {}), mcp: observation } };
}
