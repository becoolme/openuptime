/**
 * The site's Content-Security-Policy, report-only for now. Three places serve it and they must stay identical:
 *   - src/middleware.ts        (server-rendered pages)
 *   - public/_headers          (static assets on Cloudflare)
 *   - apps/api/src/server.ts   (the Docker server)
 * The guard test in apps/api/src/guards/csp-policy.test.ts compares the copies.
 *
 * Why report-only: inline scripts (theme boot, island hydration, landing page) and configurable third parties
 * (Plausible, Turnstile) make an enforcing policy break pages today. Reports go to /api/csp-report; once they
 * show the real-world shape of violations, inline code can be hashed or moved out and the policy enforced.
 * frame-ancestors is deliberately absent: customer sites embed status pages in iframes.
 */
export const CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://plausible.io",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: https:",
  "connect-src 'self' https://challenges.cloudflare.com https://plausible.io",
  "frame-src 'self' https://challenges.cloudflare.com",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "report-uri /api/csp-report",
].join("; ");
