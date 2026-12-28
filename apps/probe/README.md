# OpenUptime probe

A probe runs one check on request, from wherever it is deployed. Deploy it in several places and OpenUptime can check a
monitor from all of them, so an outage that only some of the world sees is told apart from a real one.

Probes run **http**, **tcp** and **websocket** checks only. Database checks carry credentials and stay on the scheduler;
heartbeats are not checks of ours at all.

## How it fits together

```
scheduler ──signed POST──▶ https://probe.example.app/api/probe/eu-central ──▶ target
                                         │
              {ok, statusCode, latencyMs, error} ◀──┘
```

Every request carries `x-ou-timestamp` and `x-ou-signature` (HMAC-SHA256 of `<timestamp>.<body>` under `PROBE_SECRET`).
A probe refuses anything unsigned or older than 60 seconds, and refuses private and internal targets whatever the
signature says (unless its own operator sets `ALLOW_PRIVATE_TARGETS`), so it is not an open proxy.
The timestamp, the signature's format and the declared length are checked before any of the body is read. A body over
64 KiB is read only when `x-ou-envelope` (HMAC-SHA256 of `envelope.<timestamp>.<byte length>`) vouches for that exact
length, only up to 5 MiB, and only for an MCP check, whose schema baseline can be large.

## Outbound-only mode (private networks)

When the network you want to monitor has no route from OpenUptime, run the probe in **outbound mode**. It opens no
inbound port: it polls the API over HTTPS, claims time-limited jobs for its project, runs them inside the private
network and submits each result against its lease.

```
probe (inside private network) ──outbound HTTPS──▶ OpenUptime API
         │                                              │
         └─────────────▶ internal HTTP GET / TCP target ◀┘
```

The current scope is HTTP GET and TCP checks. Jobs and credentials stay inside the probe's approved project, and the
scheduler never falls back to the coordinator or a public region for a private probe target.

### Enroll and run

1. In the dashboard open **Probes** (or `POST /api/probes` with `{ "name": "Office network", "region": "office-lan" }`
   as an owner/admin). The response includes the probe token `oup_…` **once**; the region id becomes a private region
   available to monitors in that project.
2. Start the probe with its token and the API origin. `PROBE_SECRET` is not needed for outbound mode, and no port has
   to be reachable from the API:

```bash
docker run -d --restart unless-stopped \
  -e OPENUPTIME_URL=https://status.example.com \
  -e PROBE_TOKEN=oup_… \
  -e ALLOW_PRIVATE_TARGETS=true \
  -e PROBE_ALLOWED_TARGETS=internal.example.com,10.0.0.0/8 \
  openuptime-probe
```

Or without Docker:

```bash
pnpm --filter @openuptime/probe build:node
OPENUPTIME_URL=https://status.example.com PROBE_TOKEN=oup_… ALLOW_PRIVATE_TARGETS=true \
  PROBE_ALLOWED_TARGETS=internal.example.com,10.0.0.0/8 node apps/probe/dist/server.mjs
```

3. Create an HTTP GET or TCP monitor, select the probe's private region under **Check from**, and run a check. The
   **Probes** view shows whether the probe is connected, its version and capabilities, and its last activity.

`ALLOW_PRIVATE_TARGETS=true` lets this probe reach the network it runs in (off by default). Keep it on only for probes
inside that network. `PROBE_ALLOWED_TARGETS` is an additional local restriction enforced by the probe before any
connection: comma-separated hostnames, exact IPs, IPv4 CIDRs and optional `:port` (or `*.example.com` for subdomains).
Invalid entries are logged and ignored; if the list has no valid entries, every job is refused. Jobs outside the
allowlist are answered as inconclusive and the target is never contacted. `PROBE_CONCURRENCY` (default and maximum 16)
bounds how many claimed checks run at once; a check waits up to 35 seconds for a free slot, and its own timeout starts
when the probe claims it.

### Credential rotation, upgrade and removal

- **Rotation:** use **Rotate token** in **Probes** (or `POST /api/probes/:id/rotate`). The old token stops working
  immediately; update `PROBE_TOKEN` on the probe and restart it. The new token is shown once.
- **Upgrade:** rebuild or pull the image as usual, keeping the existing `OPENUPTIME_URL`, `PROBE_TOKEN` and target
  settings. Existing inbound probes and report-only server agents need no configuration change and keep working.
- **Removal:** revoke the probe in **Probes** (or `DELETE /api/probes/:id`), then stop its container. A revoked probe
  receives no more jobs and cannot have results accepted; monitors that still select its region report inconclusive
  checks until you move them to another region. Revoked probes keep their connection history in the list.
- **Health:** in outbound mode `GET /ready` answers 200 while the probe's token is accepted, and 503 while the API rejects it.
  The probe keeps running and tries again about once a minute, so a short-lived refusal clears by itself.

Outbound mode requires the Node/Docker probe; the Vercel functions remain inbound probes.

## Run it as a container or on any Node host

The probe is a plain Node server, so it can run on any VPS or machine in any country, with or without Docker. Build the
image from the repository root:

```bash
docker build -f apps/probe/Dockerfile -t openuptime-probe .
docker run -d --restart unless-stopped -p 8787:8787 \
  -e PROBE_SECRET=$(openssl rand -hex 32) -e PROBE_REGION=sao-paulo \
  openuptime-probe
curl http://localhost:8787/          # {"ok":true,"region":"sao-paulo"}
```

Tagged releases are meant to publish `ghcr.io/becoolme/openuptime-probe` (linux/amd64 and arm64) through `.github/workflows/docker.yml`; until a release made after the probe was added exists, build the image as above.

`docker-compose.yml` in this folder does the same with sensible defaults (loopback-only port, read-only filesystem, no
capabilities) and can terminate HTTPS itself with Caddy:

```bash
cd apps/probe
cp .env.example .env                      # set PROBE_SECRET
PROBE_DOMAIN=probe-sao.example.com docker compose --profile tls up -d   # DNS name must point at this host
```

Without the `tls` profile it listens on `127.0.0.1:8787` for your own reverse proxy. OpenUptime needs an `https` URL
(plain `http` is accepted for `localhost` only).

Without Docker (supported Node version):

```bash
pnpm install
pnpm --filter @openuptime/probe build:node
PROBE_SECRET=… PROBE_REGION=sao-paulo node apps/probe/dist/server.mjs
```

| Variable | Meaning |
|---|---|
| `PROBE_SECRET` | Required for inbound mode. Shared with the API; requests without a valid signature are refused. |
| `OPENUPTIME_URL` | Outbound mode: API origin (`https://…`, or `http://localhost` for testing). Set with `PROBE_TOKEN`. |
| `PROBE_TOKEN` | Outbound mode: the `oup_…` token shown once when the probe was enrolled or rotated. |
| `PROBE_ALLOWED_TARGETS` | Outbound mode (optional): local allowlist of comma-separated hosts, IPs, IPv4 CIDRs, optional `:port`; jobs outside it are refused without connecting. Private targets still require `ALLOW_PRIVATE_TARGETS=true`. |
| `PROBE_CONCURRENCY` | Outbound mode: jobs run at once (default and maximum 16). |
| `PROBE_REGION` | Label returned by the health check. The name users see comes from the API's `PROBE_REGIONS`. |
| `PORT`, `HOST` | Where to listen. Default `8787` on `0.0.0.0`. |
| `CHECK_USER_AGENT` | User-Agent of HTTP checks. Set it to the same value as on the API so every region looks alike. |
| `CHECK_SIGNING_KEY`, `CHECK_SIGNATURE_AGENT` | Optional. Web Bot Auth: the same two values as on the API, so HTTP checks from this probe carry the same signature. |
| `ALLOW_PRIVATE_TARGETS` | `true` lets this probe check private and internal addresses of the network it runs in. Off by default. Use it for a probe that lives inside the network you want to watch (an office, a home lab), and only there. |
| `OUTBOUND_PROXY` | `http://[user:pass@]host:port` (or `https://`) of a proxy that HTTP checks go through. It is used as a CONNECT tunnel to the address the probe already validated, also for plain-http targets, so it must allow CONNECT to the ports monitors use. HTTP-based checks (HTTP, MCP, blockchain) use it; TCP, DNS, database and WebSocket checks still connect directly. |

The server answers `SIGTERM` by finishing checks in flight, so `docker stop` is clean.

Health and metrics: `GET /live` answers whenever the process is up; `GET /ready` answers when a
`PROBE_SECRET` or outbound mode (`PROBE_TOKEN` with `OPENUPTIME_URL`) is configured, so a probe that would refuse every
check does not report healthy (the Docker image's `HEALTHCHECK` uses `/ready`). An outbound-only probe whose token is
rejected is not ready until a claim succeeds again. `GET /ready` and the plain `GET /` capability answer also include
the probe `version`, which the dashboard's Probes page shows when known. `GET /metrics`, with
`Authorization: Bearer <PROBE_SECRET>`, returns Prometheus text with the checks this probe ran by type and outcome
(`openuptime_probe_checks_total`) and the requests it refused (`openuptime_probe_refused_total`,
by reason), reset on restart. Logs are one JSON object per line. The plain `GET /` capability answer the
scheduler discovers probes with includes `ready` (whether a `PROBE_SECRET` is configured).

## Deploy to Vercel (several regions)

One project, one function per region, each pinned to a single Vercel region.

```bash
cd apps/probe
pnpm install
pnpm build:vercel                   # all of regions.json; or PROBE_BUILD_REGIONS=us-east,eu-central pnpm build:vercel

npx vercel link                     # once, creates a project for apps/probe
npx vercel env add PROBE_SECRET production   # a long random string; the same value goes to the API
npx vercel deploy --prebuilt --prod
```

`regions.json` maps the id OpenUptime uses (`eu-central`) to a Vercel region code (`fra1`). The ids are yours: they are
what monitors store, so renaming one later means re-saving the monitors that use it.

Running a function in more than one region needs a paid Vercel plan, and each plan has its own cap on how many regions
a project may use. Check Vercel's current limits before choosing how many to build. Private targets are always refused
on Vercel.

## Tell OpenUptime about them

On the API (Worker secrets, or `.env` for self-hosting):

```bash
PROBE_SECRET=<the same secret>
PROBE_REGIONS='{"us-east":"https://probe.example.app/api/probe/us-east","eu-central":"https://probe.example.app/api/probe/eu-central","ap-southeast":{"url":"https://probe.example.app/api/probe/ap-southeast","name":"Singapore"},"sao-paulo":{"url":"https://probe-sao.example.com/","name":"São Paulo"}}'
```

A value is a URL, `{ "url": …, "name": … }` to label it yourself, a list of URLs, or
`{ "name": …, "private": true, "instances": [ … ] }` for several probe instances in one region. Nothing configured means every monitor runs from
`auto`, the scheduler's own location, exactly as before. Regions show up in the dashboard and in `GET /api/regions`.

## Develop

```bash
pnpm test        # handler and server: signatures, validation, private-target refusal, real http/tcp/websocket checks,
                 # and the production bundle driven over HTTP under plain Node
pnpm typecheck
```

### HTTP request bodies

Upgrade probes before enabling HTTP bodies or PUT/PATCH/DELETE/OPTIONS checks. The health GET advertises `http-request-body-v1`; the scheduler verifies this before sending new request semantics. Old probes are unavailable for these checks rather than silently dropping a body. If every selected probe is unavailable, existing local fallback applies. Bodies support up to 16 KiB UTF-8, and a probe refuses a request larger than 64 KiB before reading it unless the scheduler signed its length for an MCP check. On a redirect to another origin the custom headers are dropped, and a 307 or 308 that would resend the body there is refused; a 301, 302 or 303 turns the request into a GET without the body, and a same-host http to https upgrade keeps it.
