import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Drives the production bundle in the outbound-only deployment mode: no PROBE_SECRET, no inbound scheduler request,
// only the poll/claim/result flow the Docker image uses.
const token = "oup_" + "c".repeat(64);
const jobId = "11111111-1111-1111-1111-111111111111";
const leaseToken = "22222222-2222-2222-2222-222222222222";
let dir = "";
let child: ChildProcess;
let api: ReturnType<typeof createServer>;
let tcp: ReturnType<typeof createTcpServer>;
let tcpHits = 0;
let result: Record<string, unknown> | null = null;
let resolveResult: ((v: Record<string, unknown>) => void) | null = null;
const logs: string[] = [];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ou-probe-outbound-"));
  const outfile = join(dir, "server.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./server.ts", import.meta.url))],
    outfile, bundle: true, platform: "node", target: "node22", format: "esm", logLevel: "silent",
    banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" },
  });
  tcp = createTcpServer((socket) => { tcpHits++; socket.end(); });
  await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
  const tcpPort = (tcp.address() as AddressInfo).port;
  let handedOut = false;
  const received = new Promise<Record<string, unknown>>((resolve) => { resolveResult = resolve; });
  api = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString();
    if (req.headers.authorization !== `Bearer ${token}`) { res.statusCode = 401; res.end('{"error":"bad token"}'); return; }
    if (req.method === "POST" && req.url === "/api/probe/claim") {
      res.setHeader("content-type", "application/json");
      if (handedOut) { res.end('{"jobs":[]}'); return; }
      handedOut = true;
      res.end(JSON.stringify({ jobs: [{
        id: jobId, region: "office", leaseToken,
        payload: { type: "tcp", target: `127.0.0.1:${tcpPort}`, method: "GET", expectedStatus: 200, timeoutMs: 3000, keyword: null, keywordMode: "contains", expectedLocation: null, headers: {}, wsMessage: null, requestBody: null },
      }] }));
      return;
    }
    if (req.method === "POST" && req.url === `/api/probe/jobs/${jobId}/result`) {
      result = JSON.parse(raw) as Record<string, unknown>;
      res.setHeader("content-type", "application/json");
      res.end('{"accepted":true}');
      resolveResult?.(result);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const apiOrigin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  child = spawn(process.execPath, [outfile], {
    env: {
      ...process.env, PORT: "0", HOST: "127.0.0.1", PROBE_SECRET: "",
      OPENUPTIME_URL: apiOrigin, PROBE_TOKEN: token, ALLOW_PRIVATE_TARGETS: "true",
      PROBE_ALLOWED_TARGETS: "127.0.0.1", PROBE_CONCURRENCY: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (d: Buffer) => logs.push(String(d)));
  child.stderr!.on("data", (d: Buffer) => logs.push(String(d)));
  const timer = setTimeout(() => resolveResult?.({}), 8000);
  timer.unref();
  await received;
  clearTimeout(timer);
});

afterAll(async () => {
  child?.removeAllListeners("exit");
  child?.kill();
  api?.close();
  tcp?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("the bundled probe in outbound mode", () => {
  it("claims a job over an outbound connection, runs it and submits the result without a probe token leak", () => {
    expect(result).toMatchObject({ leaseToken, result: { ok: true } });
    expect(tcpHits).toBeGreaterThan(0);
    expect(logs.join("")).not.toContain(token);
  });
});
