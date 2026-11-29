# 02. Technical Design: supabase-rollback

## Scope

A TypeScript CLI (Node 22+) for any Supabase project that uses the standard `supabase/migrations/<14-digit version>_<name>.sql` layout. It adds down scripts, proves them, and runs them safely. It talks to Postgres directly (`pg`), or to embedded Postgres (PGlite) for `verify`.

## Layout and history

- **Up files:** `supabase/migrations/20260101000004_projects.sql` (unchanged; the Supabase CLI applies them).
- **Down files:** `supabase/rollbacks/20260101000004_projects.sql`. They're kept outside `migrations/` because the Supabase CLI applies every `.sql` file there. Orphan or duplicate rollback files are rejected.
- **Supabase's history:** `supabase_migrations.schema_migrations`. The tool relies only on its `version` column, and reads `statements` when present to detect drift. That's an assumption from how the CLI records migrations, not from a published schema.
- **The tool's own state:**
  - `_rollback.history`: run id, version, checksums of the up and down, backup tables, who and when.
  - `_rollback_backup.*`: copies of tables whose data a rollback deleted.

## Commands

| Command | What it does |
|---|---|
| `status` | Per migration: applied or pending, has a down, drift (the history's statements differ from the file). Also lists versions applied in the database but missing locally |
| `generate <v> [--write]` | Drafts the down from the up: inverses in reverse order. Unresolved manual steps add a `RAISE EXCEPTION` guard at the top, so the file can't run until reviewed. Never overwrites |
| `verify [--scratch-url]` | Round-trip proof on an **empty** scratch database (refuses one that isn't) |
| `down --last n \| --to v` | The rollback, with `--dry-run`, `--accept-data-loss`, `--no-backup` and `--confirm <host>` |

## `generate`

- **Statement splitting** understands strings (including `''` and `E'\\'`), quoted identifiers, nested comments and dollar-quoted bodies. A `;` inside a function body never splits it.
- **Reversible statements:**
  - `CREATE TABLE / VIEW / MATERIALIZED VIEW / INDEX / FUNCTION / PROCEDURE / TRIGGER / POLICY / TYPE / SCHEMA / EXTENSION / SEQUENCE`
  - `GRANT`, which becomes `REVOKE`
  - `ALTER TABLE … ADD COLUMN / ADD CONSTRAINT / ENABLE|FORCE RLS / RENAME [COLUMN]`, including multi-action `ALTER TABLE`, reversed per action
- **Function drops** use the argument list with defaults stripped.
- **Manual (never guessed):** `DROP …`, `ALTER COLUMN TYPE / SET DEFAULT / SET NOT NULL`, `ALTER TYPE … ADD VALUE` (Postgres can't remove enum values), data statements, `COMMENT`, and `CREATE OR REPLACE` (an older definition may have existed).

## `verify`

1. Refuse if the scratch database already holds project objects. Then install a minimal Supabase shim: the `anon`, `authenticated` and `service_role` roles, `auth.users`, `auth.uid()`, `auth.role()`, the `extensions` schema and the history table.
2. Apply every up in its own transaction, taking a schema snapshot before and after each.
3. **Down walk** from the newest: each down must restore *exactly* its "before" snapshot. It stops at the first missing down, failed down or mismatch, with a diff (`- missing`, `+ extra`).
4. **Up walk** back over the verified range: each up must reproduce its "after" snapshot. This catches downs that leave debris which breaks re-applying. It's skipped after a mismatch, because the state is then unknown.

The snapshot is one sorted line per object, from `pg_catalog`:
- schemas, and relations with their kind and RLS flags
- columns (type, nullability, default) and constraint definitions
- index and view definitions
- function definitions (hashed) and trigger definitions
- policies (roles, command, `USING`, `WITH CHECK`), enum labels in order, and extensions

Platform schemas are ignored (`auth`, `storage`, `extensions`, `supabase_migrations`, …).

## `down`: the safety model

1. **Plan:** the last *n* applied versions, or those after `--to`, newest first. Refuse if any is applied but has no local file, if any lacks a down, or if a down contains statements that can't run in a transaction (`… INDEX CONCURRENTLY`, `VACUUM`, …).
2. **Data-loss check** (outside the transaction, read-only): for `DROP TABLE`, `DROP COLUMN`, `TRUNCATE` and `DELETE`, count the rows that would go. Any rows means **refuse** unless `--accept-data-loss`.
3. **One transaction for everything:**
   1. `pg_try_advisory_xact_lock`: a second rollback fails fast with `locked`.
   2. Re-read the history: if it changed since planning, refuse (`stale_plan`).
   3. Back up affected tables to `_rollback_backup` (default on).
   4. For each version: run the down, delete its history row, write `_rollback.history`.

   Any error rolls *everything* back, because Postgres DDL is transactional.
4. **Hosted databases:** a non-local host needs `--confirm <host>`, checked before connecting.
5. **Output:** human text, or `--json`. Exit codes are 0 ok, 1 refused or failed, 2 usage error. Credentials never appear in output.

After a rollback the versions are pending again, so `supabase db push` would re-apply them. That's exactly the state you want if you fix the migration and push again.

## Observability

- **Logs:** JSON on stderr (stdout stays clean for `--json`).
- **Traces:** OpenTelemetry spans per command and per rollback step, when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- **Metrics:** `--metrics-file` writes Prometheus text format (runs by command and result, migrations, duration) for CI and cron.

## Distribution and CI

- **Docker image:** `docker run -v "$PWD:/work" supabase-rollback verify`.
- **CI jobs:**
  - lint, typecheck and tests on Node 22 and 24
  - `verify` on the example project with embedded Postgres
  - a real Postgres 16 job (lock test, plus `verify` on a fresh database)
  - a Docker build, a run against the example and a Trivy scan
  - CodeQL and `npm audit`

## Security

- **No server and no network listener:** it's a CLI, so there's no API surface to rate-limit or authenticate. The database credentials are the access control.
- **Credentials:** only from `--db-url` or `SUPABASE_DB_URL`. They're never printed (a test checks that the password isn't echoed) and are redacted in logs.
- **Hosted databases:** need `--confirm <host>`, checked before any connection is made.
- **Destructive paths are guarded:**
  - `verify` refuses any scratch database that isn't empty.
  - `down` refuses data loss unless accepted, and backs up affected tables first.
  - `down` is all-or-nothing, under a lock.
  - Generated drafts with manual steps can't run until a person edits them.
- **SQL comes only from the project's own migration and rollback files** (trusted, code-reviewed input). Version arguments must name an existing or applied migration, and file names must match `<14 digits>_<name>.sql`.
- **Least privilege:** `status` and `down --dry-run` need only read access to `supabase_migrations` and the affected tables. `down` needs the owner of the objects it changes. Use a dedicated migration role, not a personal login.
- **Container and CI:** a non-root Docker image, plus `npm audit`, CodeQL, a Trivy image scan and Dependabot (npm, actions, docker).

## Honest limits

1. **Reversal is schema-level.** Data that a down deletes is backed up, not merged back automatically.
2. **The Supabase shim is minimal.** Migrations relying on other platform objects (storage buckets, realtime publications, `pg_net`) need `--scratch-url` pointing at a local Supabase stack.
3. **Coordination with the Supabase CLI is by history rows only.** It doesn't take this tool's lock, so don't run `db push` during a rollback.
4. **`generate` is pattern-based, not a full SQL parser.** That's why `verify` exists, and why unknown statements become manual steps.
5. **Not yet run against a hosted Supabase project.** It has run against Postgres 16 and embedded Postgres.
