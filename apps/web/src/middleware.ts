import { defineMiddleware } from "astro:middleware";
import { pickLocale } from "./lib/i18n";
import { CSP_REPORT_ONLY } from "./lib/csp";

// Only the public status pages are rendered per request; everything else is static HTML that localises itself in the browser.
// /zh-Hans/status/x is Chinese: the prefix route rewrites to /status/x and forwards the language in `x-ou-lang`.
export const onRequest = defineMiddleware(async (ctx, next) => {
  if (!ctx.isPrerendered) {
    // set by the /[locale]/ route when it rewrites /zh-Hans/... to an unprefixed page
    const forced = ctx.request.headers.get("x-ou-lang") === "zh-CN";
    ctx.locals.lang = forced
      ? "zh-CN"
      : pickLocale(ctx.request.headers.get("cookie"), new URL(ctx.request.url).pathname);
  }
  const res = await next();
  // report-only everywhere for now: violations are posted to /api/csp-report, nothing is blocked. Static assets get
  // the same header from public/_headers (Cloudflare) or the Docker server; keep all three copies identical.
  if ((res.headers.get("content-type") ?? "").includes("text/html")) res.headers.set("content-security-policy-report-only", CSP_REPORT_ONLY);
  return res;
});
