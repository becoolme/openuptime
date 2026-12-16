# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# OpenUptime probe: runs one check on request, from wherever this container runs. Build from the repository root:
#   docker build -f apps/probe/Dockerfile -t openuptime-probe .
#   docker run -d -p 8787:8787 -e PROBE_SECRET=… openuptime-probe

FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS build
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter @openuptime/probe...
RUN pnpm --filter @openuptime/probe build:node

FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb
ENV NODE_ENV=production PORT=8787
WORKDIR /app
COPY --from=build /src/apps/probe/dist/server.mjs ./server.mjs
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- "http://127.0.0.1:${PORT}/ready" >/dev/null || exit 1
CMD ["node", "server.mjs"]
