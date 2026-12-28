import type { Repo } from "@openuptime/repo";
import { sql } from "drizzle-orm";
import { type Db } from "./client";

export function defaultChannelRepo(db: Db): Pick<Repo, "addDefaultEmailChannels"> {
  return { async addDefaultEmailChannels(o = {}) {
    const rows = await db.all(sql`insert into alert_channel (id, organization_id, project_id, type, name, config, enabled, auto_enable)
      select lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-a' || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
        m.organization_id, null, 'email', 'Email', json_object('to', u.email), 1, 1
      from member m join "user" u on u.id = m.user_id where m.role = 'owner' and u.email_verified
      ${o.ownerId ? sql`and m.user_id = ${o.ownerId}` : sql``} ${o.orgId ? sql`and m.organization_id = ${o.orgId}` : sql``}
      and not exists (select 1 from alert_channel c where c.organization_id = m.organization_id) returning id`);
    return rows.length;
  } };
}
