import { splitStatements, stripComments } from './sql.js';

const ID = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QID = String.raw`${ID}(?:\s*\.\s*${ID})?`;
const re = (s: string) => new RegExp(s, 'is');

/** Splits on commas that are not inside parentheses or quotes (for multi-action ALTER TABLE). */
function topLevelCommas(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (const ch of s) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const schemaOf = (q: string) => (q.includes('.') ? `${q.split('.')[0]!.trim()}.` : '');

/** Function arguments for DROP FUNCTION: modes, names and types are allowed; defaults are not. */
function dropArgs(args: string): string {
  return topLevelCommas(args).map((a) => a.replace(/\s+(DEFAULT\s+[\s\S]*|=\s*[\s\S]*)$/i, '').trim()).filter(Boolean).join(', ');
}

type Inverse = { sql: string } | { manual: string };

/** The inverse of one statement, or why it needs a human. */
export function invert(stmt: string): Inverse[] {
  const s = stripComments(stmt).trim().replace(/\s+/g, ' ');
  let m: RegExpExecArray | null;
  if ((m = re(`^CREATE (?:UNLOGGED |TEMP |TEMPORARY )?TABLE (?:IF NOT EXISTS )?(${QID})`).exec(s))) return [{ sql: `DROP TABLE IF EXISTS ${m[1]}` }];
  if ((m = re(`^CREATE (?:OR REPLACE )?(?:MATERIALIZED )?VIEW (?:IF NOT EXISTS )?(${QID})`).exec(s))) {
    const kind = /MATERIALIZED/i.test(s.slice(0, 40)) ? 'MATERIALIZED VIEW' : 'VIEW';
    const r: Inverse[] = [{ sql: `DROP ${kind} IF EXISTS ${m[1]}` }];
    if (/OR REPLACE/i.test(s.slice(0, 20))) r.push({ manual: `${m[1]} used CREATE OR REPLACE: if it replaced an existing view, restore the previous definition instead of dropping it` });
    return r;
  }
  if ((m = re(`^CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?(${ID}) ON (?:ONLY )?(${QID})`).exec(s))) return [{ sql: `DROP INDEX IF EXISTS ${schemaOf(m[2]!)}${m[1]}` }];
  if ((m = re(`^CREATE (?:OR REPLACE )?(FUNCTION|PROCEDURE) (${QID})\\s*\\(`).exec(s))) {
    const open = s.indexOf('(', m.index + m[0].length - 1);
    let depth = 0;
    let close = open;
    for (let i = open; i < s.length; i++) { if (s[i] === '(') depth++; if (s[i] === ')') { depth--; if (depth === 0) { close = i; break; } } }
    const r: Inverse[] = [{ sql: `DROP ${m[1]!.toUpperCase()} IF EXISTS ${m[2]}(${dropArgs(s.slice(open + 1, close))})` }];
    if (/OR REPLACE/i.test(s.slice(0, 20))) r.push({ manual: `${m[2]} used CREATE OR REPLACE: if it replaced an existing function, restore the previous body instead of dropping it` });
    return r;
  }
  if ((m = re(`^CREATE (?:OR REPLACE )?(?:CONSTRAINT )?TRIGGER (${ID}) .*? ON (${QID})`).exec(s))) return [{ sql: `DROP TRIGGER IF EXISTS ${m[1]} ON ${m[2]}` }];
  if ((m = re(`^CREATE POLICY (${ID}) ON (${QID})`).exec(s))) return [{ sql: `DROP POLICY IF EXISTS ${m[1]} ON ${m[2]}` }];
  if ((m = re(`^CREATE TYPE (${QID})`).exec(s))) return [{ sql: `DROP TYPE IF EXISTS ${m[1]}` }];
  if ((m = re(`^CREATE SCHEMA (?:IF NOT EXISTS )?(${ID})`).exec(s))) return [{ sql: `DROP SCHEMA IF EXISTS ${m[1]}` }];
  if ((m = re(`^CREATE EXTENSION (?:IF NOT EXISTS )?(${ID})`).exec(s))) return [{ sql: `DROP EXTENSION IF EXISTS ${m[1]}` }];
  if ((m = re(`^CREATE SEQUENCE (?:IF NOT EXISTS )?(${QID})`).exec(s))) return [{ sql: `DROP SEQUENCE IF EXISTS ${m[1]}` }];
  if ((m = re(`^GRANT (.+?) ON (.+?) TO (.+)$`).exec(s)) && !/WITH GRANT OPTION/i.test(s)) return [{ sql: `REVOKE ${m[1]} ON ${m[2]} FROM ${m[3]}` }];
  if ((m = re(`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${QID}) (.+)$`).exec(s))) {
    const table = m[1]!;
    const rest = m[2]!;
    let r: RegExpExecArray | null;
    if ((r = re(`^RENAME TO (${ID})$`).exec(rest))) return [{ sql: `ALTER TABLE ${schemaOf(table)}${r[1]} RENAME TO ${table.includes('.') ? table.split('.')[1]!.trim() : table}` }];
    if ((r = re(`^RENAME (?:COLUMN )?(${ID}) TO (${ID})$`).exec(rest))) return [{ sql: `ALTER TABLE ${table} RENAME COLUMN ${r[2]} TO ${r[1]}` }];
    // One inverse per action, in reverse order.
    return topLevelCommas(rest).reverse().map((action): Inverse => {
      let a: RegExpExecArray | null;
      if ((a = re(`^ADD (?:COLUMN )?(?:IF NOT EXISTS )?(${ID})`).exec(action)) && !/^ADD (CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)/i.test(action)) return { sql: `ALTER TABLE ${table} DROP COLUMN IF EXISTS ${a[1]}` };
      if ((a = re(`^ADD CONSTRAINT (${ID})`).exec(action))) return { sql: `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${a[1]}` };
      if (/^ENABLE ROW LEVEL SECURITY$/i.test(action)) return { sql: `ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY` };
      if (/^FORCE ROW LEVEL SECURITY$/i.test(action)) return { sql: `ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY` };
      return { manual: `ALTER TABLE ${table} ${action}: the previous state is not in the migration (old type, default, nullability or dropped object); restore it by hand` };
    });
  }
  if (/^ALTER TYPE .* ADD VALUE/i.test(s)) return [{ manual: `${s.slice(0, 80)}: Postgres cannot remove an enum value; recreate the type or leave the value` }];
  if (/^DROP /i.test(s)) return [{ manual: `${s.slice(0, 80)}: dropped objects (and their data) cannot be recreated from the migration; restore from a backup or rewrite by hand` }];
  if (/^(INSERT|UPDATE|DELETE|TRUNCATE|COPY|MERGE) /i.test(s)) return [{ manual: `${s.slice(0, 80)}: data change; write the inverse by hand if one exists` }];
  if (/^COMMENT ON /i.test(s)) return [{ manual: `${s.slice(0, 80)}: restore or remove the comment by hand` }];
  if (/^(SET|RESET|SELECT) /i.test(s)) return [];
  return [{ manual: `${s.slice(0, 80)}: no automatic inverse` }];
}

/**
 * Drafts a down migration: inverses in reverse order. If anything needs a human, the file starts with
 * a guard that raises an error, so it cannot be applied until someone has reviewed and removed it.
 */
export function generateDown(upSql: string, label: string): { sql: string; manual: string[]; statements: number } {
  const inverses = splitStatements(upSql).reverse().flatMap(invert);
  const manual = inverses.filter((x): x is { manual: string } => 'manual' in x).map((x) => x.manual);
  const statements = inverses.filter((x): x is { sql: string } => 'sql' in x).map((x) => `${x.sql};`);
  const head = [
    `-- Down migration for ${label}, drafted by supabase-rollback generate.`,
    '-- Review it, then prove it with `supabase-rollback verify`. Statements run in reverse order of the up migration.',
  ];
  if (manual.length) {
    head.push('--', '-- MANUAL STEPS. The guard below stops this file from running until you resolve them and delete it:');
    for (const x of manual) head.push(`--   * ${x}`);
    head.push("DO $$ BEGIN RAISE EXCEPTION 'supabase-rollback: unresolved manual steps in this down migration'; END $$;");
  }
  return { sql: `${[...head, '', ...statements].join('\n')}\n`, manual, statements: statements.length };
}
