import type { Repo } from "@openuptime/repo";
import { and, eq, sql } from "drizzle-orm";
import { type Db, clock, insertWhere } from "./client";
import * as s from "./schema";

export function cacheRepo(db: Db): Pick<Repo, "cachedRdap"> {
  return { async cachedRdap(key, load, refreshAheadMs = 0) {
    const deadline = Date.now() + 3000;
    const token = crypto.randomUUID();
    let delay = 100;
    for (;;) {
      const [hit] = await db.select().from(s.rdapCache).where(eq(s.rdapCache.key, key));
      if (hit && +hit.expiresAt > Date.now() + ((hit.value as { error?: unknown })?.error ? 0 : refreshAheadMs)) return hit;
      const [lease] = await db.insert(s.rdapLease).values({ key, token, until: sql`${clock} + 60000` })
        .onConflictDoUpdate({ target: s.rdapLease.key, set: { token, until: sql`${clock} + 60000` }, setWhere: sql`${s.rdapLease.until} <= ${clock}` }).returning();
      if (lease) {
        try {
          const [current] = await db.select().from(s.rdapCache).where(eq(s.rdapCache.key, key));
          if (current && +current.expiresAt > Date.now() + ((current.value as { error?: unknown })?.error ? 0 : refreshAheadMs)) return current;
          const fresh = await load();
          // An expired holder must never overwrite the cache filled by its successor.
          await db.all(insertWhere(s.rdapCache, { key, ...fresh }, sql`exists (select 1 from rdap_lease where key = ${key} and token = ${token} and until > ${clock})`,
            sql`on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at`));
          return fresh;
        } finally { await db.delete(s.rdapLease).where(and(eq(s.rdapLease.key, key), eq(s.rdapLease.token, token))); }
      }
      if (Date.now() >= deadline) throw new Error("RDAP cache refresh is busy");
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(500, delay * 2);
    }
  } };
}
