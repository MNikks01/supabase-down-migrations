import type { Queryable } from './db.js';

/** Schemas that are not part of the project's own schema (Postgres, Supabase platform, this tool). */
export const IGNORED_SCHEMAS = ['pg_catalog', 'information_schema', 'pg_toast', 'auth', 'storage', 'extensions', 'graphql', 'graphql_public', 'realtime',
  'supabase_functions', 'supabase_migrations', 'vault', 'pgsodium', 'pgsodium_masks', 'net', 'cron', '_rollback', '_rollback_backup'];

const ns = (col: string) => `${col} NOT IN (SELECT unnest($1::text[])) AND ${col} NOT LIKE 'pg_temp%' AND ${col} NOT LIKE 'pg_toast%'`;

/**
 * A comparable description of the schema: one sorted line per object, covering schemas, tables and
 * their kind and RLS flag, columns (type, nullability, default), constraints, indexes, views,
 * functions (full definition), triggers, policies, enums, sequences and extensions.
 */
export async function snapshot(q: Queryable, ignored = IGNORED_SCHEMAS): Promise<string[]> {
  const lines: string[] = [];
  const add = async (sql: string, fmt: (r: Record<string, unknown>) => string) => { for (const r of (await q.query(sql, [ignored])).rows) lines.push(fmt(r)); };
  await add(`SELECT nspname FROM pg_namespace WHERE ${ns('nspname')} AND nspname <> 'public'`, (r) => `schema ${r.nspname}`);
  await add(`SELECT n.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE ${ns('n.nspname')} AND c.relkind IN ('r','p','v','m','S','f')`,
    (r) => `relation ${r.nspname}.${r.relname} kind=${r.relkind} rls=${r.relrowsecurity}/${r.relforcerowsecurity}`);
  await add(`SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS def
             FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
             WHERE ${ns('n.nspname')} AND c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped`,
    (r) => `column ${r.nspname}.${r.relname}.${r.attname} ${r.type}${r.attnotnull ? ' not null' : ''}${r.def ? ` default ${r.def}` : ''}`);
  await add(`SELECT n.nspname, c.relname, co.conname, pg_get_constraintdef(co.oid) AS def FROM pg_constraint co JOIN pg_class c ON c.oid=co.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE ${ns('n.nspname')}`,
    (r) => `constraint ${r.nspname}.${r.relname}.${r.conname} ${r.def}`);
  await add(`SELECT schemaname, indexname, indexdef FROM pg_indexes WHERE ${ns('schemaname')}`, (r) => `index ${r.schemaname}.${r.indexname} ${r.indexdef}`);
  await add(`SELECT schemaname, viewname, definition FROM pg_views WHERE ${ns('schemaname')}`, (r) => `view ${r.schemaname}.${r.viewname} ${String(r.definition).replace(/\s+/g, ' ')}`);
  await add(`SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, md5(pg_get_functiondef(p.oid)) AS h FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE ${ns('n.nspname')} AND p.prokind IN ('f','p')`, (r) => `function ${r.nspname}.${r.proname}(${r.args}) ${r.h}`);
  await add(`SELECT n.nspname, c.relname, t.tgname, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE ${ns('n.nspname')} AND NOT t.tgisinternal`, (r) => `trigger ${r.nspname}.${r.relname}.${r.tgname} ${r.def}`);
  await add(`SELECT schemaname, tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies WHERE ${ns('schemaname')}`,
    (r) => `policy ${r.schemaname}.${r.tablename}.${r.policyname} ${r.permissive} ${r.cmd} roles=${r.roles} using=${r.qual ?? ''} check=${r.with_check ?? ''}`);
  await add(`SELECT n.nspname, t.typname, string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS labels FROM pg_type t JOIN pg_enum e ON e.enumtypid=t.oid JOIN pg_namespace n ON n.oid=t.typnamespace
             WHERE ${ns('n.nspname')} GROUP BY n.nspname, t.typname`, (r) => `enum ${r.nspname}.${r.typname} ${r.labels}`);
  await add("SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' AND $1::text[] IS NOT NULL", (r) => `extension ${r.extname}`);
  return lines.sort();
}

/** Lines only in `want` are missing now (-); lines only in `got` are extra (+). */
export function diffSnapshots(want: string[], got: string[]): string[] {
  const w = new Set(want);
  const g = new Set(got);
  return [...want.filter((x) => !g.has(x)).map((x) => `- ${x}`), ...got.filter((x) => !w.has(x)).map((x) => `+ ${x}`)];
}

/**
 * The minimum of Supabase a scratch database needs so typical migrations run: the API roles,
 * auth.users and auth.uid()/auth.role(), the extensions schema and the migration history table.
 */
export const SUPABASE_SHIM = `
DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.role', true), '') $$;
CREATE SCHEMA IF NOT EXISTS supabase_migrations;
CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);
`;
