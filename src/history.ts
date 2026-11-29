import type { Queryable } from './db.js';
import { UsageError } from './migrations.js';

/** Held for the whole rollback transaction; a second rollback fails fast instead of interleaving. */
export const LOCK_KEY = 727_279_001;

export interface Applied { version: string; statements: string[] | null }

/**
 * The Supabase CLI records applied migrations in supabase_migrations.schema_migrations. This tool
 * relies only on its `version` column (and reads `statements` when present, for drift checks).
 */
export async function appliedMigrations(q: Queryable): Promise<Applied[]> {
  const cols = (await q.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='supabase_migrations' AND table_name='schema_migrations'")).rows.map((r) => r.column_name);
  if (!cols.includes('version')) throw new UsageError('no Supabase migration history (supabase_migrations.schema_migrations) in this database');
  const withStatements = cols.includes('statements');
  const { rows } = await q.query<{ version: string; statements: string[] | null }>(
    `SELECT version, ${withStatements ? 'statements' : 'NULL::text[] AS statements'} FROM supabase_migrations.schema_migrations ORDER BY version`);
  return rows;
}

export const OWN_SCHEMA = `
CREATE SCHEMA IF NOT EXISTS _rollback;
CREATE TABLE IF NOT EXISTS _rollback.history (
  id bigserial PRIMARY KEY,
  run_id uuid NOT NULL,
  version text NOT NULL,
  name text NOT NULL,
  down_checksum text NOT NULL,
  up_checksum text NOT NULL,
  backup_tables text[] NOT NULL DEFAULT '{}',
  executed_by text NOT NULL,
  executed_at timestamptz NOT NULL DEFAULT now()
);`;
