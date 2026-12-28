# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Self-hosted OpenUptime: one Node process serving the API, the web app and the check scheduler.

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /src
# Node 26 does not bundle Corepack. Install the workspace's pinned pnpm in the build stage.
COPY package.json ./
RUN npm install --global --ignore-scripts --no-audit --no-fund "$(node -p 'require("./package.json").packageManager')"
COPY . .
RUN pnpm install --frozen-lockfile
# web: Node flavour of the Astro build (no Cloudflare bindings)
RUN DEPLOY_TARGET=node pnpm --filter @openuptime/web build
# api: the embedded SQL migrations must be the committed ones (fail the build if they are stale,
# instead of regenerating a different copy inside the image), then bundle everything into one file
RUN node scripts/gen-migrations.mjs --check && pnpm --filter @openuptime/api build:node

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ENV NODE_ENV=production PORT=8080 WEB_DIST=/app/web
WORKDIR /app
COPY --from=build /src/apps/api/dist/server.mjs ./server.mjs
COPY --from=build /src/apps/web/dist ./web
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/ready || exit 1
CMD ["node", "server.mjs"]
