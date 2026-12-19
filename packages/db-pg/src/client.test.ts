import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createDb } from "./client";
import { project } from "./schema";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("named statements", () => {
  const named = createDb(url!, { max: 1, prepare: true });
  const plain = createDb(url!, { max: 1 });
  afterAll(() => Promise.all([named.$client.end(), plain.$client.end()]));

  type Executor = Pick<typeof named, "execute">;
  const statements = async (db: Executor) =>
    ((await db.execute(sql`select statement from pg_prepared_statements where name <> ''`)) as unknown as { statement: string }[]).map((r) => r.statement);
  const id = "00000000-0000-0000-0000-000000000000";

  it("are used for builder, raw and transaction queries when asked for", async () => {
    await named.select({ id: project.id }).from(project).where(eq(project.id, id));
    await named.execute(sql`select ${1}::int as root`);
    await named.$client.unsafe("select $1::int as client", [1]);
    await named.transaction(async (tx) => {
      await tx.execute(sql`select ${1}::int as outer_tx`);
      await tx.transaction((inner) => inner.execute(sql`select ${1}::int as inner_tx`));
    });
    const seen = (await statements(named)).join("\n");
    for (const part of ['from "project"', "as root", "as client", "as outer_tx", "as inner_tx"]) expect(seen).toContain(part);
  });

  it("give the same values on first and repeated use", async () => {
    const at = new Date("2026-12-19T00:00:00.000Z").toISOString();
    const read = () => named.execute(sql`select ${at}::timestamptz = '2026-12-19T00:00:00Z' as t, ${JSON.stringify({ a: 1 })}::jsonb ->> 'a' as j, ${null}::text as n`);
    const first = [...(await read())];
    expect(first).toEqual([{ t: true, j: "1", n: null }]);
    expect([...(await read())]).toEqual(first);
  });

  it("roll back a failed transaction and leave the connection usable", async () => {
    await expect(named.transaction((tx) => tx.execute(sql`select 1 / ${0}::int`))).rejects.toThrow();
    expect([...(await named.execute(sql`select ${2}::int as v`))]).toEqual([{ v: 2 }]);
  });

  it("stay off by default, for databases behind a pgbouncer without support", async () => {
    await plain.execute(sql`select ${1}::int as v`);
    expect(await statements(plain)).toEqual([]);
  });
});
