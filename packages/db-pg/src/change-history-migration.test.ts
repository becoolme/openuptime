import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createDb } from "./client";
import { migrate } from "./migrate";
import { MIGRATIONS } from "./migrations.generated";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("field-change history migration", () => {
  it("starts the history of monitors that already have a baseline, and only theirs", async () => {
    const admin = createDb(url!, { max: 1 });
    const name = `change_history_migration_${randomUUID().replaceAll("-", "")}`;
    let db: ReturnType<typeof createDb> | undefined;
    try {
      await admin.$client.unsafe(`create database "${name}"`);
      const fresh = new URL(url!);
      fresh.pathname = `/${name}`;
      db = createDb(fresh.href, { max: 1 });
      const cut = MIGRATIONS.findIndex((m) => m.sql.includes('ADD COLUMN "change_history_since"'));
      expect(cut).toBeGreaterThan(0);
      await migrate(db, MIGRATIONS.slice(0, cut));
      await db.$client.unsafe(`
        insert into organization (id, name, slug, created_at) values ('org', 'Org', 'org', now());
        insert into project (id, organization_id, name) values ('11111111-1111-1111-1111-111111111111', 'org', 'P');
        insert into monitor (organization_id, project_id, name, type, target, interval_sec, change_paths, change_baseline) values
          ('org', '11111111-1111-1111-1111-111111111111', 'tracked', 'http', 'https://example.test', 60, '["$.v"]', '{"$.v":{"found":true,"value":"1"}}'),
          ('org', '11111111-1111-1111-1111-111111111111', 'waiting', 'http', 'https://example.test', 60, '["$.v"]', null);`);
      await migrate(db, MIGRATIONS);
      const rows = await db.$client`select name, change_history_since is not null as started from monitor order by name`;
      expect(rows.map((r) => ({ ...r }))).toEqual([{ name: "tracked", started: true }, { name: "waiting", started: false }]);
    } finally {
      await db?.$client.end();
      await admin.$client.unsafe(`drop database if exists "${name}"`);
      await admin.$client.end();
    }
  });
});
