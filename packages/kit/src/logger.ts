import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Structured logging: one JSON object per line, so a log aggregator (or `docker compose logs`) can filter on fields
 * instead of parsing prose. Every line carries `ts`, `level` and `msg`; within a request it also carries the
 * `requestId` (see `withRequestId`), and errors passed as `{ err }` are serialised to name, message and stack.
 * Logging must never throw into the code it observes, so serialisation is defensive and failures fall back to a
 * minimal line.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

/** What a logged call may pass besides the message: fields, a bare error, or a bare detail string. */
export type LogArg = LogFields | Error | string;

const store = new AsyncLocalStorage<{ requestId: string }>();

/** Run `fn` with `requestId` as the ambient log context (the API's request middleware does this per request). */
export async function withRequestId<T>(requestId: string, fn: () => Promise<T> | T): Promise<T> {
  return store.run({ requestId }, async () => await fn());
}

/** The request id of the work in progress, if any. */
export const currentRequestId = (): string | undefined => store.getStore()?.requestId;

/** A caller-supplied request id is honoured only when it is a short token with no whitespace or separators to forge. */
export function validRequestId(raw: string | undefined): string | undefined {
  return raw && /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : undefined;
}

/** A fresh request id. */
export function newRequestId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const MAX_TEXT = 8000;

/** A failed query's message ends with its parameter values, which include keys, tokens and addresses. */
const withoutParams = (message: string) => (message.includes("Failed query: ") ? message.replace(/\nparams: [\s\S]*$/, "\nparams: [redacted]") : message);

/**
 * An error becomes name, message and a trimmed stack: enough to diagnose, bounded so one log line cannot balloon.
 * Query parameters are left out, and the cause (the driver's own error, which says why a query failed) is kept.
 */
export function errorInfo(e: unknown, depth = 0): Record<string, unknown> {
  if (e instanceof Error) {
    const message = withoutParams(e.message);
    const code = (e as { code?: unknown }).code;
    return {
      name: e.name,
      message: message.slice(0, 1000),
      ...(typeof code === "string" ? { code } : {}),
      // a function replacement: the message may hold `$1`, which a plain string replacement would expand
      ...(e.stack ? { stack: e.stack.replace(e.message, () => message).slice(0, MAX_TEXT) } : {}),
      ...(e.cause instanceof Error && depth < 2 ? { cause: errorInfo(e.cause, depth + 1) } : {}),
    };
  }
  return { name: "ThrownValue", message: String(e).slice(0, 1000) };
}

function serialise(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value instanceof Error) return errorInfo(value);
  if (typeof value === "string") return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object") return String(value);
  if (depth > 3) return "[truncated]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => serialise(v, seen, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value).slice(0, 100)) out[k] = serialise(v, seen, depth + 1);
  return out;
}

function normalise(arg: LogArg | undefined): LogFields {
  if (arg === undefined) return {};
  if (arg instanceof Error) return { err: arg };
  if (typeof arg === "string") return { detail: arg };
  return arg;
}

type Sink = (level: LogLevel, line: string) => void;
let sink: Sink = (level, line) => {
  if (level === "warn") console.warn(line);
  else if (level === "error") console.error(line);
  else console.log(line);
};

/** Tests (and embedders) replace where lines go; pass undefined to restore the console sink. */
export function setLogSink(next: Sink | undefined) {
  sink = next ?? ((level, line) => {
    if (level === "warn") console.warn(line);
    else if (level === "error") console.error(line);
    else console.log(line);
  });
}

export interface Logger {
  debug(msg: string, arg?: LogArg): void;
  info(msg: string, arg?: LogArg): void;
  warn(msg: string, arg?: LogArg): void;
  error(msg: string, arg?: LogArg): void;
  /** A logger that adds `fields` to every line it writes. */
  child(fields: LogFields): Logger;
}

/** A logger bound to `bound` fields; lines also pick up the ambient request id when there is one. */
export function createLogger(bound: LogFields = {}): Logger {
  const write = (level: LogLevel, msg: string, arg?: LogArg) => {
    let line: string;
    try {
      const seen = new WeakSet<object>();
      const fields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries({ ...bound, ...normalise(arg) })) fields[k] = serialise(v, seen, 0);
      const requestId = currentRequestId();
      line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(requestId ? { requestId } : {}), ...fields });
    } catch {
      line = JSON.stringify({ ts: new Date().toISOString(), level, msg });
    }
    try { sink(level, line); } catch { /* a broken sink must not break the caller */ }
  };
  return {
    debug: (msg, arg) => write("debug", msg, arg),
    info: (msg, arg) => write("info", msg, arg),
    warn: (msg, arg) => write("warn", msg, arg),
    error: (msg, arg) => write("error", msg, arg),
    child: (fields) => createLogger({ ...bound, ...fields }),
  };
}

/** The shared logger: request-scoped work adds its id via `withRequestId`, everything else logs as written. */
export const log: Logger = createLogger();
