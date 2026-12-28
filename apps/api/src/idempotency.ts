import { log } from "@openuptime/kit/logger";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "./env";

/**
 * `Idempotency-Key` support for create endpoints, so a retried POST (a dropped connection, a timeout) answers with
 * the first response instead of creating a second record. The first request claims the key, runs, and stores its
 * successful response for a day; a retry with the same key and body replays it, the same key with a different body is
 * refused, and a concurrent duplicate is told to retry. A request the handler refuses claims nothing once it is done,
 * so its key can be retried. Without the header nothing changes.
 *
 * Registered behind `requireOrg`, so the claim is scoped to the verified credential and workspace. Import is not
 * listed: it is already retry-safe through its unique source identity.
 */
export const IDEMPOTENT_PATHS = new Set([
  "/api/monitors",
  "/api/projects",
  "/api/incidents",
  "/api/channels",
  "/api/status-pages",
  "/api/workspaces",
  "/api/maintenance",
]);

const KEY = /^[A-Za-z0-9._:-]{1,128}$/;
/** Bodies larger than this are not hashed or stored; create bodies are far smaller (import, at several MB, is excluded anyway). */
const MAX_BODY_BYTES = 1024 * 1024;
/** Stored responses larger than this are not replayed; the claim is released instead, as if no key had been sent. */
const MAX_STORED_RESPONSE = 256 * 1024;

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Read a clone of the request body up to `max` bytes; null when it is larger (chunked bodies carry no length to check first). */
async function readBounded(request: Request, max: number): Promise<ArrayBuffer | null> {
  const body = request.clone().body;
  if (!body) return new ArrayBuffer(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

export const idempotency = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.method !== "POST" || !IDEMPOTENT_PATHS.has(c.req.path)) return next();
  const key = c.req.header("idempotency-key");
  if (!key) return next();
  if (!KEY.test(key)) return c.json({ error: "Invalid Idempotency-Key", code: "invalid_idempotency_key" }, 400);
  const principal = c.get("requestPrincipal");
  if (!principal) return next(); // behind requireOrg this is unreachable; never scope a claim to an unverified caller
  if (Number(c.req.header("content-length") ?? 0) > MAX_BODY_BYTES) return next();
  const caller = principal.kind === "session" ? `session:${principal.userId}` : principal.kind === "api-key" ? `api-key:${principal.credentialId}` : `oauth:${principal.clientId}:${principal.userId}`;
  // the project is part of the scope: the same key sent to another project is a different create, never a replay of
  // a record that lives (and may not even be visible) there
  const scope = `${caller}|project:${principal.projectId}`;
  const input = { scope, organizationId: principal.orgId, method: c.req.method, path: c.req.path, key, requestHash: "" };
  const rawBody = await readBounded(c.req.raw, MAX_BODY_BYTES);
  if (rawBody === null) return next(); // too large to hash and store: run the request without a claim, as if no key was sent
  input.requestHash = await sha256(rawBody);
  const repo = c.get("repo");
  const claim = await repo.claimIdempotencyKey(input);
  if (!claim.claimed) {
    const { record } = claim;
    if (record.requestHash !== input.requestHash) {
      return c.json({ error: "This Idempotency-Key was already used with a different request", code: "idempotency_key_mismatch" }, 422);
    }
    if (record.state === "completed" && record.responseStatus !== null) {
      return new Response(record.responseBody ?? "", {
        status: record.responseStatus,
        headers: {
          ...(record.responseContentType ? { "content-type": record.responseContentType } : {}),
          "idempotency-replayed": "true",
        },
      });
    }
    return c.json({ error: "A request with this Idempotency-Key is still in progress; retry it", code: "idempotency_in_progress" }, 409);
  }
  const { claimId } = claim;
  try {
    await next();
  } catch (e) {
    await repo.releaseIdempotencyKey(input, claimId).catch(() => {});
    throw e;
  }
  const status = c.res.status;
  // only a successful creation is stored: a refusal (a validation error, a plan cap) releases the key, so the same
  // key can be retried once its reason is gone instead of replaying that refusal for a day
  if (status < 200 || status >= 300) {
    await repo.releaseIdempotencyKey(input, claimId).catch(() => {});
    return;
  }
  if (Number(c.res.headers.get("content-length") ?? 0) > MAX_STORED_RESPONSE) {
    await repo.releaseIdempotencyKey(input, claimId).catch(() => {});
    return;
  }
  const body = await c.res.clone().text().catch(() => null);
  if (body === null || body.length > MAX_STORED_RESPONSE) {
    await repo.releaseIdempotencyKey(input, claimId).catch(() => {});
    return;
  }
  // the stored response lives in this same database for a day, like the record it describes; it is never served to anyone but the claiming credential
  await repo.completeIdempotencyKey(input, claimId, { status, body, contentType: c.res.headers.get("content-type") }).catch((e) => log.error("could not store idempotency response", { err: e }));
});
