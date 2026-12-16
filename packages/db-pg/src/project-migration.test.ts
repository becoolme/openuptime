import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createDb } from "./client";
import { migrate } from "./migrate";
import { MIGRATIONS } from "./migrations.generated";

const url = process.env.DATABASE_URL;
const TARGET = "0060_happy_sunset_bain";
const PA_OLD = "11111111-1111-1111-1111-111111111111";
const PA_NEW = "22222222-2222-2222-2222-222222222222";
const PB_ONE = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1";
const PB_TWO = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2";
const PB_THREE = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb3";

// The legacy rows below were valid under the old single-column project foreign keys: null projects and references into
// another workspace's project. The migration must repair them without collapsing project-keyed rows onto one another.
const LEGACY_ROWS = `
insert into organization (id,name,slug,created_at) values
 ('org-a','Org A','org-a',now()),('org-b','Org B','org-b',now());
insert into project (id,organization_id,name,created_at) values
 ('${PA_OLD}','org-a','A old',now() - interval '2 days'),
 ('${PA_NEW}','org-a','A new',now()),
 ('${PB_ONE}','org-b','B one',now() - interval '1 day'),
 ('${PB_TWO}','org-b','B two',now()),
 ('${PB_THREE}','org-b','B three',now());
insert into monitor (id,organization_id,project_id,name,type,target,interval_sec,import_source,import_source_id,created_at) values
 ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1','org-a','${PA_OLD}','valid','tcp','127.0.0.1:1',60,'uptimerobot','42',now() - interval '4 days'),
 ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2','org-a',null,'null-project','tcp','127.0.0.1:2',60,'uptimerobot','42',now() - interval '3 days'),
 ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3','org-a','${PB_ONE}','cross','tcp','127.0.0.1:3',60,'uptimerobot','43',now() - interval '2 days'),
 ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa4','org-a','${PA_NEW}','other-project','tcp','127.0.0.1:4',60,'uptimerobot','42',now() - interval '1 day');
insert into incident (organization_id,monitor_id,project_id,title,number,started_at) values
 ('org-a',null,null,'manual-null',null,now() - interval '3 days'),
 ('org-a','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3','${PB_ONE}','cross',7,now() - interval '2 days'),
 ('org-a','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1','${PA_OLD}','valid',1,now() - interval '1 day'),
 ('org-a','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1','${PA_NEW}','wrong-project',5,now() - interval '60 hours');
insert into maintenance_window (organization_id,project_id,name,starts_at,ends_at,monitor_ids) values
 ('org-a',null,'null-window',now(),now()+interval '1 hour','{}'),
 ('org-a','${PB_ONE}','cross-window',now(),now()+interval '1 hour','{}');
insert into status_page (organization_id,project_id,slug,title) values
 ('org-a',null,'null-page','Null Page'),
 ('org-a','${PB_ONE}','cross-page','Cross Page');
insert into alert_channel (organization_id,project_id,type,name,config) values
 ('org-a','${PB_ONE}','email','cross','{}'),
 ('org-a',null,'email','workspace','{}');
insert into alert_delivery (organization_id,project_id,channel_name,channel_type,kind,ok) values
 ('org-a','${PB_ONE}','cross','email','incident.opened',true),
 ('org-a',null,'workspace','email','incident.opened',true);
insert into server (organization_id,project_id,machine_id,name) values
 ('org-a','${PB_ONE}','same-machine','cross one'),
 ('org-a','${PB_TWO}','same-machine','cross two');
insert into server_agent_key (organization_id,project_id,key) values
 ('org-a','${PB_ONE}','key-one'),
 ('org-a','${PB_TWO}','key-two');
`;

describe.skipIf(!url)("project ownership migration", () => {
  it("repairs nullable and cross-workspace project references before enforcing them", async () => {
    const admin = createDb(url!, { max: 1 });
    const name = `project_migration_${randomUUID().replaceAll("-", "")}`;
    let db: ReturnType<typeof createDb> | undefined;
    try {
      await admin.$client.unsafe(`create database "${name}"`);
      const fresh = new URL(url!);
      fresh.pathname = `/${name}`;
      db = createDb(fresh.href, { max: 3 });
      const cut = MIGRATIONS.findIndex((m) => m.tag === TARGET);
      expect(cut).toBeGreaterThan(0);
      await migrate(db, MIGRATIONS.slice(0, cut));
      await db.$client.unsafe(LEGACY_ROWS);

      expect(await migrate(db, MIGRATIONS.slice(0, cut + 1))).toEqual([TARGET]);

      const monitors = await db.$client<{ name: string; project_id: string; import_source: string | null; import_source_id: string | null }[]>`
        select name, project_id, import_source, import_source_id from monitor order by name`;
      expect(monitors).toEqual([
        { name: "cross", project_id: PA_OLD, import_source: "uptimerobot", import_source_id: "43" },
        { name: "null-project", project_id: PA_OLD, import_source: null, import_source_id: null },
        { name: "other-project", project_id: PA_NEW, import_source: "uptimerobot", import_source_id: "42" },
        { name: "valid", project_id: PA_OLD, import_source: "uptimerobot", import_source_id: "42" },
      ]);

      const incidents = await db.$client<{ title: string; project_id: string; number: number }[]>`
        select title, project_id, number from incident order by title`;
      expect(incidents).toEqual([
        { title: "cross", project_id: PA_OLD, number: 4 },
        { title: "manual-null", project_id: PA_OLD, number: 2 },
        { title: "valid", project_id: PA_OLD, number: 1 },
        { title: "wrong-project", project_id: PA_OLD, number: 3 },
      ]);

      const maintenance = await db.$client<{ project_id: string }[]>`select project_id from maintenance_window order by name`;
      expect(maintenance).toEqual([{ project_id: PA_OLD }, { project_id: PA_OLD }]);
      const pages = await db.$client<{ project_id: string }[]>`select project_id from status_page order by title`;
      expect(pages).toEqual([{ project_id: PA_OLD }, { project_id: PA_OLD }]);
      const channels = await db.$client<{ project_id: string | null }[]>`select project_id from alert_channel order by name`;
      expect(channels).toEqual([{ project_id: PA_OLD }, { project_id: null }]);
      const deliveries = await db.$client<{ project_id: string | null }[]>`select project_id from alert_delivery order by channel_name`;
      expect(deliveries).toEqual([{ project_id: PA_OLD }, { project_id: null }]);

      // Servers and agent keys keep their distinct projects; their workspace is repaired instead. Moving both into one
      // fallback project would violate one-key-per-project and the machine uniqueness rule.
      const servers = await db.$client<{ organization_id: string; project_id: string; machine_id: string }[]>`select organization_id, project_id, machine_id from server order by project_id`;
      expect(servers).toEqual([
        { organization_id: "org-b", project_id: PB_ONE, machine_id: "same-machine" },
        { organization_id: "org-b", project_id: PB_TWO, machine_id: "same-machine" },
      ]);
      const keys = await db.$client<{ organization_id: string; project_id: string }[]>`select organization_id, project_id from server_agent_key order by project_id`;
      expect(keys).toEqual([
        { organization_id: "org-b", project_id: PB_ONE },
        { organization_id: "org-b", project_id: PB_TWO },
      ]);

      const [bad] = await db.$client<{ n: number }[]>`
        select (
          (select count(*) from monitor m join project p on p.id = m.project_id where p.organization_id <> m.organization_id) +
          (select count(*) from incident i join project p on p.id = i.project_id where p.organization_id <> i.organization_id) +
          (select count(*) from maintenance_window w join project p on p.id = w.project_id where p.organization_id <> w.organization_id) +
          (select count(*) from status_page s join project p on p.id = s.project_id where p.organization_id <> s.organization_id) +
          (select count(*) from alert_channel c join project p on p.id = c.project_id where p.organization_id <> c.organization_id) +
          (select count(*) from alert_delivery d join project p on p.id = d.project_id where p.organization_id <> d.organization_id) +
          (select count(*) from server s join project p on p.id = s.project_id where p.organization_id <> s.organization_id) +
          (select count(*) from server_agent_key k join project p on p.id = k.project_id where p.organization_id <> k.organization_id)
        )::int as n`;
      expect(bad.n).toBe(0);
      const [workspaceChannel] = await db.$client<{ n: string }[]>`
        select count(*)::text as n from alert_channel where organization_id = 'org-a' and project_id is null`;
      expect(Number(workspaceChannel.n)).toBe(1);

      await expect(db.$client`
        insert into monitor (organization_id, project_id, name, type, target, interval_sec)
        values ('org-a', ${PB_ONE}, 'rejected', 'tcp', '127.0.0.1:9', 60)`).rejects.toThrow();
      await expect(db.$client`
        insert into monitor (organization_id, project_id, name, type, target, interval_sec)
        values ('org-a', null, 'rejected-null', 'tcp', '127.0.0.1:10', 60)`).rejects.toThrow();
      const crossProjectWrites = [
        () => db!.$client`insert into incident (organization_id, project_id, title) values ('org-a', ${PB_ONE}, 'rejected')`,
        () => db!.$client`insert into maintenance_window (organization_id, project_id, name, starts_at, ends_at) values ('org-a', ${PB_ONE}, 'rejected', now(), now() + interval '1 hour')`,
        () => db!.$client`insert into status_page (organization_id, project_id, slug, title) values ('org-a', ${PB_ONE}, 'rejected-cross', 'Rejected')`,
        () => db!.$client`insert into alert_channel (organization_id, project_id, type, name, config) values ('org-a', ${PB_ONE}, 'email', 'rejected', '{}'::jsonb)`,
        () => db!.$client`insert into alert_delivery (organization_id, project_id, channel_name, channel_type, kind, ok) values ('org-a', ${PB_ONE}, 'rejected', 'email', 'incident.opened', true)`,
        () => db!.$client`insert into server (organization_id, project_id, machine_id, name) values ('org-a', ${PB_ONE}, 'rejected-machine', 'rejected')`,
        () => db!.$client`insert into server_agent_key (organization_id, project_id, key) values ('org-a', ${PB_THREE}, 'rejected-key')`,
      ];
      for (const write of crossProjectWrites) await expect(write()).rejects.toThrow();
      const nullProjectWrites = [
        () => db!.$client`insert into incident (organization_id, project_id, title) values ('org-a', null, 'rejected')`,
        () => db!.$client`insert into maintenance_window (organization_id, project_id, name, starts_at, ends_at) values ('org-a', null, 'rejected', now(), now() + interval '1 hour')`,
        () => db!.$client`insert into status_page (organization_id, project_id, slug, title) values ('org-a', null, 'rejected-null', 'Rejected')`,
      ];
      for (const write of nullProjectWrites) await expect(write()).rejects.toThrow();
    } finally {
      await db?.$client.end();
      await admin.$client.unsafe(`drop database if exists "${name}"`);
      await admin.$client.end();
    }
  });
});
