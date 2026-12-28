import { checkUserAgent, dialEach, guardedFetch, hostPort, readCapped, targetIsPrivate } from "./netguard";
import { networkLevelError, proberOnline, proberSideError } from "@openuptime/kit/selfcheck";
import { dnsCheck } from "./dns";
import { requestBodyProblem } from "./http-request";
import type { DomainExpiry, Repo, McpConfig, McpToolSchema, McpObservation } from "@openuptime/repo";
import { domainCheck } from "./domain-expiry";
import { mcpCheck } from "./mcp-monitor";
import { prepareMcpOAuth, addOAuthTiming } from "./mcp-oauth";
import { blockchainCheck } from "./blockchain";
import { websocketCheck } from "./websocket";
import { apiFlowCheck } from "./api-flow";
import { pingCheck, pingHost } from "./ping";
import { assertionsForStatus, jsonAssertionProblem, NOT_JSON } from "./json-assert";
import { statusAccepted, statusRule, statusRuleText } from "./status-spec";
import { readFieldValues } from "./field-changes";
import { readMetricValues } from "./monitor-metric-schema";
import { keywordOutcome } from "./keyword";
import type { ApiFlow, ApiStepResult, CheckDiagnosis, JsonAssertion } from "@openuptime/repo";
import { bodyExcerpt, classifyError, DIAG_READ_BYTES, keptHeaders, redactText, safeHops, secretsOf } from "./diagnosis";
import { RESPONSE_PREVIEW_READ_BYTES, responsePreviewOf, type ResponsePreview } from "./response-preview";
import type { FetchHop } from "@openuptime/kit/netguard";

export type CheckInput = {
  type: "http" | "tcp" | "dns" | "heartbeat" | "postgres" | "mysql" | "redis" | "websocket" | "domain" | "mcp" | "evm" | "solana" | "ping";
  target: string;
  mcpConfig?: McpConfig | null;
  mcpBaseline?: McpToolSchema[] | null;
  domainExpiryWarnDays?: number;
  method: string;
  requestBody?: string | null;
  expectedStatus: number;
  /** http: statuses that count as healthy, such as "200-299,401" or "!5xx"; when set it replaces expectedStatus */
  acceptedStatuses?: string | null;
  timeoutMs: number;
  keyword?: string | null;
  keywordMode?: string;
  /** With a redirect status expected: where the redirect must lead (an absolute URL, or a path on the target's own site). */
  expectedLocation?: string | null;
  /** http: checks on the JSON response body, all of which must hold */
  jsonAssertions?: JsonAssertion[];
  changePaths?: string[];
  /** http: numeric JSON fields to read from the same response, with optional threshold rules */
  metrics?: import("@openuptime/repo").MonitorMetric[];
  /** http: further requests made after this one, which can use values read from earlier answers */
  apiFlow?: ApiFlow | null;
  /** http one-shot preview: keep a bounded redacted copy of the response in the outcome without recording it. */
  captureResponse?: boolean;
  headers?: Record<string, string>;
  /** websocket: text sent once the connection is open; the reply must arrive (and match the keyword, when one is set). */
  wsMessage?: string | null;
  dnsRecordType?: "A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS";
  dnsExpectedValue?: string | null;
  dnsMatchMode?: "exact" | "contains";
};
export type CheckOutcome = {
  mcp?: McpObservation;
  fieldValues?: Record<string, import("@openuptime/repo").FieldValue>;
  metricValues?: Record<string, number | null>;
  degraded?: boolean;
  domainExpiry?: DomainExpiry;
  ok: boolean;
  statusCode?: number;
  latencyMs?: number;
  error?: string;
  /** The check could not be carried out from here (the prober itself is offline): nothing to record about the target. */
  inconclusive?: boolean;
  /** On a failure: what kind it was and what the check saw, with credentials removed. Kept with the incident it opens. */
  diagnosis?: CheckDiagnosis;
  /** A multi-step API check: how each request went, in order. */
  steps?: ApiStepResult[];
  /** A bounded redacted response copy, present only for one-shot previews that reached an HTTP response. */
  responsePreview?: ResponsePreview;
};

/** How much of a response is read when looking for a keyword. A larger body is not downloaded further. */
export const MAX_BODY_BYTES = 1_000_000;

/** Where a thrown fetch error carries the hops that answered before it. */
const HOPS = Symbol("hops");

export async function runCheck(m: CheckInput, repo?: Repo): Promise<CheckOutcome> {
  const started = Date.now();
  try {
    switch (m.type) {
      case "mcp": {
        const snapshot = "id" in m && "organizationId" in m ? m as import("@openuptime/repo").Monitor : undefined;
        const prepared = await prepareMcpOAuth(m, repo, snapshot);
        if ("outcome" in prepared) return prepared.outcome;
        return addOAuthTiming(await mcpCheck(prepared.input), prepared.elapsedMs);
      }
      case "evm":
      case "solana": return await blockchainCheck(m, started);
      case "domain": return await domainCheck(repo, m);
      case "http": {
        if (m.apiFlow?.steps?.length) return await apiFlowCheck({ ...m, apiFlow: m.apiFlow }, started);
        const seen: Seen | undefined = m.captureResponse ? {} : undefined;
        const outcome = await httpCheck(m, started, seen);
        return m.captureResponse && seen?.body !== undefined
          ? { ...outcome, responsePreview: responsePreviewOf(seen.body, secretsOf(m.target, m.headers)) }
          : outcome;
      }
      case "dns": return await dnsCheck(m, started);
      case "tcp": return await tcpCheck(m, started);
      case "postgres": return await postgresCheck(m, started);
      case "mysql": return await mysqlCheck(m, started);
      case "redis": return await redisCheck(m, started);
      case "websocket": return await websocketCheck(m, started);
      case "ping": return await pingCheck(m, started);
      default: return { ok: false, latencyMs: Date.now() - started, error: "unsupported type" };
    }
  } catch (e) {
    const latencyMs = Date.now() - started;
    const redirects = (e as { [HOPS]?: CheckDiagnosis["redirects"] } | null)?.[HOPS];
    const failed: CheckOutcome = { ok: false, latencyMs, error: describe(e), diagnosis: { kind: classifyError(e), timings: { totalMs: latencyMs }, ...(redirects ? { redirects } : {}) } };
    return (await proberFault(m, e)) ? { ...failed, inconclusive: true } : failed;
  }
}

/** The host a check dials, or null when it has none of its own (dns checks ask a public resolver, not the target). */
function dialedHost(m: CheckInput): string | null {
  try {
    if (m.type === "http" || m.type === "websocket" || m.type === "mcp" || m.type === "evm" || m.type === "solana") return new URL(m.target).hostname;
    if (m.type === "dns" || m.type === "heartbeat") return null;
    if (m.type === "ping") return pingHost(m.target);
    return hostPort(m.target, 1)?.hostname ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether a thrown failure is the prober's fault: its own network stack refused on every address tried (no IPv6 route…),
 * or it cannot reach any well-known site. Internal targets, judged by the addresses they resolve to, are never doubted
 * this way: a private network can be fine while the internet is not.
 */
async function proberFault(m: CheckInput, e: unknown): Promise<boolean> {
  if (!networkLevelError(e)) return false;
  if (proberSideError(e)) return true;
  const host = dialedHost(m);
  if (host && (await targetIsPrivate(host))) return false;
  return !(await proberOnline());
}

/** Statuses that send the client elsewhere: when one of them is expected, the redirect itself is what gets checked. */
export const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

/** Where `location` leads from `base`, as an absolute URL; null when it cannot be read as one. */
function resolveUrl(location: string, base: string): string | null {
  if (!location) return null; // an empty reference would resolve to the base itself
  try { return new URL(location, base).href; } catch { return null; }
}

/** What a passing request answered, for a later step of an API flow to read values from. */
export type Seen = { body?: string; headers?: Headers };

export async function httpCheck(m: CheckInput, started: number, seen?: Seen): Promise<CheckOutcome> {
  const problem = requestBodyProblem(m);
  if (problem) return { ok: false, error: problem };
  const headers = new Headers({ "user-agent": checkUserAgent(), accept: "*/*", ...m.headers });
  // The runtime owns framing: user-provided lengths can disagree with UTF-8 bytes.
  headers.delete("content-length");
  const rule = statusRule(m);
  // a list that accepts a redirect wants the redirect itself checked, not where it leads
  const expectRedirect = REDIRECT_STATUSES.some((s) => statusAccepted(rule, s));
  const hops: FetchHop[] = [];
  let res: Response;
  let url: string;
  try {
    ({ res, url } = await guardedFetch(
      m.target,
      { method: m.method, body: m.requestBody || undefined, signal: AbortSignal.timeout(m.timeoutMs), headers },
      { follow: !expectRedirect, protectBody: true, sign: true, trace: hops },
    ));
  } catch (e) {
    // the hops that did answer before a later one failed still tell where the request went
    const secrets = secretsOf(m.target, m.headers);
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { [HOPS]: safeHops(hops, secrets) });
  }
  const firstByteMs = Date.now() - started;
  // what a failing check keeps: built only on failure, from values with the monitor's own credentials taken out
  const fail = (kind: CheckDiagnosis["kind"], error: string, latencyMs: number, body?: string): CheckOutcome => {
    const secrets = secretsOf(m.target, m.headers);
    if (seen && body !== undefined) seen.body = body;
    const diagnosis: CheckDiagnosis = { kind, timings: { firstByteMs, totalMs: latencyMs } };
    const redirects = safeHops(hops, secrets);
    if (redirects) diagnosis.redirects = redirects;
    const kept = keptHeaders(res.headers, url, secrets);
    if (kept) diagnosis.headers = kept;
    const excerpt = body != null ? bodyExcerpt(body, secrets) : undefined;
    if (excerpt) diagnosis.body = excerpt;
    return { ok: false, statusCode: res.status, latencyMs, 
      // only a preview shows its error to whoever typed the form; the broad patterns would also hide ordinary long URL paths
      error: m.captureResponse ? redactText(error, secrets) : error, diagnosis };
  };
  // when redirects were followed, say where we ended up: a 404 usually comes from the final hop, not the URL typed
  const where = url !== m.target ? ` at ${url}` : "";
  const statusOk = statusAccepted(rule, res.status);
  if (statusOk && expectRedirect && m.expectedLocation && REDIRECT_STATUSES.includes(res.status)) {
    const got = resolveUrl(res.headers.get("location") ?? "", url);
    const want = resolveUrl(m.expectedLocation, m.target);
    if (got !== want) {
      const body = m.captureResponse && m.method !== "HEAD" ? await readCapped(res, RESPONSE_PREVIEW_READ_BYTES).catch(() => undefined) : undefined;
      if (body === undefined) await res.body?.cancel();
      return fail("http", got ? `Redirects to ${got}, expected ${want ?? m.expectedLocation}` : `Expected a redirect to ${want ?? m.expectedLocation}, but there is no Location header`, Date.now() - started, body);
    }
  }
  // an assertion with a status list (say 2xx) is skipped for other accepted statuses, whose body has other fields
  const asserts = assertionsForStatus(m.jsonAssertions ?? [], res.status);
  if ((!m.keyword && !asserts.length && !m.changePaths?.length && !m.metrics?.length && !seen) || m.method === "HEAD") {
    if (!statusOk) {
      // the start of an error page usually names the cause; nothing more than that is downloaded
      const body = m.method === "HEAD" ? undefined : await readCapped(res, DIAG_READ_BYTES).catch(() => undefined);
      if (body === undefined) await res.body?.cancel().catch(() => {});
      return fail("http", `Expected ${statusRuleText(m)}, got ${res.status}${where}`, Date.now() - started, body);
    }
    await res.body?.cancel();
    const latencyMs = Date.now() - started;
    // a HEAD answer has no body: assertions on it could never be checked, so they fail instead of passing unseen
    if (asserts.length) return fail("assertion", "JSON assertions need a response body; use GET instead of HEAD", latencyMs);
    if (seen) seen.headers = res.headers;
    return { ok: true, statusCode: res.status, latencyMs };
  }
  // Capturing a preview must not change what the monitor would have checked: assertions and keywords still see the ordinary cap.
  const body = await readCapped(res, MAX_BODY_BYTES);
  const latencyMs = Date.now() - started;
  if (!statusOk) return fail("http", `Expected ${statusRuleText(m)}, got ${res.status}${where}`, latencyMs, body);
  if (m.keyword) {
    const kw = keywordOutcome(m.keyword, m.keywordMode, body, "response");
    if (!kw.ok) return fail("assertion", kw.error, latencyMs, body);
  }
  let failed = asserts.length ? jsonAssertionProblem(body, asserts) : null;
  // only the first MAX_BODY_BYTES are read: a longer document is cut off, not malformed
  if (failed === NOT_JSON && new TextEncoder().encode(body).byteLength >= MAX_BODY_BYTES) failed = `Response is larger than ${MAX_BODY_BYTES / 1_000_000} MB, too large to check as JSON`;
  if (failed) return fail("assertion", failed, latencyMs, body);
  if (seen) { seen.body = body; seen.headers = res.headers; }
  const metricValues = m.metrics?.length ? readMetricValues(body, m.metrics) : undefined;
  return { ok: true, statusCode: res.status, latencyMs, ...(m.changePaths?.length ? { fieldValues: readFieldValues(body, m.changePaths, res.headers.get("content-type")) } : {}), ...(metricValues ? { metricValues } : {}) };
}

/** Cloudflare's socket API. The import fails anywhere else (Node, tests), whatever the runtime words the error as. */
type WorkerSockets = { connect(o: { hostname: string; port: number }): { opened: Promise<unknown>; close(): Promise<void>; readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } };
let sockets: Promise<WorkerSockets | null> | undefined;
const workerSockets = () => (sockets ??= import(/* @vite-ignore */ "cloudflare:sockets" as string).then((m) => m as WorkerSockets, () => null));

async function tcpCheck(m: CheckInput, started: number): Promise<CheckOutcome> {
  const hp = hostPort(m.target, 0);
  if (!hp) return { ok: false, error: "Target must be host:port" };
  const { port } = hp;
  const until = Date.now() + m.timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("Connection timed out")), m.timeoutMs); });
  const once = async (hostname: string, signal: AbortSignal) => {
    const cf = await workerSockets();
    if (cf) {
      const socket = cf.connect({ hostname, port });
      signal.addEventListener("abort", () => { void socket.close().catch(() => {}); }, { once: true });
      await socket.opened;
      await socket.close();
      return;
    }
    // Node
    const net = await import("node:net");
    await new Promise<void>((resolve, reject) => {
      const s = net.connect({ host: hostname, port }, () => { s.end(); resolve(); });
      s.on("error", reject);
      // the address's slice of the time is over: stop dialling instead of leaving the socket to linger
      signal.addEventListener("abort", () => { s.destroy(); reject(new Error("Connection timed out")); }, { once: true });
    });
  };
  // every validated address is tried in turn: the check is up when any of them answers
  try {
    await Promise.race([dialEach(hp.hostname, once, until), timeout]);
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, latencyMs: Date.now() - started };
}

// ---- Database probes -------------------------------------------------------------------------------------------------
// These speak just enough of each wire protocol, without credentials, to prove a real server answers (not merely that
// a port is open). Auth failures therefore count as "up": the server is alive and talking. A bad or missing password
// cannot be detected here.

type Conn = { write(b: Uint8Array): Promise<void>; read(): Promise<Uint8Array | null>; close(): void };

export const MAX_EXCHANGE_BYTES = 64 * 1024;

async function open(hostname: string, port: number, signal?: AbortSignal): Promise<Conn> {
  const cf = await workerSockets();
  if (cf) {
    const socket = cf.connect({ hostname, port });
    signal?.addEventListener("abort", () => { void socket.close().catch(() => {}); }, { once: true });
    await socket.opened;
    const w = socket.writable.getWriter();
    const r = socket.readable.getReader();
    return {
      write: (b) => w.write(b),
      read: async () => { const x = await r.read(); return x.done ? null : (x.value as Uint8Array); },
      close: () => { void socket.close().catch(() => {}); },
    };
  }
  // Node
  const net = await import("node:net");
  let ended = false;
  let wake: (() => void) | null = null;
  const sock = await new Promise<import("node:net").Socket>((resolve, reject) => {
    const s = net.connect({ host: hostname, port }, () => resolve(s));
    s.once("error", reject);
    s.on("readable", () => wake?.());
    s.on("close", () => { ended = true; wake?.(); });
    s.on("error", () => { ended = true; wake?.(); });
    signal?.addEventListener("abort", () => { s.destroy(); reject(new Error("Connection timed out")); }, { once: true });
  });
  return {
    write: (b) => new Promise((res, rej) => sock.write(b, (err) => (err ? rej(err) : res()))),
    read: async () => {
      for (;;) {
        const chunk = sock.read() as Buffer | null;
        if (chunk?.length) return new Uint8Array(chunk);
        if (ended) return null;
        await new Promise<void>((r) => { wake = r; });
      }
    },
    close: () => sock.destroy(),
  };
}

/** Connect, optionally send bytes, read until `done(bytes)` says the reply is complete; everything bounded by timeoutMs. */
async function exchange(m: CheckInput, port: number, send: Uint8Array | null, done: (b: Uint8Array) => boolean): Promise<Uint8Array> {
  const hp = hostPort(m.target, port);
  if (!hp) throw new Error("Target must be host or host:port");
  const until = Date.now() + m.timeoutMs;
  let conn: Conn | undefined;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("Connection timed out")), m.timeoutMs); });
  const run = async () => {
    // a connection that comes up after the exchange is over (or after its address's slice) is closed, not leaked
    const dialled = await dialEach(hp.hostname, (hostname, signal) => open(hostname, hp.port, signal), until, (late) => late.close());
    if (finished) { dialled.close(); throw new Error("Connection timed out"); }
    conn = dialled;
    if (send) await conn.write(send);
    const store = new Uint8Array(MAX_EXCHANGE_BYTES);
    let size = 0;
    while (!done(store.subarray(0, size))) {
      const chunk = await conn.read();
      if (!chunk) break;
      const room = MAX_EXCHANGE_BYTES - size;
      const part = chunk.subarray(0, room);
      store.set(part, size);
      size += part.byteLength;
      if (chunk.byteLength > room && !done(store.subarray(0, size))) throw new Error(`Reply is larger than ${MAX_EXCHANGE_BYTES / 1024} KiB`);
    }
    return store.slice(0, size);
  };
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    finished = true;
    clearTimeout(timer);
    try { conn?.close(); } catch { /* already closed */ }
  }
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

/** SSLRequest: any real PostgreSQL server answers with a single 'S' (TLS available) or 'N'. */
async function postgresCheck(m: CheckInput, started: number): Promise<CheckOutcome> {
  const ssl = new Uint8Array([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);
  const reply = await exchange(m, 5432, ssl, (b) => b.length >= 1);
  const latencyMs = Date.now() - started;
  const c = reply[0];
  if (c === 0x53 /* S */ || c === 0x4e /* N */) return { ok: true, latencyMs };
  if (c === 0x45 /* E */) return { ok: true, latencyMs }; // ErrorResponse: still a PostgreSQL server
  return { ok: false, latencyMs, error: reply.length ? "Not a PostgreSQL server (unexpected reply)" : "Connection closed without a reply" };
}

/** The MySQL/MariaDB server speaks first: a handshake packet whose payload starts with protocol version 10. */
async function mysqlCheck(m: CheckInput, started: number): Promise<CheckOutcome> {
  const reply = await exchange(m, 3306, null, (b) => b.length >= 5);
  const latencyMs = Date.now() - started;
  if (reply.length < 5) return { ok: false, latencyMs, error: "Connection closed without a handshake" };
  if (reply[4] === 0x0a) return { ok: true, latencyMs };
  if (reply[4] === 0xff) return { ok: false, latencyMs, error: `Server refused the connection: ${text(reply.slice(7)).replace(/[^\x20-\x7e]/g, "").slice(0, 200) || "error packet"}` };
  return { ok: false, latencyMs, error: "Not a MySQL server (unexpected handshake)" };
}

/** Inline PING: +PONG, or -NOAUTH / -WRONGPASS when a password is required (still a live Redis). */
async function redisCheck(m: CheckInput, started: number): Promise<CheckOutcome> {
  const reply = await exchange(m, 6379, new TextEncoder().encode("PING\r\n"), (b) => b.includes(10));
  const latencyMs = Date.now() - started;
  const line = text(reply).split("\r\n")[0].slice(0, 200);
  if (line.startsWith("+PONG") || line.startsWith("-NOAUTH") || line.startsWith("-WRONGPASS")) return { ok: true, latencyMs };
  return { ok: false, latencyMs, error: line ? `Unexpected Redis reply: ${line}` : "Connection closed without a reply" };
}

function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (e.name === "TimeoutError") return "Request timed out";
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? e.message;
}
