import { Hono } from "hono";
import type { AppEnv } from "../env";
import { listedProjects } from "../middleware";
import { assembleProbeHealth, fetchLiveProbe, PROBE_WORKLOAD_WINDOW_MS } from "../probe-health";
import { configuredProbes } from "../probes";

/**
 * Operator view of the configured remote probes. Every probe is read live for readiness and capabilities (GET
 * `/ready` and the capability GET, never a check), while contact history and workload come from the shared records
 * scoped to the active project or the caller's permitted projects in the all-projects view.
 */
export const probes = new Hono<AppEnv>().get("/", async (c) => {
  const repo = c.get("repo");
  const definitions = configuredProbes();
  const projectIds = await listedProjects(c);
  const projectList = ([] as string[]).concat(projectIds);
  const now = new Date();
  const since = new Date(now.getTime() - PROBE_WORKLOAD_WINDOW_MS);
  const [statuses, monitors, workload, liveAnswers] = await Promise.all([
    repo.listProbeStatus(definitions.map((d) => d.id)),
    repo.listMonitors(c.get("orgId"), projectIds),
    repo.regionWorkload(c.get("orgId"), projectIds, since),
    Promise.all(definitions.map((definition) => fetchLiveProbe(definition, now))),
  ]);
  const live = new Map(definitions.map((definition, index) => [definition.id, liveAnswers[index]] as const));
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
