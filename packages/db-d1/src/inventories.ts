import type { InventoryApplyResult, Monitor, Repo } from "@openuptime/repo";
import { and, asc, eq, getTableColumns, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { type Db, assertion, batch, clearAssertion, clock, decode, inArray, insertWhere, isConflict } from "./client";
import * as schema from "./schema";
import { counted, deleteMonitorQueries, patchPlan } from "./writes";

type InventoryMethods = Pick<Repo,
  | "listInventories" | "getInventory" | "inventoryBySource" | "monitorSourceExists" | "reservedInventorySources" | "inventorySources"
  | "createInventory" | "updateInventory" | "deleteInventory" | "recordInventoryAttempt" | "claimDueInventories" | "applyInventory">;

const I = schema.monitorInventory;
const M = schema.monitor;
const ATTEMPTS = 8;

/** Columns checks write; everything else is configuration, so a new setting joins the comparison by itself. */
const RUNTIME = new Set<string>(["status", "statusChangedAt", "lastCheckedAt", "nextCheckAt", "consecutiveFailures", "consecutiveSuccesses", "consecutiveSlow",
  "runGeneration", "lastRunToken", "lastRunGeneration", "coverageGeneration", "coverageHeartbeatVersion", "mcpGeneration", "mcpObservation", "mcpBaseline", "domainExpiry",
  "changeBaseline", "changeGeneration", "changeHistorySince"]);
const configured = Object.entries(getTableColumns(M)).filter(([key]) => !RUNTIME.has(key)).map(([, column]) => sql.identifier(column.name));
/** One monitor's configuration as a comparable value. D1 functions take at most 32 arguments, hence the nesting. */
const configuration = sql`json_array(${sql.join(
  Array.from({ length: Math.ceil(configured.length / 30) }, (_, i) => sql`json_array(${sql.join(configured.slice(i * 30, i * 30 + 30), sql`, `)})`), sql`, `)})`;

/** Holds while every monitor is configured as it was read; split so no parameter nears D1's value size limit. */
function unchanged(rows: { id: string; configuration: string }[]): SQL[] {
  const checks: SQL[] = [];
  let group: Record<string, string> = {}; let size = 0;
  const close = () => {
    if (size) checks.push(assertion(sql`not exists (select 1 from json_each(${JSON.stringify(group)}) seen where (select ${configuration} from monitor where id = seen.key) is not seen.value)`));
    group = {}; size = 0;
  };
  for (const row of rows) {
    if (size && size + row.configuration.length > 400_000) close();
    group[row.id] = row.configuration; size += row.configuration.length + row.id.length;
  }
  close();
  return checks;
}

/** Inventory connections and the atomic sync of the monitors they manage. */
export function inventoryRepo(db: Db): InventoryMethods {
  const inProject = (orgId: string, projectId: string) => and(eq(I.organizationId, orgId), eq(I.projectId, projectId));
  const one = (orgId: string, id: string, scope: string[] | null) =>
    and(eq(I.id, id), eq(I.organizationId, orgId), scope ? inArray(I.projectId, scope) : undefined);
  const imported = (orgId: string, projectId: string, source: string) =>
    and(eq(M.organizationId, orgId), eq(M.projectId, projectId), eq(M.importSource, source));
  const sources = async (orgId: string, projectId: string) =>
    (await db.select({ source: I.source }).from(I).where(inProject(orgId, projectId))).map((r) => r.source);
  const monitorSourceExists = async (orgId: string, projectId: string, source: string) =>
    (await db.select({ id: M.id }).from(M).where(imported(orgId, projectId, source)).limit(1)).length > 0;

  return {
    async listInventories(orgId, projectId, scope) {
      const ids = ([] as string[]).concat(projectId);
      if (!ids.length) return [];
      return db.select().from(I).where(and(eq(I.organizationId, orgId), inArray(I.projectId, ids), scope ? inArray(I.projectId, scope) : undefined))
        .orderBy(asc(I.name), asc(I.createdAt));
    },
    async getInventory(orgId, id, scope) {
      const [row] = await db.select().from(I).where(one(orgId, id, scope));
      return row ?? null;
    },
    async inventoryBySource(orgId, projectId, source) {
      const [row] = await db.select().from(I).where(and(inProject(orgId, projectId), eq(I.source, source)));
      return row ?? null;
    },
    monitorSourceExists,
    async reservedInventorySources(orgId, projectId) {
      const rows = await db.all<{ source: string }>(sql`select source from monitor_inventory where organization_id = ${orgId} and project_id = ${projectId}
        union select import_source from monitor where organization_id = ${orgId} and project_id = ${projectId} and import_source is not null and import_source <> ''`);
      return rows.map((r) => r.source);
    },
    inventorySources: sources,
    async createInventory(orgId, projectId, input, maxPerWorkspace) {
      // The checks and the insert are one statement, so an import cannot take the source in between.
      const used = sql`exists (select 1 from monitor where organization_id = ${orgId} and project_id = ${projectId} and import_source = ${input.source})`;
      const total = sql`(select count(*) from monitor_inventory where organization_id = ${orgId})`;
      const [[state], rows] = await batch(db, [
        sql`select ${used} as used, ${total} as total`,
        insertWhere(I, { ...input, organizationId: orgId, projectId }, sql`not ${used} and ${total} < ${maxPerWorkspace}`, sql`on conflict (organization_id, project_id, source) do nothing`),
      ]);
      if (rows.length) return decode(I, rows)[0];
      return !state.used && Number(state.total) >= maxPerWorkspace ? { limit: maxPerWorkspace } : null;
    },
    async updateInventory(orgId, id, scope, patch, expectedUpdatedAt) {
      const [row] = await db.update(I).set({ ...patch, updatedAt: new Date(Math.max(Date.now(), expectedUpdatedAt.getTime() + 1)) })
        .where(and(one(orgId, id, scope), eq(I.updatedAt, expectedUpdatedAt))).returning();
      return row ?? null;
    },
    async deleteInventory(orgId, id, scope) {
      return (await db.delete(I).where(one(orgId, id, scope)).returning({ id: I.id })).length > 0;
    },
    async recordInventoryAttempt(orgId, id, attempt) {
      const [row] = await db.update(I).set({
        lastAttemptAt: attempt.at,
        ...(attempt.fetched ? { lastFetchedAt: attempt.at } : {}), ...(attempt.synced ? { lastSyncedAt: attempt.at } : {}),
        ...(attempt.error === undefined ? {} : attempt.error ? { lastError: attempt.error.slice(0, 500), lastErrorAt: attempt.at } : { lastError: null, lastErrorAt: null }),
      }).where(and(one(orgId, id, null), eq(I.updatedAt, attempt.expectedUpdatedAt), or(isNull(I.lastAttemptAt), lte(I.lastAttemptAt, attempt.at)))).returning();
      return row ?? null;
    },
    async claimDueInventories(limit) {
      return db.update(I).set({ nextRefreshAt: sql`${clock} + ${I.refreshIntervalSec} * 1000` })
        .where(inArray(I.id, sql`(select id from monitor_inventory where refresh_enabled = 1 and (next_refresh_at is null or next_refresh_at <= ${clock})
          order by next_refresh_at nulls first limit ${limit})`)).returning();
    },
    async applyInventory(orgId, projectId, inventoryId, input): Promise<InventoryApplyResult> {
      const removalIds = input.remove.map((r) => r.id);
      // Removed monitors free their place; those behind a server never took one.
      const occupied = sql`((${counted(orgId)}) - (select count(*) from monitor where status <> 'paused' and ${inArray(sql`id`, removalIds)}
        and id not in (select monitor_id from server where organization_id = ${orgId} and monitor_id is not null)))`;
      const capped = input.maxActive !== null && input.create.length > 0;
      const managed = imported(orgId, projectId, input.source);
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const [inventories, monitors, [usage]] = await batch(db, [
          db.select().from(I).where(and(eq(I.id, inventoryId), inProject(orgId, projectId))).getSQL(),
          sql`select *, ${configuration} as configuration from monitor where ${managed}`,
          sql`select (${counted(orgId)}) as active, ${occupied} as occupied`,
        ]);
        const [inventory] = decode(I, inventories);
        if (!inventory) return { status: "not_found" };
        const current = decode(M, monitors);
        const stateHash = await input.stateHash(current as Monitor[]);
        const claim = input.refreshClaim;
        if (inventory.source !== input.source || inventory.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
          || (claim && (!inventory.refreshEnabled || inventory.nextRefreshAt?.getTime() !== claim.nextRefreshAt?.getTime()
            || inventory.lastSyncedAt?.getTime() !== claim.lastSyncedAt?.getTime()))
          || stateHash !== input.expectedStateHash) return { status: "stale", stateHash };
        const bySource = new Map(current.map((m) => [(m.importSourceId ?? "").trim(), m]));
        if ([...input.update, ...input.remove].some((r) => bySource.get(r.sourceId.trim())?.id !== r.id)) return { status: "stale", stateHash };
        const taken = new Set(bySource.keys());
        for (const c of input.create) {
          if (taken.has(c.sourceId.trim())) return { status: "conflict", sourceId: c.sourceId };
          taken.add(c.sourceId.trim());
        }
        if (capped && Number(usage.occupied) + input.create.length > input.maxActive!) {
          return { status: "limit", limit: { active: Number(usage.active), max: input.maxActive! }, requested: input.create.length };
        }
        const at = new Date();
        const plans = input.update.map((u) => patchPlan(db, orgId, bySource.get(u.sourceId.trim())!, u.patch));
        try {
          await batch(db, [
            assertion(sql`exists (select 1 from monitor_inventory where id = ${inventoryId} and source = ${input.source} and updated_at = ${inventory.updatedAt.getTime()}
              ${claim ? sql`and refresh_enabled = 1 and next_refresh_at is ${inventory.nextRefreshAt?.getTime() ?? null} and last_synced_at is ${inventory.lastSyncedAt?.getTime() ?? null}` : sql``})
              and (select count(*) from monitor where ${managed}) = ${current.length}
              ${capped ? sql`and ${occupied} + ${input.create.length} <= ${input.maxActive}` : sql``}`),
            ...unchanged(monitors as { id: string; configuration: string }[]),
            ...(removalIds.length ? deleteMonitorQueries(sql`select value from json_each(${JSON.stringify(removalIds)})`) : []),
            ...plans.flatMap((plan) => plan.queries),
            ...input.create.map((c) => insertWhere(M, { ...c.input, organizationId: orgId, projectId, importSource: input.source, importSourceId: c.sourceId })),
            db.update(I).set({ lastAttemptAt: at, lastFetchedAt: at, lastSyncedAt: at, lastError: null, lastErrorAt: null }).where(eq(I.id, inventoryId)).getSQL(),
            clearAssertion,
          ]);
          return { status: "applied", created: input.create.length, updated: input.update.length, removed: input.remove.length };
        } catch (error) {
          // Something it was based on moved: read again, which also tells a stale preview or a full plan apart.
          if (!isConflict(error)) throw error;
        }
      }
      throw new Error("Inventory changed concurrently; retry the sync");
    },
  };
}
