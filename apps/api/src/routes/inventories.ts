import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppEnv } from "../env";
import type { Plan } from "../entitlements";
import { ALL_PROJECTS, cookieValue, listedProjects, requireManager, uuidParams } from "../middleware";
import { MASK, maskHeaders, restoreHeaders } from "../secrets";
import { sourceSchema } from "./monitors";
import {
  INVENTORY_DEADLINE_MS,
  INVENTORY_DEFAULT_REFRESH_SEC,
  INVENTORY_MAX_CONNECTIONS,
  INVENTORY_MAX_ENTRIES,
  INVENTORY_MAX_REFRESH_SEC,
  INVENTORY_MIN_REFRESH_SEC,
  InventoryApplyError,
  InventoryDocumentError,
  analyzeInventory,
  fetchInventoryDocument,
  inventoryFailureMessage,
  inventoryHeadersProblem,
  inventoryStateHash,
  inventoryUrlProblem,
  parseInventoryDocument,
  probeRegionsOf,
  withinDeadline,
  type InventoryAnalysis,
} from "../inventory";
import type { InventoryRemoval, Monitor, MonitorInventory, NewMonitorInventory } from "@openuptime/repo";

const headersSchema = z.record(z.string().max(100), z.string().max(2000));
const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  source: sourceSchema.optional(),
  url: z.string().trim().min(1).max(2048),
  headers: headersSchema.default({}),
  refreshEnabled: z.boolean().default(false),
  refreshIntervalSec: z.number().int().min(INVENTORY_MIN_REFRESH_SEC).max(INVENTORY_MAX_REFRESH_SEC).default(INVENTORY_DEFAULT_REFRESH_SEC),
});
const patchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  source: sourceSchema.optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  headers: headersSchema.optional(),
  refreshEnabled: z.boolean().optional(),
  refreshIntervalSec: z.number().int().min(INVENTORY_MIN_REFRESH_SEC).max(INVENTORY_MAX_REFRESH_SEC).optional(),
});
const applySchema = z.object({
  destination: z.object({ organizationId: z.string().min(1), projectId: z.string().uuid() }),
  previewToken: z.string().regex(/^[a-f0-9]{64}$/),
  remove: z.array(z.string().trim().min(1).max(200)).max(INVENTORY_MAX_ENTRIES).optional(),
  removals: z.array(z.string().trim().min(1).max(200)).max(INVENTORY_MAX_ENTRIES).optional(),
});

const shown = (inventory: MonitorInventory) => ({ ...inventory, headers: maskHeaders(inventory.headers) });

/** The dashboard/header asked for a project that no longer matches the one the middleware resolved. */
function explicitProjectProblem(c: Context<AppEnv>) {
  const explicit = c.req.header("x-project-id") ?? cookieValue(c.req.header("cookie"), "ou_project");
  if (explicit && explicit !== ALL_PROJECTS && explicit !== c.get("projectId")) {
    return c.json({ error: "The selected inventory project is unavailable", code: "inventory_project_unavailable" }, 403);
  }
  return null;
}

const destinationOf = async (c: Context<AppEnv>) => {
  const project = (await c.get("repo").listProjects(c.get("orgId"), c.get("projectScope"))).find((p) => p.id === c.get("projectId"));
  return { organizationId: c.get("orgId"), projectId: c.get("projectId"), projectName: project?.name ?? null };
};

/** Load one connection of the active project (never another project of the workspace). */
async function loadInventory(c: Context<AppEnv>, id: string) {
  const inventory = await c.get("repo").getInventory(c.get("orgId"), id, c.get("projectScope"));
  return inventory && inventory.projectId === c.get("projectId") ? inventory : null;
}

async function readDocument(c: Context<AppEnv>, inventory: MonitorInventory, attemptedAt: Date): Promise<{ entries: unknown[] } | { response: Response }> {
  try {
    const text = await fetchInventoryDocument(inventory.url, inventory.headers);
    return { entries: parseInventoryDocument(text) };
  } catch (e) {
    const message = inventoryFailureMessage(e);
    const documentError = e instanceof InventoryDocumentError;
    await c.get("repo").recordInventoryAttempt(c.get("orgId"), inventory.id, { at: attemptedAt, expectedUpdatedAt: inventory.updatedAt, fetched: false, error: message });
    return {
      response: c.json({ error: message, code: documentError ? e.code : "inventory_fetch_failed" }, documentError ? 400 : 502),
    };
  }
}

async function analyzeCurrent(c: Context<AppEnv>, inventory: MonitorInventory, entries: unknown[], plan: Plan | null) {
  const repo = c.get("repo");
  const [all, activeCount, autoChannelIds, probeRegions] = await Promise.all([
    repo.exportMonitors(inventory.organizationId, inventory.projectId),
    repo.activeMonitorCount(inventory.organizationId),
    repo.autoEnabledChannelIds(inventory.organizationId, inventory.projectId),
    probeRegionsOf(repo, inventory.organizationId, inventory.projectId),
  ]);
  const current: Monitor[] = all.filter((m) => (m.importSource ?? "") === inventory.source);
  const analysis = await withinDeadline(INVENTORY_DEADLINE_MS, (signal) => analyzeInventory({ inventory, entries, current, plan, activeCount, autoChannelIds, probeRegions, signal }));
  return { analysis, current, plan, autoChannelIds };
}

/** Derive explicit removals, allowing only services currently missing from the inventory. Already-absent IDs are a no-op. */
function deriveRemovals(analysis: InventoryAnalysis, current: Monitor[], requested: string[]): { removals: InventoryRemoval[] } | { error: string } {
  const missing = new Map(analysis.report.missing.map((m) => [m.sourceId, m] as const));
  const present = new Set(current.map((m) => (m.importSourceId ?? "").trim()));
  const removals: InventoryRemoval[] = [];
  for (const id of requested) {
    const hit = missing.get(id);
    if (hit) removals.push({ id: hit.monitorId, sourceId: hit.sourceId });
    else if (present.has(id)) return { error: `Service "${id}" is still in the inventory and cannot be removed` };
  }
  return { removals };
}

export const inventories = new Hono<AppEnv>()
  .onError((e, c) => {
    if (e instanceof InventoryApplyError) return c.json({ error: e.message, code: e.code }, e.status as 504);
    throw e;
  })
  .get("/", async (c) => {
    const list = await c.get("repo").listInventories(c.get("orgId"), await listedProjects(c), c.get("projectScope"));
    return c.json(list.map(shown));
  })
  .post("/", requireManager, bodyLimit({ maxSize: 128 * 1024 }), zValidator("json", createSchema), async (c) => {
    const mismatch = explicitProjectProblem(c);
    if (mismatch) return mismatch;
    const v = c.req.valid("json");
    if (Object.values(v.headers).some((value) => value === MASK)) return c.json({ error: "Masked header values cannot be set on a new inventory connection; supply the header value or leave it out" }, 400);
    const headersProblem = inventoryHeadersProblem(v.headers);
    if (headersProblem) return c.json({ error: headersProblem }, 400);
    const urlProblem = await inventoryUrlProblem(v.url);
    if (urlProblem) return c.json({ error: urlProblem, code: "inventory_url_not_allowed" }, 400);
    const repo = c.get("repo");
    const source = v.source ?? `inventory:${crypto.randomUUID()}`;
    if (await repo.inventoryBySource(c.get("orgId"), c.get("projectId"), source) || await repo.monitorSourceExists(c.get("orgId"), c.get("projectId"), source)) {
      return c.json({ error: "This source namespace is already in use in this project; choose a dedicated one for the inventory", code: "inventory_source_in_use" }, 409);
    }
    const input: NewMonitorInventory = {
      source, name: v.name, url: v.url, headers: v.headers,
      refreshEnabled: v.refreshEnabled, refreshIntervalSec: v.refreshIntervalSec,
      nextRefreshAt: v.refreshEnabled ? new Date() : null,
    };
    const created = await repo.createInventory(c.get("orgId"), c.get("projectId"), input, INVENTORY_MAX_CONNECTIONS);
    if (created && "limit" in created) return c.json({ error: `A workspace can have at most ${created.limit} inventory connections`, code: "inventory_connection_limit" }, 409);
    if (!created) return c.json({ error: "This source namespace is already in use in this project", code: "inventory_source_in_use" }, 409);
    return c.json(shown(created), 201);
  })
  .get("/:id", uuidParams, async (c) => {
    const inventory = await loadInventory(c, c.req.param("id"));
    if (!inventory) return c.json({ error: "Not found" }, 404);
    return c.json(shown(inventory));
  })
  .patch("/:id", requireManager, uuidParams, bodyLimit({ maxSize: 128 * 1024 }), zValidator("json", patchSchema), async (c) => {
    const mismatch = explicitProjectProblem(c);
    if (mismatch) return mismatch;
    const stored = await loadInventory(c, c.req.param("id"));
    if (!stored) return c.json({ error: "Not found" }, 404);
    const v = c.req.valid("json");
    if (v.source !== undefined && v.source !== stored.source) return c.json({ error: "The source namespace is fixed after the inventory is created", code: "inventory_source_locked" }, 400);
    let headers: Record<string, string> | undefined;
    if (v.headers !== undefined) {
      for (const [name, value] of Object.entries(v.headers)) {
        if (value === MASK && stored.headers[name] === undefined) return c.json({ error: `Header ${name} has no stored value to keep`, code: "inventory_header_masked" }, 400);
      }
      headers = restoreHeaders(v.headers, stored.headers);
      const headersProblem = inventoryHeadersProblem(headers);
      if (headersProblem) return c.json({ error: headersProblem }, 400);
    }
    if (v.url !== undefined) {
      const urlProblem = await inventoryUrlProblem(v.url);
      if (urlProblem) return c.json({ error: urlProblem, code: "inventory_url_not_allowed" }, 400);
      if (new URL(v.url).origin !== new URL(stored.url).origin && Object.keys(stored.headers).length
        && (v.headers === undefined || Object.values(v.headers).includes(MASK))) {
        return c.json({ error: "Clear or replace headers when moving an inventory to another origin", code: "inventory_headers_required" }, 400);
      }
    }
    const refreshEnabled = v.refreshEnabled ?? stored.refreshEnabled;
    const refreshIntervalSec = v.refreshIntervalSec ?? stored.refreshIntervalSec;
    let nextRefreshAt = stored.nextRefreshAt;
    if (!refreshEnabled) nextRefreshAt = null;
    else if (!stored.refreshEnabled || !stored.nextRefreshAt) nextRefreshAt = new Date();
    else if (v.refreshIntervalSec !== undefined && v.refreshIntervalSec !== stored.refreshIntervalSec) nextRefreshAt = new Date(Date.now() + refreshIntervalSec * 1000);
    const { source: _source, ...rest } = v;
    const updated = await c.get("repo").updateInventory(c.get("orgId"), stored.id, c.get("projectScope"), {
      ...(rest.name !== undefined ? { name: rest.name } : {}),
      ...(rest.url !== undefined ? { url: rest.url } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(rest.refreshEnabled !== undefined ? { refreshEnabled: rest.refreshEnabled } : {}),
      ...(rest.refreshIntervalSec !== undefined ? { refreshIntervalSec: rest.refreshIntervalSec } : {}),
      nextRefreshAt,
    }, stored.updatedAt);
    if (!updated) return c.json({ error: "The connection changed. Reload it and try again", code: "inventory_connection_changed" }, 409);
    return c.json(shown(updated));
  })
  .delete("/:id", requireManager, uuidParams, async (c) => {
    const mismatch = explicitProjectProblem(c);
    if (mismatch) return mismatch;
    const stored = await loadInventory(c, c.req.param("id"));
    if (!stored) return c.json({ error: "Not found" }, 404);
    await c.get("repo").deleteInventory(c.get("orgId"), stored.id, c.get("projectScope"));
    return c.body(null, 204);
  })
  .post("/:id/preview", requireManager, uuidParams, async (c) => {
    const mismatch = explicitProjectProblem(c);
    if (mismatch) return mismatch;
    const inventory = await loadInventory(c, c.req.param("id"));
    if (!inventory) return c.json({ error: "Not found" }, 404);
    const attemptedAt = new Date();
    const read = await readDocument(c, inventory, attemptedAt);
    if ("response" in read) return read.response;
    const plan = await c.get("entitlements").plan(c.get("orgId"));
    const { analysis, autoChannelIds } = await analyzeCurrent(c, inventory, read.entries, plan);
    const updated = await c.get("repo").recordInventoryAttempt(c.get("orgId"), inventory.id, { at: attemptedAt, expectedUpdatedAt: inventory.updatedAt, fetched: true, error: null });
    return c.json({
      inventory: shown(updated ?? inventory),
      destination: await destinationOf(c),
      preview: true,
      previewToken: analysis.previewToken,
      fetchedAt: attemptedAt.toISOString(),
      autoChannelCount: autoChannelIds.length,
      ...analysis.report,
    });
  })
  .post("/:id/apply", requireManager, uuidParams, zValidator("json", applySchema), async (c) => {
    const mismatch = explicitProjectProblem(c);
    if (mismatch) return mismatch;
    const inventory = await loadInventory(c, c.req.param("id"));
    if (!inventory) return c.json({ error: "Not found" }, 404);
    const body = c.req.valid("json");
    if (body.destination.organizationId !== c.get("orgId") || body.destination.projectId !== c.get("projectId")) {
      return c.json({ error: "The inventory destination changed; preview again", code: "inventory_destination_changed" }, 409);
    }
    const attemptedAt = new Date();
    const read = await readDocument(c, inventory, attemptedAt);
    if ("response" in read) return read.response;
    const plan = await c.get("entitlements").plan(c.get("orgId"));
    const requested = [...new Set([...(body.remove ?? []), ...(body.removals ?? [])].map((s) => s.trim()).filter(Boolean))];
    if (requested.length > INVENTORY_MAX_ENTRIES) return c.json({ error: `At most ${INVENTORY_MAX_ENTRIES} services can be removed at once` }, 400);
    let prepared = await analyzeCurrent(c, inventory, read.entries, plan);
    if (prepared.analysis.previewToken !== body.previewToken) {
      // A retried apply of an already-applied preview has nothing left to change; finish it as an idempotent no-op.
      // A stale preview must never remove anything or apply unseen edits.
      const candidate = deriveRemovals(prepared.analysis, prepared.current, requested);
      if (!("error" in candidate) && prepared.analysis.creates.length === 0 && prepared.analysis.updates.length === 0 && candidate.removals.length === 0) {
        const noOp = await c.get("repo").applyInventory(c.get("orgId"), c.get("projectId"), inventory.id, {
          source: inventory.source,
          expectedUpdatedAt: inventory.updatedAt,
          expectedStateHash: prepared.analysis.stateHash,
          create: [],
          update: [],
          remove: [],
          maxActive: plan?.maxActiveMonitors ?? null,
          stateHash: inventoryStateHash,
        });
        if (noOp.status === "not_found") return c.json({ error: "Not found" }, 404);
        if (noOp.status === "applied") {
          const current = await c.get("repo").getInventory(c.get("orgId"), inventory.id, c.get("projectScope"));
          return c.json({
            ...prepared.analysis.report,
            inventory: shown(current ?? inventory),
            destination: await destinationOf(c),
            preview: false,
            applied: true,
            created: 0,
            updated: 0,
            removed: 0,
            unchangedCount: prepared.analysis.report.unchanged.length,
          });
        }
      }
      return c.json({ error: "The inventory or its monitors changed since preview; preview again", code: "inventory_preview_stale" }, 409);
    }
    let derived = deriveRemovals(prepared.analysis, prepared.current, requested);
    if ("error" in derived) return c.json({ error: derived.error, code: "inventory_removal_not_missing" }, 400);
    let result = await c.get("repo").applyInventory(c.get("orgId"), c.get("projectId"), inventory.id, {
      source: inventory.source,
      expectedUpdatedAt: inventory.updatedAt,
      expectedStateHash: prepared.analysis.stateHash,
      create: prepared.analysis.creates,
      update: prepared.analysis.updates,
      remove: derived.removals,
      maxActive: plan?.maxActiveMonitors ?? null,
      stateHash: inventoryStateHash,
    });
    // Overlapping applications can race after both previewed the same state. Re-analyse the same document: if it is
    // now a no-op (the other request already made the identical changes), finish idempotently; otherwise the preview
    // is stale and must be reviewed again.
    if (result.status === "stale") {
      prepared = await analyzeCurrent(c, inventory, read.entries, plan);
      derived = deriveRemovals(prepared.analysis, prepared.current, requested);
      if (!("error" in derived) && prepared.analysis.creates.length === 0 && prepared.analysis.updates.length === 0 && derived.removals.length === 0) {
        result = await c.get("repo").applyInventory(c.get("orgId"), c.get("projectId"), inventory.id, {
          source: inventory.source,
          expectedUpdatedAt: inventory.updatedAt,
          expectedStateHash: prepared.analysis.stateHash,
          create: [],
          update: [],
          remove: [],
          maxActive: plan?.maxActiveMonitors ?? null,
          stateHash: inventoryStateHash,
        });
        if (result.status === "stale" || result.status === "conflict") result = { status: "stale", stateHash: prepared.analysis.stateHash };
      } else {
        result = { status: "stale", stateHash: prepared.analysis.stateHash };
      }
    }
    if (result.status === "not_found") return c.json({ error: "Not found" }, 404);
    if (result.status === "stale") {
      return c.json({ error: "The inventory or its monitors changed since preview; preview again", code: "inventory_preview_stale" }, 409);
    }
    if (result.status === "conflict") {
      const message = `Service ID "${result.sourceId}" conflicts with an existing monitor`;
      await c.get("repo").recordInventoryAttempt(c.get("orgId"), inventory.id, { at: attemptedAt, expectedUpdatedAt: inventory.updatedAt, fetched: true, error: message });
      return c.json({ error: message, code: "inventory_identity_conflict" }, 409);
    }
    if (result.status === "limit") {
      const message = `The ${plan?.name} plan allows ${result.limit.max} active monitors`;
      await c.get("repo").recordInventoryAttempt(c.get("orgId"), inventory.id, { at: attemptedAt, expectedUpdatedAt: inventory.updatedAt, fetched: true, error: message });
      return c.json({
        ...prepared.analysis.report,
        destination: await destinationOf(c),
        preview: false,
        error: message,
        code: "monitor_limit",
        limit: result.limit.max,
        active: result.limit.active,
        plan: plan?.id,
        upgradeUrl: plan?.upgradeUrl,
        capacity: { active: result.limit.active, max: result.limit.max, requested: result.requested },
      }, 402);
    }
    const updated = await c.get("repo").getInventory(c.get("orgId"), inventory.id, c.get("projectScope"));
    return c.json({
      ...prepared.analysis.report,
      inventory: shown(updated ?? inventory),
      destination: await destinationOf(c),
      preview: false,
      applied: true,
      created: result.created,
      updated: result.updated,
      removed: result.removed,
      unchangedCount: prepared.analysis.report.unchanged.length,
    });
  });

