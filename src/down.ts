import { randomUUID } from 'node:crypto';
import type { Db, Queryable } from './db.js';
import { LOCK_KEY, OWN_SCHEMA, appliedMigrations } from './history.js';
import { UsageError, checksum, type Migration } from './migrations.js';
import { withSpan } from './obs/tracing.js';
import { normalize, splitStatements, stripComments } from './sql.js';

export class RefusedError extends Error {
  constructor(readonly code: string, message: string, readonly details: unknown = {}) { super(message); this.name = 'RefusedError'; }
}

export interface DownOptions { last?: number; to?: string; dryRun: boolean; acceptDataLoss: boolean; backup: boolean; actor: string }
export interface Step { version: string; name: string; down: string; drift: boolean }
export interface Risk { version: string; object: string; kind: 'table' | 'column' | 'rows'; rows: number; table: string }

const ID = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QID = String.raw`${ID}(?:\s*\.\s*${ID})?`;

/** Which applied migrations a rollback covers, newest first, and whether each has a down script. */
export async function plan(db: Queryable, migrations: Migration[], o: Pick<DownOptions, 'last' | 'to'>): Promise<{ steps: Step[]; missing: string[]; unknown: string[] }> {
  const applied = await appliedMigrations(db);
  if (!applied.length) throw new UsageError('no migrations are applied');
  let target: typeof applied;
  if (o.to !== undefined) {
    if (!applied.some((a) => a.version === o.to)) throw new UsageError(`--to ${o.to} is not an applied migration`);
    target = applied.filter((a) => a.version > o.to!);
  } else {
    const n = o.last ?? 1;
    if (n > applied.length) throw new UsageError(`--last ${n}, but only ${applied.length} migrations are applied`);
    target = applied.slice(-n);
  }
  const steps: Step[] = [];
  const missing: string[] = [];
  const unknown: string[] = [];
  for (const a of [...target].reverse()) {
    const m = migrations.find((x) => x.version === a.version);
    if (!m) { unknown.push(a.version); continue; }
    if (!m.down) { missing.push(`${m.version}_${m.name}`); continue; }
    const drift = !!a.statements && a.statements.map(normalize).join(';') !== splitStatements(m.up).map(normalize).join(';');
    steps.push({ version: m.version, name: m.name, down: m.down, drift });
  }
  return { steps, missing, unknown };
}

const unquote = (q: string) => q.split('.').map((p) => p.trim()).map((p) => (p.startsWith('"') ? p : p.toLowerCase())).join('.');

/** Rows that the down scripts would destroy, counted now. */
export async function assessDataLoss(db: Queryable, steps: Step[]): Promise<Risk[]> {
  const risks: Risk[] = [];
  const exists = async (t: string) => (await db.query<{ r: string | null }>('SELECT to_regclass($1)::text AS r', [t])).rows[0]?.r != null;
  const count = async (sql: string) => Number((await db.query<{ n: string }>(sql)).rows[0]!.n);
  for (const s of steps) {
    for (const raw of splitStatements(s.down)) {
      const st = stripComments(raw).trim().replace(/\s+/g, ' ');
      let m: RegExpExecArray | null;
      if ((m = new RegExp(`^DROP TABLE (?:IF EXISTS )?(${QID}(?:\\s*,\\s*${QID})*)`, 'i').exec(st))) {
        for (const t of m[1]!.split(',').map((x) => unquote(x.trim()))) if (await exists(t)) { const n = await count(`SELECT count(*) AS n FROM ${t}`); if (n) risks.push({ version: s.version, object: t, kind: 'table', rows: n, table: t }); }
      } else if ((m = new RegExp(`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${QID}) (.+)$`, 'i').exec(st))) {
        const t = unquote(m[1]!);
        for (const c of [...m[2]!.matchAll(new RegExp(`DROP (?:COLUMN )?(?:IF EXISTS )?(${ID})`, 'gi'))].map((x) => x[1]!)) {
          if (/^(CONSTRAINT|DEFAULT|NOT)$/i.test(c) || !(await exists(t))) continue;
          // Identifiers come from the project's own rollback files; a column that no longer exists counts as nothing to lose.
          const n = await count(`SELECT count(*) AS n FROM ${t} WHERE ${c} IS NOT NULL`).catch(() => 0);
          if (n) risks.push({ version: s.version, object: `${t}.${c}`, kind: 'column', rows: n, table: t });
        }
      } else if ((m = new RegExp(`^(?:TRUNCATE (?:TABLE )?|DELETE FROM )(${QID})`, 'i').exec(st))) {
        const t = unquote(m[1]!);
        if (await exists(t)) { const n = await count(`SELECT count(*) AS n FROM ${t}`); if (n) risks.push({ version: s.version, object: t, kind: 'rows', rows: n, table: t }); }
      }
    }
  }
  return risks;
}

/** Statements Postgres refuses inside a transaction block; a rollback here must be all-or-nothing. */
const NON_TRANSACTIONAL = /\b(CREATE|DROP|REINDEX) INDEX CONCURRENTLY\b|\bVACUUM\b|\bALTER SYSTEM\b|\bCREATE DATABASE\b/i;

/**
 * Rolls back in ONE transaction: everything or nothing. Under a transaction-scoped advisory lock;
 * refuses if any covered migration lacks a down script, if a down script would destroy data (unless
 * accepted), or if it contains statements that cannot run in a transaction. Destroyed data is copied
 * to _rollback_backup first (default). Each rolled-back version is removed from Supabase's history so
 * `supabase db push` / `migration up` treats it as pending again.
 */
export async function runDown(db: Db, migrations: Migration[], o: DownOptions) {
  return withSpan('down', { dry_run: o.dryRun }, async () => {
    const p = await plan(db, migrations, o);
    if (p.unknown.length) throw new RefusedError('unknown_applied', 'applied migrations have no file in this project; pull them first', { versions: p.unknown });
    if (p.missing.length) throw new RefusedError('missing_down', 'some migrations in range have no rollback file', { missing: p.missing });
    const bad = p.steps.filter((s) => NON_TRANSACTIONAL.test(stripComments(s.down)));
    if (bad.length) throw new RefusedError('non_transactional', 'down scripts contain statements that cannot run in a transaction', { versions: bad.map((s) => s.version) });
    const risks = await assessDataLoss(db, p.steps);
    const runId = randomUUID();
    const result = { runId, steps: p.steps.map((s) => ({ version: s.version, name: s.name, drift: s.drift })), risks, backups: [] as string[], applied: false };
    if (risks.length && !o.acceptDataLoss) throw new RefusedError('data_loss', 'this rollback would delete data; re-run with --accept-data-loss (data is backed up unless --no-backup)', { risks });
    if (o.dryRun) return result;
    await db.tx(async (q) => {
      const locked = (await q.query<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS ok', [LOCK_KEY])).rows[0]!.ok;
      if (!locked) throw new RefusedError('locked', 'another rollback holds the lock');
      await q.exec(OWN_SCHEMA);
      // Re-read inside the lock: someone may have rolled back or migrated since the plan.
      const now = new Set((await appliedMigrations(q)).map((a) => a.version));
      const gone = p.steps.filter((s) => !now.has(s.version));
      if (gone.length) throw new RefusedError('stale_plan', 'the migration history changed while planning; run again', { versions: gone.map((s) => s.version) });
      if (o.backup && risks.length) {
        await q.exec('CREATE SCHEMA IF NOT EXISTS _rollback_backup');
        for (const t of [...new Set(risks.map((r) => r.table))]) {
          const name = `${runId.slice(0, 8)}_${t.replace(/[^A-Za-z0-9_]/g, '_')}`.slice(0, 63);
          await q.exec(`CREATE TABLE _rollback_backup."${name}" AS TABLE ${t}`);
          result.backups.push(`_rollback_backup.${name}`);
        }
      }
      for (const s of p.steps) {
        await withSpan('down.step', { version: s.version }, async () => {
          await q.exec(s.down);
          await q.query('DELETE FROM supabase_migrations.schema_migrations WHERE version=$1', [s.version]);
          const m = migrations.find((x) => x.version === s.version)!;
          await q.query('INSERT INTO _rollback.history (run_id, version, name, down_checksum, up_checksum, backup_tables, executed_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
            [runId, s.version, s.name, checksum(s.down), checksum(m.up), result.backups, o.actor]);
        });
      }
    });
    result.applied = true;
    return result;
  });
}

/** One row per migration: applied in the database, rollback file present, and drift between file and history. */
export async function status(db: Queryable, migrations: Migration[]) {
  const applied = new Map((await appliedMigrations(db)).map((a) => [a.version, a]));
  const rows = migrations.map((m) => {
    const a = applied.get(m.version);
    return { version: m.version, name: m.name, applied: !!a, hasDown: !!m.down,
      drift: !!a?.statements && a.statements.map(normalize).join(';') !== splitStatements(m.up).map(normalize).join(';') };
  });
  const unknown = [...applied.keys()].filter((v) => !migrations.some((m) => m.version === v));
  return { rows, unknownApplied: unknown };
}
