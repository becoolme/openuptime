import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDatabase } from "./test-db";
import { createDb, createRepo, schema as s } from "./index";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { readFileSync, readdirSync } from "node:fs";
import { migrations } from "./migrations.generated";

let test: Awaited<ReturnType<typeof testDatabase>>;
let projectId: string;
const org = "query-cost";
const ids: string[] = [];
beforeAll(async () => {
  test = await testDatabase();
  await test.db.insert(s.organization).values({ id: org, name: org, slug: org, createdAt: new Date() });
  projectId = await test.repo.ensureDefaultProject(org);
  for (let i = 0; i < 3; i++) ids.push((await test.db.insert(s.monitor).values({ name: `cost-${i}`, organizationId: org, projectId, target: "https://1.1.1.1/" }).returning())[0].id);
  for (const id of ids) await test.binding.prepare(`with recursive hours(x) as (select 0 union all select x+1 from hours where x < 23)
    insert into check_rollup (monitor_id, bucket, total, ok, latency_sum, latency_n)
    select ?, cast(unixepoch('subsec') / 3600 as integer) * 3600000 - x * 3600000, 60, 60, 6000, 60 from hours`).bind(id).run();
}, 30000);
afterAll(async () => { await test?.close(); });

async function measureList() {
  const reads: { query: string; params: unknown[] }[] = [];
  const binding = new Proxy(test.binding, { get(target, key) {
    if (key !== "prepare") { const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value; }
    return (query: string) => {
      function wrap(statement: D1PreparedStatement, params: unknown[]): D1PreparedStatement {
        return new Proxy(statement, { get(target, key) {
          if (key === "bind") return (...params: unknown[]) => wrap(target.bind(...params), params);
          if (["raw", "all", "run"].includes(String(key))) return (...args: unknown[]) => {
            if (/^select\b/i.test(query)) reads.push({ query, params });
            return (Reflect.get(target, key) as (...args: unknown[]) => unknown).apply(target, args);
          };
          const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
        } });
      }
      return wrap(target.prepare(query), []);
    };
  } });
  // list sparklines use a native D1 batch; measure those same seeks explicitly below too.
  const rows = await createRepo(createDb(binding)).listMonitors(org, projectId);
  const metrics = await Promise.all(reads.map(async r => (await test.binding.prepare(r.query).bind(...r.params).all()).meta.rows_read));
  const spark = await test.binding.batch(ids.map(id => test.binding.prepare("select latency_ms from check_result where monitor_id = ? and checked_at >= ? order by checked_at desc, id desc limit 30").bind(id, Date.now() - 86400000)));
  return { rows, scanned: metrics.reduce((a, n) => a + n, 0) + spark.reduce((a, result) => a + result.meta.rows_read, 0) };
}
async function seed(n: number, offset = 0) {
  for (const id of ids) await test.binding.prepare(`with recursive n(x) as (select 1 union all select x+1 from n where x < ?)
    insert into check_result (id, monitor_id, checked_at, ok, latency_ms)
    select lower(hex(randomblob(16))), ?, cast(unixepoch('subsec')*1000 as integer) - (x + ?) * 60000, 1, x from n`).bind(n, id, offset).run();
}

describe("D1 read budgets", () => {
  it("keeps list reads bounded when raw history grows from 3,000 to 30,000 rows", async () => {
    await seed(1000); const small = await measureList();
    await seed(9000, 1000); const large = await measureList();
    console.info(`D1 monitor list: ${small.scanned} rows read with 3,000 checks; ${large.scanned} with 30,000 checks`);
    expect(large.rows.every(m => m.spark.length === 30)).toBe(true);
    expect(large.scanned).toBeLessThan(400);
    expect(large.scanned).toBeLessThanOrEqual(small.scanned + 20);
    // Negative control: removing the ordering indexes must break the cheap-seek guarantee.
    await test.binding.prepare("drop index check_result_monitor_time_idx").run();
    await test.binding.prepare("drop index check_result_expiry_idx").run();
    try {
      const expensive = await measureList(); expect(expensive.scanned).toBeGreaterThan(1000);
    } finally {
      await test.binding.prepare("create index check_result_monitor_time_idx on check_result(monitor_id, checked_at, id)").run();
      await test.binding.prepare("create index check_result_expiry_idx on check_result(checked_at)").run();
    }
  });
  it("seeks the due-monitor index and raw-check time index", async () => {
    const due = await test.binding.prepare("explain query plan select id from monitor where not paused and next_check_at <= ? order by next_check_at limit 25").bind(Date.now()).all();
    expect(JSON.stringify(due.results)).toContain("monitor_due_idx");
    const checks = await test.binding.prepare("explain query plan select latency_ms from check_result where monitor_id = ? order by checked_at desc, id desc limit 30").bind(ids[0]).all();
    expect(JSON.stringify(checks.results)).toContain("check_result_monitor_time_idx");
  });
  it("keeps generated embedded migrations identical to Wrangler migrations", () => {
    const names = readdirSync(new URL("../drizzle/", import.meta.url)).filter(n => n.endsWith(".sql")).sort();
    expect(migrations.map(m => `${m.tag}.sql`)).toEqual(names);
    for (const [i, name] of names.entries()) expect(migrations[i].statements).toEqual(readFileSync(new URL(`../drizzle/${name}`, import.meta.url), "utf8").split("--> statement-breakpoint").map(s => s.trim()).filter(Boolean));
  });
});
