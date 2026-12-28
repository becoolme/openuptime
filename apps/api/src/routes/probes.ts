import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import { listedProjects, requireManager, uuidParams } from "../middleware";
import { isRegionConfigured, regionConfiguredFor } from "../probes";
import { AUTO, REGION_ID } from "../regions";
import { hashProbeToken, newProbeToken, probeTokenHint } from "../probe-protocol";
import { enrolledProbeView } from "../outbound-probes";

const enrollBody = z.object({
  name: z.string().trim().min(1).max(80),
  region: z.string().regex(REGION_ID, "Use lowercase letters, digits and dashes, 2 to 24 characters"),
});

/**
 * Enrolled outbound probes of a project. Enrollment returns the bearer token once; the list exposes only connection
 * state, capabilities and last-seen times so the health view never reveals a credential or a private target.
 */
export const probes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const rows = await c.get("repo").listEnrolledProbes(c.get("orgId"), await listedProjects(c));
    const now = Date.now();
    c.header("cache-control", "no-store");
    return c.json({ probes: rows.map((p) => enrolledProbeView(p, now)), observedAt: new Date(now).toISOString() });
  })
  .post("/", requireManager, zValidator("json", enrollBody), async (c) => {
    const repo = c.get("repo");
    const orgId = c.get("orgId");
    const projectId = c.get("projectId");
    const v = c.req.valid("json");
    if (v.region === AUTO || isRegionConfigured(v.region)) {
      return c.json({ error: "That region id is reserved on this deployment; choose another", code: "region_reserved" }, 400);
    }
    if (await regionConfiguredFor(repo, orgId, projectId, v.region)) {
      return c.json({ error: "An active probe already uses that region", code: "region_in_use" }, 409);
    }
    const token = newProbeToken();
    const created = await repo.createEnrolledProbe({
      organizationId: orgId, projectId, name: v.name, region: v.region,
      tokenHash: await hashProbeToken(token), tokenHint: probeTokenHint(token),
    });
    if (!created) return c.json({ error: "An active probe already uses that region", code: "region_in_use" }, 409);
    return c.json({ probe: enrolledProbeView(created), token }, 201);
  })
  .post("/:id/rotate", uuidParams, requireManager, async (c) => {
    const repo = c.get("repo");
    const current = await repo.enrolledProbe(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!current) return c.json({ error: "Not found" }, 404);
    if (current.revokedAt) return c.json({ error: "A revoked probe cannot be rotated; enroll a new one", code: "probe_revoked" }, 409);
    const token = newProbeToken();
    const updated = await repo.rotateEnrolledProbeToken(c.get("orgId"), current.id, c.get("projectScope"), await hashProbeToken(token), probeTokenHint(token));
    if (!updated) return c.json({ error: "Not found" }, 404);
    c.header("cache-control", "no-store");
    return c.json({ probe: enrolledProbeView(updated), token });
  })
  .delete("/:id", uuidParams, requireManager, async (c) => {
    const revoked = await c.get("repo").revokeEnrolledProbe(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    if (!revoked) return c.json({ error: "Not found" }, 404);
    return c.body(null, 204);
  });
