# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# OpenUptime probe: runs one check on request, from wherever this container runs. Build from the repository root:
#   docker build -f apps/probe/Dockerfile -t openuptime-probe .
#   docker run -d -p 8787:8787 -e PROBE_SECRET=… openuptime-probe

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /src
# Node 26 does not bundle Corepack. Install the workspace's pinned pnpm in the build stage.
COPY package.json ./
RUN npm install --global --ignore-scripts --no-audit --no-fund "$(node -p 'require("./package.json").packageManager')"
COPY . .
RUN pnpm install --frozen-lockfile --filter @openuptime/probe...
RUN pnpm --filter @openuptime/probe build:node

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ENV NODE_ENV=production PORT=8787
WORKDIR /app
COPY --from=build /src/apps/probe/dist/server.mjs ./server.mjs
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- "http://127.0.0.1:${PORT}/ready" >/dev/null || exit 1
CMD ["node", "server.mjs"]
