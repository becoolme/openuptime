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

For PostgreSQL development, you need Node 22+, pnpm and a Postgres database. D1 development uses `pnpm --filter @openuptime/api dev:d1`; see [the D1 guide](https://openuptime.app/docs/d1). See the README for the full picture.

## Before you open a pull request

```bash
pnpm typecheck
pnpm --filter @openuptime/db-d1 test                              # local D1, no credentials needed
pnpm --filter @openuptime/web test
DATABASE_URL=postgres://… pnpm --filter @openuptime/db-pg test            # a migrated, disposable database
TEST_DATABASE_URL=postgres://… pnpm --filter @openuptime/api test         # an empty database (see docs/reference.md)
```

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
