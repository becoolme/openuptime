import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import { listedProjects, requireManager } from "../middleware";
import { alerting, GROUPING_TAG_MISSING, withStoredGrouping } from "./projects";

/** Alert delivery history for the current project (every project in the "All projects" view), newest first. */
export const alertLog = new Hono<AppEnv>().get(
  "/",
  zValidator("query", z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().datetime().optional() })),
  async (c) => {
    const { limit, before } = c.req.valid("query");
    return c.json(await c.get("repo").listDeliveries(c.get("orgId"), await listedProjects(c), { limit, before: before ? new Date(before) : undefined }));
  },
);

/** Workspace preferences. */
export const settings = new Hono<AppEnv>()
  .get("/", async (c) => c.json(await c.get("repo").getSettings(c.get("orgId"))))
  .patch(
    "/",
    requireManager,
    zValidator("json", z.object({ alertLogRetentionDays: z.number().int().min(1).max(365).optional(), checkRetentionDays: z.number().int().min(1).max(365).optional(), monthlyReport: z.boolean().optional() })),
    async (c) => {
      if (c.get("projectScope")) return c.json({ error: "This API key is limited to specific projects" }, 403);
      const v = c.req.valid("json");
      if (Object.values(v).every((x) => x === undefined)) return c.json({ error: "No changes" }, 400);
      return c.json(await c.get("repo").saveSettings(c.get("orgId"), v));
    },
  )
  // repeat and escalation rules for every project that has none of its own
  .get("/alerting", async (c) => c.json(await c.get("repo").getDefaultAlerting(c.get("orgId"))))
  .put("/alerting", requireManager, zValidator("json", alerting), async (c) => {
    if (c.get("projectScope")) return c.json({ error: "This API key is limited to specific projects" }, 403);
    const repo = c.get("repo");
    const v = withStoredGrouping(c.req.valid("json"), await repo.getDefaultAlerting(c.get("orgId")));
    if (v.groupingMode === "tag" && !v.groupingTag) return c.json({ error: GROUPING_TAG_MISSING }, 400);
    if (v.escalation.some((s, i) => i > 0 && s.escalateAfterMin <= v.escalation[i - 1].escalateAfterMin)) return c.json({ error: "Each escalation level must come later than the one before" }, 400);
    const ids = [...new Set(v.escalation.flatMap((s) => s.channelIds))];
    if (ids.length) {
      const found = await repo.channelsByIds(c.get("orgId"), ids);
      if (found.length !== ids.length) return c.json({ error: "An escalation level names a channel that does not exist" }, 400);
      // the default applies to every project, so only workspace-wide channels fit
      if (found.some((ch) => ch.projectId)) return c.json({ error: "The workspace default can only escalate to workspace-wide channels" }, 400);
    }
    return c.json(await repo.saveDefaultAlerting(c.get("orgId"), v));
  });
