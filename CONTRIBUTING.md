# Contributing

Thanks for helping. Bug reports, fixes, docs and translations are all welcome.

## Setup

```bash
pnpm install
cp .env.example apps/api/.dev.vars   # edit DATABASE_URL and secrets
DATABASE_URL=postgres://user:pass@localhost:5432/openuptime_dev pnpm db:migrate   # same URL as in .dev.vars
pnpm dev:api    # http://localhost:8787
pnpm dev:web    # http://localhost:4321
```

You need Node `^22.23.4 || ^24.22.1 || >=26.12.1` (the `engines` range in `package.json`; CI pins 22.23.4), pnpm
(`corepack enable` provides the pinned version) and a Postgres database. See the README for the full picture.
For local D1 development run `pnpm --filter @openuptime/api dev:d1` as described in [the D1 guide](https://openuptime.app/docs/d1).

## Before you open a pull request

CI (`.github/workflows/ci.yml`) is the authority. Run the same steps, in the same order, before opening a pull
request; a green run of only some of them is not enough, because CI runs all of them:

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm -r typecheck
pnpm --filter @openuptime/web exec astro build
pnpm --filter @openuptime/web test
pnpm --filter @openuptime/mcp-rest test
pnpm --filter @openuptime/kit test
pnpm --filter @openuptime/ui test
pnpm --filter @openuptime/probe test
DATABASE_URL=postgres://… pnpm db:migrate            # the migrations must apply to an empty database
pnpm db:generate                                     # schema drift: this must not produce a new migration;
                                                     # afterwards `git status --porcelain packages/db-pg/drizzle` must be empty
node scripts/gen-migrations.mjs --check              # the embedded migrations must match the generated SQL
pnpm db:d1:generate                                  # check D1 schema and embedded migrations for drift
pnpm --filter @openuptime/db-d1 test                 # local D1, no credentials needed
DATABASE_URL=postgres://… pnpm --filter @openuptime/db-pg test
TEST_DATABASE_URL=postgres://… pnpm --filter @openuptime/api test   # an empty database of its own (see docs/reference.md);
                                                     # CI creates a separate database for this suite
docker build -t openuptime:ci .
docker build -f apps/probe/Dockerfile -t openuptime-probe:ci .
```

The Docker builds are part of CI, and the main image build fails when the embedded migrations are stale: run
`node scripts/gen-migrations.mjs` and commit the result, then build again.

The Go agent has its own CI job; run it when you touch `apps/agent` (from that directory):

```bash
test -z "$(gofmt -l .)"
go vet ./...
go test ./...
GOARCH=arm64 CGO_ENABLED=0 go build -o /dev/null .
```

Without `DATABASE_URL` the db-pg database suites skip, and without `TEST_DATABASE_URL` most of the api
end-to-end suites skip: both then report success having tested little, so a local run without them proves
little. CI sets both (and `OPENUPTIME_REQUIRE_TEST_DB=1`, which makes a missing database URL fail the run
instead of skipping), so always run the two database suites with their variables set as above.

- Keep changes focused; one concern per pull request.
- Add or update tests next to the code you change.
- Add a changelog entry for any change a user can notice: a fix or a feature. The format and where it goes are in
  [AGENTS.md](AGENTS.md).
- Match the surrounding style. New UI strings go through `t()` with a translation in `apps/web/src/lib/zh.ts`.
- Schema changes need a migration: edit the schema in `packages/db-pg/src/`, run `pnpm db:generate`, then
  `node scripts/gen-migrations.mjs` so the embedded migrations stay in sync.
- Open an issue first for anything large, so we can agree on the approach.

## Security

Do not file vulnerabilities as public issues; see [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contribution is released under the [MIT license](LICENSE).

For D1 schema changes, edit `packages/db-d1/src/`, run `pnpm --filter @openuptime/db-d1 generate`, then `node scripts/gen-d1-migrations.mjs`. Keep the provider schemas in sync; the schema parity test checks application and auth columns. D1 migrations are applied with Wrangler before deployment.
