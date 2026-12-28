import type { Database, Repo } from "@openuptime/repo";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createDb, type Db } from "./client";
import { baseRepo } from "./repo-base";
import { writeRepo } from "./writes";
import { readRepo } from "./reads";
import { historyRepo } from "./history";
import { incidentRepo } from "./incidents";
import { maintenanceRepo } from "./maintenance";
import { mcpRepo } from "./mcp";
import { defaultChannelRepo } from "./default-channels";
import { falseAlarmRepo } from "./false-alarms";
import { cacheRepo } from "./cache";
import { probeRepo } from "./probes";
import { investigationRepo } from "./investigation";
import { inventoryRepo } from "./inventories";
import { alertGroupRepo } from "./alert-groups";
import { inboundRepo } from "./inbound";
import { migrate } from "./migrate";
import * as schema from "./schema";

export { createDb, type Db } from "./client";
export { migrate } from "./migrate";
export * as schema from "./schema";
export * from "drizzle-orm";

export function createRepo(db: Db): Repo {
  const repo: Repo = { ...baseRepo(db), ...defaultChannelRepo(db), ...falseAlarmRepo(db), ...writeRepo(db), ...readRepo(db), ...historyRepo(db), ...incidentRepo(db), ...maintenanceRepo(db), ...cacheRepo(db), ...probeRepo(db), ...investigationRepo(db), ...inventoryRepo(db), ...alertGroupRepo(db), ...inboundRepo(db), ...mcpRepo(db, () => repo) };
  return repo;
}

/** Native Workers binding. PostgreSQL connection strings and migrations are never used by this provider. */
export function openDatabase(binding: D1Database): Database {
  const db = createDb(binding);
  return {
    dialect: "sqlite",
    repo: createRepo(db),
    authDatabase: drizzleAdapter(db, { provider: "sqlite", schema, transaction: false }),
    migrate: () => migrate(binding),
    async query<T>(text: string, params: unknown[] = []) {
      // SQLite supports numbered parameters (?1). Preserve quoted strings and SQL comments verbatim.
      const sql = text.replace(/'(?:(?:'')|[^'])*'|"(?:(?:"")|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|\$(\d+)/g,
        (match, index) => index ? `?${index}` : match);
      return (await binding.prepare(sql).bind(...params.map(value => value instanceof Date ? +value : typeof value === "boolean" ? Number(value) : value)).all<T>()).results;
    },
    close: async () => {},
  };
}
