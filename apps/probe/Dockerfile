# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# OpenUptime probe: runs one check on request, from wherever this container runs. Build from the repository root:
#   docker build -f apps/probe/Dockerfile -t openuptime-probe .
#   docker run -d -p 8787:8787 -e PROBE_SECRET=… openuptime-probe

FROM node:22.23.4-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202 AS build
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter @openuptime/probe...
RUN pnpm --filter @openuptime/probe build:node

FROM node:22.23.4-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202
ENV NODE_ENV=production PORT=8787
WORKDIR /app
COPY --from=build /src/apps/probe/dist/server.mjs ./server.mjs
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- "http://127.0.0.1:${PORT}/ready" >/dev/null || exit 1
CMD ["node", "server.mjs"]
