import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import { isManager, listedProjects, requireManager, uuidParams } from "../middleware";
import { probeInstanceKey } from "../probe-contact";
import { assembleProbeHealth, PROBE_WORKLOAD_WINDOW_MS, readLiveProbes, recentWorkload } from "../probe-health";
import { configuredProbes, isRegionConfigured, regionConfiguredFor } from "../probes";
import { AUTO, REGION_ID } from "../regions";
import { hashProbeToken, newProbeToken, probeTokenHint } from "../probe-protocol";
import { enrolledProbeView } from "../outbound-probes";

const enrollBody = z.object({
  name: z.string().trim().min(1).max(80),
  region: z.string().regex(REGION_ID, "Use lowercase letters, digits and dashes, 2 to 24 characters"),
});

/**
 * Operator view of the remote probes: the ones this deployment is configured with (`probes`) and the outbound ones the
 * caller's projects enrolled (`enrolled`). Every configured probe is read live for readiness and capabilities (the
 * capability GET and `/ready`, never a check; answers are reused for a few seconds), while contact history and
 * workload come from the shared records scoped to the active project or the caller's permitted projects in the
 * all-projects view. Enrollment and rotation return the bearer token once; the list never carries a credential or a
 * private target.
 */
export const probes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const repo = c.get("repo");
    const orgId = c.get("orgId");
    const definitions = await Promise.all(configuredProbes().map(async (region) => ({
      id: region.id, name: region.name,
      instances: await Promise.all(region.instances.map(async ({ id, url }) => ({ id, url, key: await probeInstanceKey(url) }))),
    })));
    const projectIds = await listedProjects(c);
    const projectList = ([] as string[]).concat(projectIds);
    const now = new Date();
    const since = new Date(now.getTime() - PROBE_WORKLOAD_WINDOW_MS);
    const [statuses, monitors, workload, live, enrolled] = await Promise.all([
      repo.listProbeStatus(definitions.map((d) => d.id)),
      repo.listMonitors(orgId, projectIds),
      recentWorkload(orgId, projectList, now, () => repo.regionWorkload(orgId, projectIds, since)),
      readLiveProbes(definitions, now),
      repo.listEnrolledProbes(orgId, projectIds),
    ]);
    const allProjects = c.get("allProjects");
    c.header("cache-control", "no-store");
    return c.json({
      ...assembleProbeHealth({
        definitions, statuses, monitors, workload, live, now,
        scope: { workspaceId: orgId, projectId: allProjects ? null : c.get("projectId"), allProjects, projectIds: projectList },
      }),
      enrolled: enrolled.map((p) => enrolledProbeView(p, now.getTime())),
      canManage: !allProjects && await isManager(c),
    });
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
