import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The report-only CSP is served from three places: the web middleware (SSR pages), public/_headers (static assets
// on Cloudflare) and the Docker server. They must never drift apart.
const root = new URL("../../../../", import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, root), "utf8");

const policy = read("apps/web/src/lib/csp.ts").match(/export const CSP_REPORT_ONLY = \[([\s\S]*?)\]\.join/)?.[1]
  .match(/"([^"]+)"/g)
  ?.map((s) => s.slice(1, -1))
  .join("; ");

describe("content security policy copies", () => {
  it("the canonical policy parses", () => {
    expect(policy).toBeTruthy();
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("report-uri /api/csp-report");
    // customer sites embed status pages in iframes: framing must stay allowed
    expect(policy).not.toContain("frame-ancestors");
  });
  it("public/_headers matches the canonical policy", () => {
    const headers = read("apps/web/public/_headers");
    expect(headers).toContain(`Content-Security-Policy-Report-Only: ${policy}`);
  });
  it("the Docker server matches the canonical policy", () => {
    const server = read("apps/api/src/server.ts");
    expect(server).toContain(`CSP_REPORT_ONLY = "${policy}"`);
  });
  it("the middleware applies the canonical policy", () => {
    const mw = read("apps/web/src/middleware.ts");
    expect(mw).toContain('from "./lib/csp"');
    expect(mw).toContain("content-security-policy-report-only");
  });
});
