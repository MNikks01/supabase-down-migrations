# 01. Product Opportunity Brief: real down migrations for Supabase

**Target:** the Supabase CLI and migrations workflow. **Team fit: no exact match.** Supabase's open role in my research is SE – AI Tooling, and this is CLI and database tooling. Use it as evidence of Postgres depth and safe tooling, not as a pitch to a specific team.
**Status of the feature (checked 2026-11-29):** requested. Supabase ships `supabase migration down`, but that resets and replays. It is not a reversible migration.

## The problem

A migration goes out and breaks something: a bad index, a wrong policy, or a column the app didn't expect. Today the ways back are:
- **`supabase migration down --last n`:** the docs say it *"Resets applied migrations up to the last n versions"*. That's a reset and replay, built for local development. As I understand it, running it against a database with real data means rebuilding the schema rather than reversing one change. (That is my reading of the command, not something I've tested on a hosted project.)
- **Hand-written SQL in the dashboard, under pressure:** nothing checks it. It doesn't update Supabase's migration history, and the next `db push` disagrees with reality.

Other frameworks (Rails, Django, Prisma's community tools, Flyway's undo) have shown that teams want versioned, reviewable, tested down steps.

## Evidence

| Signal | Source |
|---|---|
| A request for down / rollback migrations in the CLI: **171 votes**, no answer from the team at the time of my research | [github.com/orgs/supabase/discussions/11263](https://github.com/orgs/supabase/discussions/11263) |
| `supabase migration down` exists and is described as resetting applied migrations | [Supabase CLI reference](https://supabase.com/docs/reference/cli/supabase-migration-down) |

What is *not* evidence: I don't know how often teams need to roll back production, or how they do it today. The impact below is reasoned, not measured.

## Proposed feature

```
write up migration ─► generate a down draft ─► review ─► verify on a scratch database (in CI)
                                                                    │
                                              incident ─► down --dry-run ─► down (one transaction, backed up)
```

1. **Down files next to ups:** `supabase/rollbacks/<version>_<name>.sql`. They're kept outside `migrations/`, so the Supabase CLI never applies them as ups.
2. **`generate`:** drafts the inverse of common statements in reverse order. Anything irreversible (drops, type changes, data changes, replaced functions) is listed, and the file is **guarded so it cannot run** until a person resolves it.
3. **`verify`:** proves every down on an empty scratch database. Up, down, up again, comparing a full schema snapshot at each step. It runs in CI with no Docker, using embedded Postgres.
4. **`down`:**
   - Rolls back the last *n* migrations, or back to a version, in **one transaction**, under a lock.
   - Refuses if any down is missing, or if it would delete rows, unless you accept that. Affected tables are backed up first.
   - Updates Supabase's migration history, so the CLI agrees afterwards.
   - Requires naming the host for non-local databases.
5. **`status`:** shows what's applied, which migrations lack a down, and drift (an up file edited after it was applied).

## Why Supabase should care

- **It removes the scariest gap in "migrations as code":** a tested way back.
- **It fits the existing CLI layout and history table** without changing how ups work.
- **The safety design is the point:** default refusal on data loss, all-or-nothing execution, and proof before an incident rather than during one.

## Limits

- **Not every migration can be reversed.** Dropped data can't be recreated. The tool says so and refuses rather than guessing.
- **It's a standalone CLI.** A native version would live in `supabase migration down` itself.
