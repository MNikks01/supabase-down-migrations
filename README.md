# 03. Implementation & Demo Guide: supabase-rollback

Reversible migrations for Supabase projects:
- draft down scripts from your up migrations;
- prove them in CI on a scratch database;
- roll back safely: one transaction, a lock, refusal on data loss, backups, and Supabase's migration history kept in sync.

**Docs:** [01 Product Opportunity Brief](docs/01-product-opportunity-brief.md) · [02 Technical Design](docs/02-technical-design.md) · this page.

**Team fit: none exact.** This is CLI and database tooling, and Supabase's open role in my research is AI Tooling.

## What is implemented

| Command | Does |
|---|---|
| `generate <version> [--write]` | Drafts `supabase/rollbacks/<version>_<name>.sql`. Irreversible steps are listed, and a guard blocks the file until it's reviewed |
| `verify` | Up, down, up again on an empty scratch database (embedded Postgres by default), with exact schema comparison at every step |
| `down --last n \| --to v` | All-or-nothing rollback with `--dry-run`, a data-loss refusal, `--accept-data-loss` with automatic backup, `--confirm <host>` for hosted databases, and history sync |
| `status` | Applied or pending, has a down, drift |

There's also JSON output, exit codes, logs on stderr, OpenTelemetry traces, a Prometheus metrics file, a Docker image, and CI covering embedded Postgres, real Postgres 16, Docker plus Trivy, and CodeQL.

## Run it

```bash
npm ci
npx tsx src/cli.ts verify --dir examples/todo/supabase
npx tsx src/cli.ts generate 20260101000004 --dir examples/todo/supabase      # print a draft
SUPABASE_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
  npx tsx src/cli.ts down --last 1 --dry-run --dir path/to/your/supabase      # local Supabase stack
```

With Docker:

```bash
docker build -t supabase-rollback . && docker run --rm -v "$PWD/examples/todo:/work" supabase-rollback verify
```

In your own CI, run `supabase-rollback verify` on every pull request that touches `supabase/`.

## Test results (2026-11-29, local machine)

| Check | Result |
|---|---|
| Unit and integration tests (Vitest, embedded Postgres) | **19 passed**, plus 1 that needs real Postgres. They cover:<br>• statement splitting (strings, `E''`, quoted identifiers, nested comments, dollar quotes)<br>• every `generate` rule, including multi-action `ALTER TABLE`, function argument defaults, and manual steps with the guard placed first<br>• `verify` passing the example, catching a down that leaves a function behind (exact diff), catching missing or failing downs, a leftover type, and refusing a non-empty scratch database<br>• `down --last 2` restoring the exact schema and history, refusing data loss with row counts, accepting with backups of the data, all-or-nothing when the second down fails, refusing a missing down, an unknown applied version or a non-transactional statement, dry run, and drift<br>• the CLI: exit codes, the hosted-host confirmation (checked before connecting, password not echoed), metrics file, and a generated guard failing `verify` |
| Real Postgres 16 (Docker) | The lock test passed: a concurrent rollback was refused with `locked`. `status` and `down` against the example: refused with row counts (`public.projects`, 1 row), then rolled back 2 migrations in one transaction with a backup table, and `status` showed them pending |
| Dogfooding | All 4 example rollbacks were drafted by `generate` and passed `verify` unedited |
| Docker image | Verified the mounted example project, 4 of 4 |

## Known limitations and next steps

1. **Not yet run against a hosted Supabase project.** Next: a free project, plus `--confirm`, to confirm the history table's columns.
2. **The shim covers auth and roles only.** Use `--scratch-url` with a local Supabase stack for storage or realtime migrations.
3. **Backups aren't restored automatically,** and `generate` is pattern-based (that's why `verify` exists).
4. **No coordination lock with the Supabase CLI** (doc 02).
5. **Not pushed or published anywhere.**
