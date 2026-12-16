# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Self-hosted OpenUptime: one Node process serving the API, the web app and the check scheduler.

FROM node:22.23.4-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202 AS build
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile
# web: Node flavour of the Astro build (no Cloudflare bindings)
RUN DEPLOY_TARGET=node pnpm --filter @openuptime/web build
# api: the embedded SQL migrations must be the committed ones (fail the build if they are stale,
# instead of regenerating a different copy inside the image), then bundle everything into one file
RUN node scripts/gen-migrations.mjs --check && pnpm --filter @openuptime/api build:node

FROM node:22.23.4-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202
ENV NODE_ENV=production PORT=8080 WEB_DIST=/app/web
WORKDIR /app
COPY --from=build /src/apps/api/dist/server.mjs ./server.mjs
COPY --from=build /src/apps/web/dist ./web
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/health || exit 1
CMD ["node", "server.mjs"]
