import type { Repo } from "@openuptime/repo";
import { type Db, batch, decode, insertWhere } from "./client";
import * as s from "./schema";

/** Calendar recurrence with PostgreSQL's later-offset choice for overlaps and forward choice for gaps. */
export function recurrenceStarts(first: Date, until: string, timeZone: string, frequency: "daily" | "weekly") {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const local = (at: number) => { const p = Object.fromEntries(format.formatToParts(at).map(p => [p.type, p.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) + ((at % 1000) + 1000) % 1000; };
  const wall = local(+first); const end = Date.parse(until); const values = new Set<number>();
  for (let n = 0; n <= 366; n++) {
    const desired = wall + n * (frequency === "weekly" ? 7 : 1) * 86400000;
    const offsets = [...new Set([-172800000, -86400000, 0, 86400000, 172800000].map(delta => local(desired + delta) - (desired + delta)))];
    const candidates = offsets.map(offset => desired - offset);
    const matches = candidates.filter(at => local(at) === desired);
    const at = n === 0 ? +first : Math.max(...(matches.length ? matches : candidates));
    if (at > end) break;
    values.add(at);
  }
  return [...values].sort((a, b) => a - b);
}
export function maintenanceRepo(db: Db): Pick<Repo, "createMaintenance"> {
  return { async createMaintenance(orgId, projectId, w) {
    if (!w.recurrence) return (await db.insert(s.maintenanceWindow).values({ ...w, organizationId: orgId, projectId }).returning())[0];
    const starts = recurrenceStarts(w.startsAt, w.recurrence.until, w.recurrence.timeZone, w.recurrence.frequency);
    const seriesId = crypto.randomUUID(); const duration = +w.endsAt - +w.startsAt;
    const rows = await batch(db, starts.map(at => insertWhere(s.maintenanceWindow, { ...w, organizationId: orgId, projectId, seriesId, startsAt: new Date(at), endsAt: new Date(at + duration) })));
    return decode(s.maintenanceWindow, rows[0])[0];
  } };
}
