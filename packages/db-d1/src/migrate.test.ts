import { expect, it } from "vitest";
import { migrations } from "./migrations.generated";
import { testDatabase } from "./test-db";

it("preserves history, links and revision triggers when upgrading an existing D1 database", async () => {
  const original = migrations[0];
  const test = await testDatabase(async db => {
    const seed = [
      "create table d1_migrations (id integer primary key autoincrement, name text unique, applied_at timestamp default current_timestamp not null)",
      ...original.statements,
      "insert into organization (id, name, slug, created_at) values ('w', 'Test', 'test', 1)",
      "insert into project (id, organization_id, name) values ('p', 'w', 'First')",
      "insert into monitor (id, organization_id, project_id, name, target) values ('m', 'w', 'p', 'Service', 'https://example.org')",
      "insert into monitor (id, organization_id, project_id, name, target, depends_on_monitor_id) values ('n', 'w', 'p', 'Child', 'https://example.org', 'm')",
      "insert into check_result (id, monitor_id, ok) values ('c', 'm', 1)",
      "insert into incident (id, organization_id, project_id, monitor_id, title) values ('i', 'w', 'p', 'm', 'Offline')",
      "insert into incident_update (id, incident_id, status, body) values ('u', 'i', 'investigating', 'Checking')",
    ];
    await db.batch([...seed.map(q => db.prepare(q)), db.prepare("insert into d1_migrations (name) values (?)").bind(original.tag + ".sql")]);
  });
  try {
    const { repo, binding } = test;
    expect(await repo.getMonitor("w", "n", null)).toMatchObject({ dependsOnMonitorId: "m", changePaths: [] });
    expect(await repo.incidentDetail("w", "i", ["p"])).toMatchObject({ incident: { monitorId: "m" }, updates: [{ id: "u" }] });
    expect((await repo.monitorDetail("w", "m", ["p"]))?.results).toMatchObject([{ id: "c", ok: true }]);
    const revision = () => binding.prepare("select revision from d1_monitor_revision where monitor_id = 'm'").first<number>("revision");
    const before = await revision();
    expect(before).toBeGreaterThan(0);
    await repo.setMonitorState("m", { status: "up" });
    expect(await revision()).toBeGreaterThan(before!);
    expect((await binding.prepare("pragma foreign_key_check").all()).results).toEqual([]);
  } finally {
    await test.close();
  }
}, 30000);
