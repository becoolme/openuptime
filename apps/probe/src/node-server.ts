import { log } from "@openuptime/kit/logger";
import { createServer, type Server } from "node:http";
import { handleProbe, type OutboundState } from "./handler";
import { send, toRequest } from "./node-adapter";

export const PROBE_REQUEST_TIMEOUT_MS = 40_000;

/** The probe as a plain Node HTTP server: what runs in the Docker image and on any host with Node. */
export function createProbeServer(o: { secret: string | undefined; region?: string; outbound?: () => OutboundState | undefined }): Server {
  const server = createServer(async (req, res) => {
    try {
      await send(res, await handleProbe(toRequest(req), o));
    } catch (e) {
      log.error("probe request failed", { err: e, method: req.method, url: req.url });
      if (!res.headersSent) res.statusCode = 500;
      res.end('{"error":"Probe failed"}');
    }
  });
  // signed MCP requests may be several megabytes; keep the upload bounded without cutting off a slow scheduler
  server.headersTimeout = 10_000;
  server.requestTimeout = PROBE_REQUEST_TIMEOUT_MS;
  return server;
}
