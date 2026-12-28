import type { ApiFlow, InventoryCreate, InventoryUpdate, Monitor, MonitorInventory, NewMonitor, Repo } from "@openuptime/repo";
import type { Entitlements, Plan } from "./entitlements";
import { BlockedTarget, checkUserAgent, guardedFetch, targetProblem } from "./netguard";
import { creationProblem } from "./monitor-validation";
import { isRegionConfigured } from "./probes";
import { AUTO, PROBE_TYPES } from "./regions";
import { MASK, maskHeaders, sameJson } from "./secrets";
import { maskFlow } from "./api-flow";
import {
  CREDENTIAL_KEY,
  FIELD_KEYS,
  IMPORT_ALIASES,
  flowStepsProblem,
  monitorCreateSchema,
  newMonitor,
  normaliseImport,
} from "./routes/monitors";

export const INVENTORY_MAX_ENTRIES = 500;
export const INVENTORY_MAX_BYTES = 256 * 1024;
export const INVENTORY_TIMEOUT_MS = 10_000;
export const INVENTORY_MAX_REDIRECTS = 5;
export const INVENTORY_MIN_REFRESH_SEC = 60;
export const INVENTORY_MAX_REFRESH_SEC = 86_400;
export const INVENTORY_DEFAULT_REFRESH_SEC = 3_600;
/** Connections one workspace may have. */
export const INVENTORY_MAX_CONNECTIONS = 20;
/** One sync may spend this long fetching and comparing; after it nothing is written. */
export const INVENTORY_DEADLINE_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 5_000;
const LOOKUP_CONCURRENCY = 8;

export class InventoryFetchError extends Error {
  readonly code = "inventory_fetch_failed";
  constructor(message: string) {
    super(message);
    this.name = "InventoryFetchError";
  }
}

export class InventoryDocumentError extends Error {
  readonly code = "inventory_invalid_document";
  constructor(message: string, code?: string) {
    super(message);
    this.name = "InventoryDocumentError";
    if (code) (this as { code: string }).code = code;
  }
}

export class InventoryApplyError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "InventoryApplyError";
  }
}

/**
 * Runs the read-only part of a sync under one deadline. The work gets a signal so it stops starting new lookups; a lookup
 * the resolver never answers is abandoned. Writes happen outside, so a late result can never be applied.
 */
export async function withinDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new InventoryApplyError(504, "inventory_timeout", "Checking the inventory took too long; nothing was changed"));
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Settles for `late` when the resolver does not answer in time. */
async function lookupWithin(ms: number, lookup: Promise<string | null>, late: string | null): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([lookup, new Promise<string | null>((resolve) => { timer = setTimeout(() => resolve(late), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs the jobs a few at a time and stops starting new ones once the signal fires. */
async function runBounded(jobs: (() => Promise<void>)[], limit: number, signal?: AbortSignal) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    while (next < jobs.length && !signal?.aborted) await jobs[next++]();
  }));
}

const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);

/** The inventory must be a bounded HTTPS JSON URL without embedded credentials, on an allowed public destination. */
export async function inventoryUrlProblem(url: string): Promise<string | null> {
  if (!url || url.length > 2048) return "The inventory URL must be at most 2048 characters";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "Enter a valid HTTPS URL";
  }
  if (parsed.protocol !== "https:") return "The inventory URL must use https://";
  if (parsed.username || parsed.password) return "Do not put credentials in the inventory URL; use headers instead";
  const blocked = await targetProblem("http", url);
  return blocked ? `The inventory URL is not allowed: ${blocked}` : null;
}

/** Reject control characters or malformed header names before they reach an HTTP client. */
export function inventoryHeadersProblem(headers: Record<string, string>): string | null {
  const entries = Object.entries(headers);
  if (entries.length > 20) return "An inventory connection accepts at most 20 headers";
  for (const [name, value] of entries) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) return `Invalid header name: ${clean(name)}`;
    if (/[\r\n]/.test(value)) return `Header ${clean(name)} contains a line break`;
    if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) return `Header ${clean(name)} contains invalid characters`;
    if (value.length > 2000) return `Header ${clean(name)} is too long`;
    if (["host", "content-length", "transfer-encoding", "connection"].includes(name.toLowerCase())) return `Header ${clean(name)} is set by the request`;
  }
  return null;
}

function networkError(e: unknown, timedOut: boolean): InventoryFetchError {
  if (timedOut || (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))) {
    return new InventoryFetchError("The inventory request timed out");
  }
  if (e instanceof BlockedTarget || (e instanceof Error && /private or internal/i.test(e.message))) {
    return new InventoryFetchError(`The inventory URL is not allowed: ${clean(e instanceof Error ? e.message : String(e))}`);
  }
  const message = e instanceof Error ? e.message : String(e);
  if (/too many redirects/i.test(message)) return new InventoryFetchError("Too many redirects while fetching the inventory");
  if (/unsupported protocol/i.test(message)) return new InventoryFetchError("The inventory URL must use https://");
  return new InventoryFetchError("Could not fetch the inventory");
}

/**
 * Fetch a bounded HTTPS JSON document. Redirects are followed by hand, every hop must stay HTTPS on an allowed
 * public destination, and headers (credentials) are dropped when a redirect leaves the original origin. The body is
 * read under a byte cap and a whole-request timeout. Never forwards inventory credentials to any other destination.
 */
export async function fetchInventoryDocument(
  url: string,
  headers: Record<string, string>,
  options: { timeoutMs?: number; maxBytes?: number; maxRedirects?: number } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? INVENTORY_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? INVENTORY_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? INVENTORY_MAX_REDIRECTS;
  const controller = new AbortController();
  let timedOut = false;
  let rejectTimeout!: (e: unknown) => void;
  const timeout = new Promise<never>((_, reject) => { rejectTimeout = reject; });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectTimeout(new InventoryFetchError("The inventory request timed out"));
  }, timeoutMs);

  const run = async (): Promise<string> => {
    let current = url;
    let custom = new Headers(headers);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      let parsed: URL;
      try {
        parsed = new URL(current);
      } catch {
        throw new InventoryFetchError("Enter a valid HTTPS URL");
      }
      if (parsed.protocol !== "https:") throw new InventoryFetchError("The inventory URL must use https://");
      if (parsed.username || parsed.password) throw new InventoryFetchError("Do not put credentials in the inventory URL; use headers instead");
      const sent = new Headers({ accept: "application/json", "user-agent": checkUserAgent() });
      custom.forEach((value, name) => sent.set(name, value));
      let res: Response;
      try {
        ({ res } = await guardedFetch(current, { method: "GET", headers: sent, signal: controller.signal }, { follow: false }));
      } catch (e) {
        throw networkError(e, timedOut);
      }
      const redirect = [301, 302, 303, 307, 308].includes(res.status);
      if (redirect) {
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get("location");
        if (!location) throw new InventoryFetchError(`The inventory server answered HTTP ${res.status} without a Location header`);
        if (hop >= maxRedirects) throw new InventoryFetchError("Too many redirects while fetching the inventory");
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new InventoryFetchError("The inventory redirect has an invalid destination");
        }
        if (next.protocol !== "https:") throw new InventoryFetchError("The inventory redirect must use https://");
        if (next.username || next.password) throw new InventoryFetchError("The inventory redirect must not contain credentials");
        if (next.origin !== parsed.origin) custom = new Headers();
        current = next.toString();
        continue;
      }
      if (res.status === 206 || res.headers.has("content-range")) {
        await res.body?.cancel().catch(() => {});
        throw new InventoryFetchError("The inventory response was incomplete");
      }
      if (res.status < 200 || res.status >= 300) {
        await res.body?.cancel().catch(() => {});
        throw new InventoryFetchError(`The inventory server answered HTTP ${res.status}`);
      }
      return await readInventoryText(res, maxBytes, timedOut);
    }
    throw new InventoryFetchError("Too many redirects while fetching the inventory");
  };

  try {
    return await Promise.race([run(), timeout]);
  } catch (e) {
    if (e instanceof InventoryFetchError) throw e;
    throw networkError(e, timedOut);
  } finally {
    clearTimeout(timer);
  }
}

async function readInventoryText(res: Response, maxBytes: number, timedOut: boolean): Promise<string> {
  const encoding = (res.headers.get("content-encoding") ?? "").trim().toLowerCase();
  const declaredHeader = res.headers.get("content-length");
  // A compressed body's Content-Length is the compressed size, not the decoded bytes we read.
  const declared = !encoding || encoding === "identity"
    ? (declaredHeader && /^\d+$/.test(declaredHeader.trim()) ? Number(declaredHeader.trim()) : null)
    : null;
  if (declared !== null && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new InventoryFetchError(`The inventory response is too large (limit ${Math.round(maxBytes / 1024)} KiB)`);
  }
  if (!res.body) throw new InventoryFetchError("The inventory response was empty");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new InventoryFetchError(`The inventory response is too large (limit ${Math.round(maxBytes / 1024)} KiB)`);
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (e) {
    if (e instanceof InventoryFetchError) throw e;
    if (timedOut) throw new InventoryFetchError("The inventory request timed out");
    throw new InventoryFetchError("The inventory response was incomplete");
  }
  text += decoder.decode();
  if (declared !== null && total !== declared) throw new InventoryFetchError("The inventory response was incomplete");
  if (!text.trim()) throw new InventoryFetchError("The inventory response was empty");
  return text;
}

/** Parses the JSON inventory envelope and rejects duplicate stable IDs before any row is considered. */
export function parseInventoryDocument(text: string): unknown[] {
  if (!text.trim()) throw new InventoryDocumentError("The inventory response was empty");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new InventoryDocumentError("The inventory response is not valid JSON");
  }
  let list: unknown;
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    list = r.services ?? r.monitors ?? r.entries ?? r.items;
  }
  if (!Array.isArray(list)) throw new InventoryDocumentError("The inventory document must contain a list of services (for example { \"services\": [...] })");
  if (list.length < 1) throw new InventoryDocumentError("The inventory document has no services; an empty inventory is not applied");
  if (list.length > INVENTORY_MAX_ENTRIES) throw new InventoryDocumentError(`The inventory document has more than ${INVENTORY_MAX_ENTRIES} services`);
  const seen = new Map<string, number>();
  for (const [index, item] of list.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const rawId = r.id ?? r.sourceId ?? r.key;
    if ((typeof rawId !== "string" && typeof rawId !== "number")) continue;
    const id = String(rawId).trim();
    if (!id || id.length > 200 || /[\u0000-\u001f]/.test(id)) continue;
    const first = seen.get(id);
    if (first !== undefined) throw new InventoryDocumentError(`Duplicate service ID "${id}" at entries ${first + 1} and ${index + 1}`, "inventory_duplicate_id");
    seen.set(id, index);
  }
  return list;
}

/** Canonical JSON with sorted object keys, for stable hashing and field comparison. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, (value as Record<string, unknown>)[k]]))
    : value);
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function digest(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Fields whose changes can affect an inventory-managed monitor; local channel/dependency settings are excluded. */
const stateFields = () => [...new Set(["id", "importSourceId", ...FIELD_KEYS.filter((k) => k !== "channelIds" && k !== "dependsOnMonitorId")])];

/** Stable hash of the managed monitors as an apply preview saw them; repository apply recomputes it under lock. */
export async function inventoryStateHash(monitors: Monitor[]): Promise<string> {
  const fields = stateFields();
  const rows = monitors
    .map((m) => Object.fromEntries(fields.map((k) => [k, (m as unknown as Record<string, unknown>)[k] ?? null])))
    .sort((a, b) => String(a.importSourceId ?? "").localeCompare(String(b.importSourceId ?? "")) || String(a.id).localeCompare(String(b.id)));
  return digest(canonicalJson(rows));
}

export async function inventoryPreviewToken(
  inventory: Pick<MonitorInventory, "id" | "organizationId" | "projectId" | "source" | "url" | "updatedAt">,
  feedHash: string,
  stateHash: string,
): Promise<string> {
  return digest(canonicalJson({
    v: 1,
    inventoryId: inventory.id,
    organizationId: inventory.organizationId,
    projectId: inventory.projectId,
    source: inventory.source,
    url: inventory.url,
    updatedAt: new Date(inventory.updatedAt).toISOString(),
    feedHash,
    stateHash,
  }));
}

export type InventoryChange = { field: string; from: unknown; to: unknown };
export type InventoryReport = {
  additions: { sourceId: string; name: string; type: "http"; target: string; intervalSec: number; regions: string[]; fields: string[]; warnings: string[] }[];
  edits: { sourceId: string; monitorId: string; name: string; target: string; changes: InventoryChange[]; warnings: string[] }[];
  missing: { sourceId: string; monitorId: string; name: string; target: string }[];
  conflicts: { index: number; sourceId: string; monitorId?: string; name?: string; error: string }[];
  skipped: { index: number; sourceId?: string; name?: string | null; error: string }[];
  unchanged: { sourceId: string; monitorId: string; name: string }[];
  capacity: { active: number; max: number; requested: number } | null;
  canApply: boolean;
};

export type InventoryAnalysis = {
  report: InventoryReport;
  creates: InventoryCreate[];
  updates: InventoryUpdate[];
  stateHash: string;
  feedHash: string;
  previewToken: string;
};

function shownValue(field: string, value: unknown): unknown {
  if (field === "headers") return value && typeof value === "object" ? maskHeaders(value as Record<string, string>) : value ?? {};
  if (field === "requestBody") return value == null ? null : MASK;
  if (field === "apiFlow") return maskFlow(value as ApiFlow | null | undefined) ?? null;
  return value;
}

const idOf = (raw: unknown): { id?: string; error?: string } => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Entry must be an object" };
  const r = raw as Record<string, unknown>;
  const rawId = r.id ?? r.sourceId ?? r.key;
  if (rawId === undefined || rawId === null) return { error: "id: a stable service ID is required" };
  if (typeof rawId !== "string" && typeof rawId !== "number") return { error: "id: must be a nonempty string of at most 200 characters" };
  const id = String(rawId).trim();
  if (!id || id.length > 200 || /[\u0000-\u001f]/.test(id)) return { error: "id: must be a nonempty string of at most 200 characters" };
  if (r.id !== undefined && r.sourceId !== undefined && String(r.id).trim() !== String(r.sourceId).trim()) {
    return { error: "id and sourceId must match when both are supplied" };
  }
  return { id };
};

/**
 * Compares a fetched inventory with the project's managed monitors. Only HTTP monitors are considered, only fields
 * present on an entry are managed, and existing monitor rows are edited in place so history survives renames.
 */
export async function analyzeInventory(input: {
  inventory: Pick<MonitorInventory, "id" | "organizationId" | "projectId" | "source" | "url" | "updatedAt">;
  entries: unknown[];
  current: Monitor[];
  plan: Plan | null;
  activeCount: number;
  autoChannelIds: string[];
  /** Regions of the project's own outbound probes, revoked ones included. */
  probeRegions: ReadonlySet<string>;
  signal?: AbortSignal;
  lookupTimeoutMs?: number;
}): Promise<InventoryAnalysis> {
  const { inventory, entries, current, plan, activeCount, autoChannelIds } = input;
  const existing = new Map(current.filter((m) => (m.importSource ?? "") === inventory.source).map((m) => [(m.importSourceId ?? "").trim(), m] as const));
  const rawIds = new Set<string>();
  for (const entry of entries) {
    const id = idOf(entry);
    if (id.id) rawIds.add(id.id);
  }
  const report: InventoryReport = { additions: [], edits: [], missing: [], conflicts: [], skipped: [], unchanged: [], capacity: null, canApply: false };
  const creates: InventoryCreate[] = [];
  const updates: InventoryUpdate[] = [];
  const candidates: { index: number; sourceId: string; name: string; r: Record<string, unknown>; normalized: Record<string, unknown>; existingMonitor?: Monitor; v: ReturnType<typeof monitorCreateSchema.parse> }[] = [];

  for (const [index, item] of entries.entries()) {
    const parsedId = idOf(item);
    const r = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
    const displayName = typeof r.name === "string" ? r.name : null;
    if (!parsedId.id) {
      report.skipped.push({ index, name: displayName, error: parsedId.error ?? "id: a stable service ID is required" });
      continue;
    }
    const sourceId = parsedId.id;
    if (r.source !== undefined && String(r.source).trim() !== inventory.source) {
      report.skipped.push({ index, sourceId, name: displayName, error: "source: each inventory has its own source namespace; remove the per-entry source" });
      continue;
    }
    const importedOAuth = r.mcpConfig && typeof r.mcpConfig === "object" ? (r.mcpConfig as Record<string, unknown>).oauth : null;
    if (importedOAuth !== undefined && importedOAuth !== null) {
      report.skipped.push({ index, sourceId, name: displayName, error: "MCP OAuth credentials are not imported; remove mcpConfig.oauth" });
      continue;
    }
    const existingMonitor = existing.get(sourceId);
    const normalized = normaliseImport({ ...r, id: sourceId }) as Record<string, unknown>;
    // The importer supplies a default name and drops nulls for new rows. Updates must distinguish
    // omitted fields from explicit clears, and validate the request that will actually run.
    if (existingMonitor && r.name == null && r.friendly_name == null && r.friendlyName == null) delete normalized.name;
    for (const field of ["requestBody", "apiFlow", "acceptedStatuses", "expectedLocation", "keyword"]) {
      if (r[field] === null && normalized[field] === undefined) normalized[field] = null;
    }
    const parsed = monitorCreateSchema.safeParse(existingMonitor
      ? { ...existingMonitor, ...normalized, target: normalized.target }
      : normalized);
    if (!parsed.success) {
      report.skipped.push({ index, sourceId, name: displayName, error: parsed.error.issues.map((i) => `${i.path.join(".") || "item"}: ${i.message}`).join("; ") });
      continue;
    }
    const v = parsed.data;
    const name = v.name;
    if (v.type !== "http") {
      report.skipped.push({ index, sourceId, name, error: "Only HTTP monitors are supported by inventory sync" });
      continue;
    }
    if (r.headers && typeof r.headers === "object" && Object.values(r.headers).some((value) => value === MASK)) {
      report.skipped.push({ index, sourceId, name, error: "Masked headers cannot be restored; supply original credentials" });
      continue;
    }
    if (Object.keys(r).some((k) => k !== "key" && !FIELD_KEYS.includes(k) && !IMPORT_ALIASES.has(k) && (k === "body" || CREDENTIAL_KEY.test(k)) && r[k] != null && r[k] !== "")) {
      report.skipped.push({ index, sourceId, name, error: "Unsupported authentication or request body; map it explicitly before importing" });
      continue;
    }
    const invalid = creationProblem(v);
    if (invalid) {
      report.skipped.push({ index, sourceId, name, error: invalid });
      continue;
    }
    // Such a monitor may reach a private network. Moving it to another region would have this server make the request.
    if (r.outboundOnly === true || v.regions.some((id) => input.probeRegions.has(id))) {
      report.skipped.push({ index, sourceId, name, error: "regions: monitors that run on your own outbound probes are not synced from an inventory" });
      continue;
    }
    if (!v.target.trim()) {
      report.skipped.push({ index, sourceId, name, error: "target: required" });
      continue;
    }
    try {
      const targetUrl = new URL(v.target);
      if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") throw new Error("protocol");
    } catch {
      report.skipped.push({ index, sourceId, name, error: "target: must be an absolute http(s) URL" });
      continue;
    }
    candidates.push({ index, sourceId, name, r, normalized, existingMonitor, v });
  }

  // Up to 500 entries can name a host each: resolve every distinct target once, a few at a time, each with its own limit.
  const targetProblems = new Map<string, string | null>();
  const flowProblems = new Map<number, string | null>();
  const timeoutMs = input.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS;
  await runBounded([
    ...[...new Set(candidates.map((c) => c.v.target))].map((target) => async () => {
      // no answer in time is treated like a name that does not resolve: accepted here, reported by the check itself
      targetProblems.set(target, await lookupWithin(timeoutMs, targetProblem("http", target), null));
    }),
    ...candidates.filter((c) => c.v.apiFlow).map((c) => async () => {
      // one slow step must not hide a refused address in a later one, so an unfinished flow is refused
      flowProblems.set(c.index, await lookupWithin(timeoutMs, flowStepsProblem(c.v.apiFlow), "The step addresses could not be checked in time"));
    }),
  ], LOOKUP_CONCURRENCY, input.signal);
  input.signal?.throwIfAborted();

  for (const { index, sourceId, name, r, normalized, existingMonitor, v } of candidates) {
    const problem = targetProblems.get(v.target);
    if (problem) {
      report.skipped.push({ index, sourceId, name, error: `target: ${problem}` });
      continue;
    }
    const badStep = flowProblems.get(index);
    if (badStep) {
      report.skipped.push({ index, sourceId, name, error: `apiFlow: ${badStep}` });
      continue;
    }
    const warnings: string[] = [];
    const unknown = Object.keys(r).filter((k) => k !== "key" && !FIELD_KEYS.includes(k) && !IMPORT_ALIASES.has(k));
    if (unknown.length) warnings.push(`Unsupported fields: ${unknown.sort().join(", ")}`);
    if (Array.isArray(r.channelIds) && r.channelIds.length) warnings.push("Source channel references are not imported; destination auto-enabled channels apply");
    if (r.dependsOnMonitorId) warnings.push("Source monitor dependencies are not imported");
    const managedKeys = Object.keys(normalized).filter((k) => FIELD_KEYS.includes(k) && k !== "type");
    // Apply the same deployment and plan adjustments as the importer. For updates only explicit fields are touched.
    const room = plan?.maxRegions ?? Infinity;
    const usable = (PROBE_TYPES as readonly string[]).includes(v.type) ? [...new Set(v.regions)].filter(isRegionConfigured).slice(0, room) : [];
    const regions = usable.length ? usable : [AUTO];
    if (JSON.stringify(v.regions) !== JSON.stringify(regions)) {
      warnings.push("Regions adjusted to this deployment and plan");
      v.regions = regions;
    }
    const isCreate = !existingMonitor;
    if ((isCreate || managedKeys.includes("intervalSec")) && v.intervalSec < (plan?.minIntervalSec ?? 0)) {
      v.intervalSec = plan!.minIntervalSec;
      warnings.push("Interval raised to the plan minimum");
    }
    if (existingMonitor) {
      if (existingMonitor.type !== "http") {
        report.conflicts.push({ index, sourceId, monitorId: existingMonitor.id, name: existingMonitor.name, error: "Existing monitor is not an HTTP monitor and cannot be synced" });
        continue;
      }
      const movesOrigin = !URL.canParse(existingMonitor.target) || new URL(existingMonitor.target).origin !== new URL(v.target).origin;
      if (movesOrigin && ((!managedKeys.includes("headers") && Object.keys(existingMonitor.headers).length > 0)
        || (!managedKeys.includes("requestBody") && existingMonitor.requestBody)
        || (!managedKeys.includes("apiFlow") && existingMonitor.apiFlow))) {
        report.conflicts.push({ index, sourceId, monitorId: existingMonitor.id, name: existingMonitor.name, error: "Clear or replace stored request credentials before moving to another origin" });
        continue;
      }
      const changes: InventoryChange[] = [];
      const patch: Record<string, unknown> = {};
      for (const key of managedKeys) {
        const wanted = (v as unknown as Record<string, unknown>)[key];
        const have = (existingMonitor as unknown as Record<string, unknown>)[key];
        if (!sameJson(wanted, have)) {
          changes.push({ field: key, from: shownValue(key, have), to: shownValue(key, wanted) });
          patch[key] = wanted;
        }
      }
      if (changes.length) {
        report.edits.push({ sourceId, monitorId: existingMonitor.id, name: v.name, target: v.target, changes, warnings });
        updates.push({ id: existingMonitor.id, sourceId, patch: patch as InventoryUpdate["patch"] });
      } else {
        report.unchanged.push({ sourceId, monitorId: existingMonitor.id, name: existingMonitor.name });
      }
    } else {
      const inputMonitor: NewMonitor = newMonitor({ ...v, channelIds: [...autoChannelIds].sort() });
      creates.push({ sourceId, input: inputMonitor });
      report.additions.push({ sourceId, name: v.name, type: "http", target: v.target, intervalSec: v.intervalSec, regions: v.regions, fields: managedKeys, warnings });
    }
  }

  report.skipped.sort((a, b) => a.index - b.index);
  for (const m of existing.values()) {
    if (rawIds.has((m.importSourceId ?? "").trim())) continue;
    report.missing.push({ sourceId: (m.importSourceId ?? "").trim(), monitorId: m.id, name: m.name, target: m.target });
  }
  report.missing.sort((a, b) => a.sourceId.localeCompare(b.sourceId));

  const max = plan?.maxActiveMonitors ?? null;
  report.capacity = max !== null ? { active: activeCount, max, requested: creates.length } : null;
  const overCapacity = max !== null && creates.length > 0 && activeCount + creates.length > max;
  report.canApply = !overCapacity && creates.length + updates.length > 0;

  // Validation and plan limits can change even for identical JSON. Bind the effective writes to the preview.
  const feedHash = await digest(canonicalJson({ entries, creates, updates }));
  const stateHash = await inventoryStateHash(current);
  const previewToken = await inventoryPreviewToken(inventory, feedHash, stateHash);
  return { report, creates, updates, stateHash, feedHash, previewToken };
}

/** Readable error text stored on an inventory and returned to callers; never includes headers, bodies or internals. */
export function inventoryFailureMessage(e: unknown): string {
  if (e instanceof InventoryFetchError || e instanceof InventoryDocumentError || e instanceof InventoryApplyError) return clean(e.message);
  return "The inventory sync failed";
}

export type InventoryRefreshSummary = { checked: number; applied: number; failed: number };

/** Regions reserved by the project's outbound probes; a region the deployment configures itself keeps its usual meaning. */
export const probeRegionsOf = async (repo: Repo, orgId: string, projectId: string) =>
  new Set((await repo.listEnrolledProbes(orgId, projectId)).map((p) => p.region).filter((id) => !isRegionConfigured(id)));

/** One periodic refresh attempt for a claimed inventory; failures never pause or delete monitors. */
async function refreshInventory(repo: Repo, entitlements: Entitlements, inventory: MonitorInventory, deadlineMs: number): Promise<"applied" | "failed"> {
  const attemptedAt = new Date();
  const until = Date.now() + deadlineMs;
  const left = () => Math.max(0, until - Date.now());
  try {
    const entries = await withinDeadline(left(), async () => parseInventoryDocument(await fetchInventoryDocument(inventory.url, inventory.headers)));
    for (let attempt = 0; attempt < 2; attempt++) {
      const { analysis, plan } = await withinDeadline(left(), async (signal) => {
        const [allMonitors, activeCount, autoChannelIds, plan, probeRegions] = await Promise.all([
          repo.exportMonitors(inventory.organizationId, inventory.projectId),
          repo.activeMonitorCount(inventory.organizationId),
          repo.autoEnabledChannelIds(inventory.organizationId, inventory.projectId),
          entitlements.plan(inventory.organizationId),
          probeRegionsOf(repo, inventory.organizationId, inventory.projectId),
        ]);
        const current = allMonitors.filter((m) => (m.importSource ?? "") === inventory.source);
        return { plan, analysis: await analyzeInventory({ inventory, entries, current, plan, activeCount, autoChannelIds, probeRegions, signal }) };
      });
      // The same document or a concurrent edit can change the state hash between analysis and the transaction; retry
      // the fresh analysis once, still never applying removals automatically.
      const result = await repo.applyInventory(inventory.organizationId, inventory.projectId, inventory.id, {
        source: inventory.source,
        expectedUpdatedAt: inventory.updatedAt,
        refreshClaim: { nextRefreshAt: inventory.nextRefreshAt, lastSyncedAt: inventory.lastSyncedAt },
        expectedStateHash: analysis.stateHash,
        create: analysis.creates,
        update: analysis.updates,
        remove: [],
        maxActive: plan?.maxActiveMonitors ?? null,
        stateHash: inventoryStateHash,
      });
      if (result.status === "applied") return "applied";
      if (result.status === "stale") continue;
      if (result.status === "limit") {
        throw new InventoryApplyError(402, "monitor_limit", `The ${plan?.name ?? "current"} plan allows ${result.limit.max} active monitors`);
      }
      if (result.status === "conflict") throw new InventoryApplyError(409, "inventory_identity_conflict", `Service ID "${result.sourceId}" conflicts with an existing monitor`);
      if (result.status === "not_found") return "failed";
    }
    throw new InventoryApplyError(409, "inventory_preview_stale", "The inventory changed while syncing; try again");
  } catch (e) {
    await repo.recordInventoryAttempt(inventory.organizationId, inventory.id, {
      at: attemptedAt,
      expectedUpdatedAt: inventory.updatedAt,
      fetched: !(e instanceof InventoryFetchError || e instanceof InventoryDocumentError),
      error: inventoryFailureMessage(e),
    }).catch(() => {});
    return "failed";
  }
}

/** Claims and refreshes due opt-in inventories. Safe under overlapping scheduler ticks; never removes monitors. */
export async function refreshDueInventories(repo: Repo, entitlements: Entitlements, options: { limit?: number; deadlineMs?: number } = {}): Promise<InventoryRefreshSummary> {
  const summary: InventoryRefreshSummary = { checked: 0, applied: 0, failed: 0 };
  if (!repo.claimDueInventories) return summary;
  // Claim one bounded batch per tick. A slow feed must not keep the scheduler reclaiming
  // the same short-interval connections before the original batch finishes.
  const due = await repo.claimDueInventories(options.limit ?? 10);
  for (let i = 0; i < due.length; i += 3) {
    await Promise.all(due.slice(i, i + 3).map(async (inventory) => {
      summary.checked++;
      const outcome = await refreshInventory(repo, entitlements, inventory, options.deadlineMs ?? INVENTORY_DEADLINE_MS).catch(() => "failed" as const);
      if (outcome === "applied") summary.applied++;
      else summary.failed++;
    }));
  }
  return summary;
}
