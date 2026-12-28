import { Hono } from "hono";
import type { AppEnv } from "../env";
import { listedProjects } from "../middleware";
import { probeInstanceKey } from "../probe-contact";
import { assembleProbeHealth, PROBE_WORKLOAD_WINDOW_MS, readLiveProbes, recentWorkload } from "../probe-health";
import { configuredProbes } from "../probes";

/**
 * Operator view of the configured remote probes. Every probe is read live for readiness and capabilities (the
 * capability GET and `/ready`, never a check; answers are reused for a few seconds), while contact history and
 * workload come from the shared records scoped to the active project or the caller's permitted projects in the
 * all-projects view.
 */
export const probes = new Hono<AppEnv>().get("/", async (c) => {
  const repo = c.get("repo");
  const definitions = await Promise.all(configuredProbes().map(async (region) => ({
    id: region.id, name: region.name,
    instances: await Promise.all(region.instances.map(async ({ id, url }) => ({ id, url, key: await probeInstanceKey(url) }))),
  })));
  const projectIds = await listedProjects(c);
  const projectList = ([] as string[]).concat(projectIds);
  const now = new Date();
  const since = new Date(now.getTime() - PROBE_WORKLOAD_WINDOW_MS);
  const [statuses, monitors, workload, live] = await Promise.all([
    repo.listProbeStatus(definitions.map((d) => d.id)),
    repo.listMonitors(c.get("orgId"), projectIds),
    recentWorkload(c.get("orgId"), projectList, now, () => repo.regionWorkload(c.get("orgId"), projectIds, since)),
    readLiveProbes(definitions, now),
  ]);
  const allProjects = c.get("allProjects");
  c.header("cache-control", "no-store");
  return c.json(assembleProbeHealth({
    definitions, statuses, monitors, workload, live, now,
    scope: {
      workspaceId: c.get("orgId"),
      projectId: allProjects ? null : c.get("projectId"),
      allProjects,
      projectIds: projectList,
    },
  }));
});
