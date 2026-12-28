import { migrations } from "./migrations.generated";

/** Normally run through wrangler d1 migrations apply before deployment; also available to integration tests. */
export async function migrate(binding: D1Database): Promise<string[]> {
  // Use Wrangler's migration ledger so running this and the documented deployment command is idempotent.
  await binding.prepare("create table if not exists d1_migrations (id integer primary key autoincrement, name text unique, applied_at timestamp default current_timestamp not null)").run();
  const applied = new Set((await binding.prepare("select name from d1_migrations").all<{ name: string }>()).results.map(r => r.name));
  const tags: string[] = [];
  for (const migration of migrations) {
    const name = `${migration.tag}.sql`;
    if (applied.has(name)) continue;
    try {
      await binding.batch([...migration.statements.map(sql => binding.prepare(sql)), binding.prepare("insert into d1_migrations (name) values (?)").bind(name)]);
    } catch (error) {
      // Another caller may have committed this exact migration after our ledger read. The failed batch rolled back.
      if (await binding.prepare("select 1 from d1_migrations where name = ?").bind(name).first()) continue;
      throw error;
    }
    tags.push(migration.tag);
  }
  return tags;
}
