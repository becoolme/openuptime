import { zValidator } from "@hono/zod-validator";
import { INBOUND_SOURCES, type InboundIntegration, type NewDelivery, type Repo } from "@openuptime/repo";
import { Hono } from "hono";
import { z } from "zod";
import { dispatchAlert } from "../alerts";
import type { AppEnv } from "../env";
import {
  INBOUND_BODY_BYTES, INBOUND_IP_RATE_LIMIT, INBOUND_RATE_LIMIT, INBOUND_RATE_WINDOW_SEC,
  InboundPayloadError, hashInboundToken, inboundAlertEvent, isInboundSource, newInboundToken,
  parseInboundPayload, tokenHint,
} from "../inbound";
import { log } from "@openuptime/kit/logger";
import { listedProjects, requireManager, uuidParams } from "../middleware";
import { allow, clientIp } from "../ratelimit";

/** Never return a stored credential hash; only the non-secret hint and metadata are visible. */
export function shownInbound<T extends { tokenHash?: string }>(row: T): Omit<T, "tokenHash"> {
  const { tokenHash: _, ...rest } = row;
  return rest;
}

/** Mask an inbound credential in a path before it can reach a log line. */
export const redactInboundPath = (path: string) =>
  path.replace(/^(\/api\/inbound\/webhook\/[^/]+\/)[^/]+/, "$1••••");

const channelIds = z.array(z.string().uuid()).min(1).max(50).transform((ids) => [...new Set(ids)]);
const createBody = z.object({
  source: z.enum(INBOUND_SOURCES),
  name: z.string().trim().min(1).max(80),
  channelIds,
});
const patchBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  channelIds: channelIds.optional(),
  enabled: z.boolean().optional(),
});

async function checkChannels(repo: Repo, orgId: string, projectId: string, ids: string[]): Promise<string | null> {
  const found = await repo.channelsByIds(orgId, ids);
  if (found.length !== ids.length) return "Choose channels that exist in this workspace";
  if (found.some((c) => c.projectId && c.projectId !== projectId)) return "Choose channels from this project or workspace-wide channels";
  return null;
}

const suppressedRow = (integration: InboundIntegration, notify: "opened" | "resolved", incidentId: string, monitorName: string): NewDelivery => ({
  organizationId: integration.organizationId,
  projectId: integration.projectId,
  channelId: null,
  channelName: "Alerts",
  channelType: "none",
  kind: notify === "opened" ? "incident.opened" : "incident.resolved",
  incidentId,
  monitorName,
  ok: false,
  status: "skipped",
  error: "suppressed: maintenance",
  statusMessage: "suppressed: maintenance",
});

/** Authenticated management of project-scoped inbound alert integrations. */
export const inbound = new Hono<AppEnv>()
  .get("/", async (c) => {
    const rows = await c.get("repo").listInboundIntegrations(c.get("orgId"), await listedProjects(c));
    return c.json(rows.map(shownInbound));
  })
  .post("/", requireManager, zValidator("json", createBody), async (c) => {
    if (c.get("allProjects")) return c.json({ error: "Choose a project" }, 400);
    const repo = c.get("repo");
    const orgId = c.get("orgId");
    const projectId = c.get("projectId");
    const v = c.req.valid("json");
    const problem = await checkChannels(repo, orgId, projectId, v.channelIds);
    if (problem) return c.json({ error: problem }, 400);
    const token = newInboundToken();
    const row = await repo.createInboundIntegration(orgId, projectId, {
      source: v.source, name: v.name, channelIds: v.channelIds,
      tokenHash: await hashInboundToken(token), tokenHint: tokenHint(token),
    });
    return c.json({ ...shownInbound(row), token }, 201);
  })
  .get("/:id", uuidParams, async (c) => {
    const repo = c.get("repo");
    const orgId = c.get("orgId");
    const scope = c.get("projectScope");
    const integration = await repo.getInboundIntegration(orgId, c.req.param("id"), scope);
    if (!integration) return c.json({ error: "Not found" }, 404);
    const [alerts, deliveries] = await Promise.all([
      repo.listInboundAlerts(orgId, integration.id, scope),
      repo.inboundIntegrationDeliveries(orgId, integration.id, scope, 50),
    ]);
    return c.json({ integration: shownInbound(integration), alerts, deliveries });
  })
  .patch("/:id", uuidParams, requireManager, zValidator("json", patchBody), async (c) => {
    const repo = c.get("repo");
    const orgId = c.get("orgId");
    const scope = c.get("projectScope");
    const id = c.req.param("id");
    const v = c.req.valid("json");
    const current = await repo.getInboundIntegration(orgId, id, scope);
    if (!current) return c.json({ error: "Not found" }, 404);
    if (v.name === undefined && v.channelIds === undefined && v.enabled === undefined) return c.json({ error: "No changes" }, 400);
    if (v.channelIds) {
      const problem = await checkChannels(repo, orgId, current.projectId, v.channelIds);
      if (problem) return c.json({ error: problem }, 400);
    }
    const row = await repo.updateInboundIntegration(orgId, id, scope, v);
    return row ? c.json(shownInbound(row)) : c.json({ error: "Not found" }, 404);
  })
  .post("/:id/rotate-token", uuidParams, requireManager, async (c) => {
    const repo = c.get("repo");
    const orgId = c.get("orgId");
    const scope = c.get("projectScope");
    const id = c.req.param("id");
    const current = await repo.getInboundIntegration(orgId, id, scope);
    if (!current) return c.json({ error: "Not found" }, 404);
    if (current.revokedAt) return c.json({ error: "This credential was revoked; create a new integration instead" }, 409);
    const token = newInboundToken();
    const row = await repo.updateInboundIntegration(orgId, id, scope, { tokenHash: await hashInboundToken(token), tokenHint: tokenHint(token) });
    return row ? c.json({ ...shownInbound(row), token }) : c.json({ error: "Not found" }, 404);
  })
  .post("/:id/revoke", uuidParams, requireManager, async (c) => {
    const repo = c.get("repo");
    const orgId = c.get("orgId");
    const scope = c.get("projectScope");
    const id = c.req.param("id");
    const current = await repo.getInboundIntegration(orgId, id, scope);
    if (!current) return c.json({ error: "Not found" }, 404);
    const row = current.revokedAt ? current : await repo.updateInboundIntegration(orgId, id, scope, { revokedAt: new Date() });
    return row ? c.json(shownInbound(row)) : c.json({ error: "Not found" }, 404);
  })
  .delete("/:id", uuidParams, requireManager, async (c) => {
    const deleted = await c.get("repo").deleteInboundIntegration(c.get("orgId"), c.req.param("id"), c.get("projectScope"));
    return deleted ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  });

async function readCapped(req: Request, max: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(all);
}

/** Public webhook intake authenticated by a per-integration credential in the path. */
export const inboundWebhook = new Hono<AppEnv>()
  .post("/:source/:token", async (c) => {
    const source = c.req.param("source");
    if (!isInboundSource(source)) return c.json({ error: "Not found" }, 404);
    const token = c.req.param("token");
    const repo = c.get("repo");
    const digest = await hashInboundToken(token);
    const ip = clientIp(c);
    const allowed = (ip ? await allow(repo, `inbound:ip:${ip}`, INBOUND_IP_RATE_LIMIT, INBOUND_RATE_WINDOW_SEC) : true)
      && await allow(repo, `inbound:token:${digest}`, INBOUND_RATE_LIMIT, INBOUND_RATE_WINDOW_SEC);
    if (!allowed) return c.json({ error: "Too many inbound alerts, try again later" }, 429);
    if (!/^oui_[A-Za-z0-9_-]{20,100}$/.test(token)) return c.json({ error: "Invalid inbound credential" }, 401);
    const integration = await repo.inboundIntegrationByTokenHash(digest);
    if (!integration || integration.revokedAt || !integration.enabled || integration.source !== source) {
      return c.json({ error: "Invalid inbound credential" }, 401);
    }
    const declared = Number(c.req.header("content-length") ?? 0);
    if (Number.isFinite(declared) && declared > INBOUND_BODY_BYTES) return c.json({ error: "Payload too large" }, 413);
    const text = await readCapped(c.req.raw, INBOUND_BODY_BYTES);
    if (text === null) return c.json({ error: "Payload too large" }, 413);
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    let alerts;
    try { alerts = await parseInboundPayload(source, payload); }
    catch (e) {
      if (e instanceof InboundPayloadError) return c.json({ error: e.message }, 400);
      throw e;
    }
    let underMaintenance: boolean;
    try { underMaintenance = await repo.projectUnderMaintenance(integration.organizationId, integration.projectId); }
    catch (e) {
      log.error("inbound maintenance lookup failed", { err: e, integrationId: integration.id });
      return c.json({ error: "Temporarily unavailable" }, 503);
    }
    const results = [];
    for (const alert of alerts) {
      const transition = await repo.recordInboundAlert(integration, alert);
      let suppressed = false;
      if (transition.notify && transition.incident) {
        if (underMaintenance) {
          suppressed = true;
          await repo.logDeliveries([suppressedRow(integration, transition.notify, transition.incident.id, alert.summary || integration.name)])
            .catch((e) => log.error("inbound maintenance skip could not be logged", { err: e, integrationId: integration.id }));
        } else {
          await dispatchAlert(repo, integration.organizationId, inboundAlertEvent(integration, alert, transition.incident, transition.notify), integration.channelIds, c.get("entitlements"));
        }
      }
      results.push({
        identity: alert.identity,
        state: alert.state,
        action: transition.action,
        ...(transition.notify ? { notify: transition.notify } : {}),
        ...(transition.reason ? { reason: transition.reason } : {}),
        ...(transition.incident ? { incidentId: transition.incident.id } : transition.alert.incidentId ? { incidentId: transition.alert.incidentId } : {}),
        ...(suppressed ? { suppressed: true } : {}),
      });
    }
    await repo.touchInboundIntegration(integration.id, new Date()).catch((e) => log.error("inbound last-event update failed", { err: e, integrationId: integration.id }));
    return c.json({ accepted: alerts.length, results });
  });
