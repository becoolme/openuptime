#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";

// Compose picks the host ports so a runner (or a developer machine) that already uses a fixed port cannot make this
// check hit the wrong service.
const composeUrl = (service, port) => {
  const address = execFileSync("docker", ["compose", "-f", "docker-compose.smoke.yml", "port", service, String(port)], { encoding: "utf8" }).trim();
  if (!address) throw new Error(`docker compose did not report a host port for ${service}`);
  return `http://${address}`;
};
const api = process.env.SMOKE_API_URL ?? composeUrl("openuptime", 8080);
const probe = process.env.SMOKE_PROBE_URL ?? composeUrl("probe", 8787);
const secret = process.env.PROBE_SECRET;
if (!secret) throw new Error("PROBE_SECRET is required for the compose smoke check");

const wait = async (url, label) => {
  let last = "not reached";
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return res;
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = e.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${label} did not become ready: ${last}`);
};

const hmac = (value) => createHmac("sha256", secret).update(value).digest("hex");

const apiHealth = await (await wait(`${api}/health`, "API health")).json();
if (apiHealth.ok !== true) throw new Error(`API health did not report ok: ${JSON.stringify(apiHealth)}`);
const probeHealth = await (await wait(`${probe}/`, "probe health")).json();
if (probeHealth.ok !== true) throw new Error(`probe health did not report ok: ${JSON.stringify(probeHealth)}`);

const body = JSON.stringify({
  type: "http",
  target: "http://openuptime:8080/health",
  method: "GET",
  expectedStatus: 200,
  timeoutMs: 5000,
});

// A probe is never an open proxy: the same check without a signature must be refused before the signed one proves the path.
const unsigned = await fetch(`${probe}/`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body,
  signal: AbortSignal.timeout(5000),
});
await unsigned.body?.cancel().catch(() => {});
if (unsigned.status !== 401) throw new Error(`unsigned probe check was not refused (HTTP ${unsigned.status})`);

const timestamp = Math.floor(Date.now() / 1000);
const byteLength = new TextEncoder().encode(body).byteLength;
const signed = await fetch(`${probe}/`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-ou-timestamp": String(timestamp),
    "x-ou-signature": hmac(`${timestamp}.${body}`),
    "x-ou-envelope": hmac(`envelope.${timestamp}.${byteLength}`),
  },
  body,
  signal: AbortSignal.timeout(8000),
});
if (signed.status !== 200) throw new Error(`signed probe check returned HTTP ${signed.status}: ${await signed.text()}`);
const result = await signed.json();
if (result.ok !== true || result.statusCode !== 200) {
  throw new Error(`signed probe check failed: ${JSON.stringify(result)}`);
}
console.log(`compose smoke passed: API answered through the signed probe in ${result.latencyMs ?? "?"} ms`);
