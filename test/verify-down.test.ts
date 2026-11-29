import { describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db.js';
import { assessDataLoss, plan, runDown, status } from '../src/down.js';
import { loadMigrations, type Migration } from '../src/migrations.js';
import { SUPABASE_SHIM, diffSnapshots, snapshot } from '../src/snapshot.js';
import { splitStatements } from '../src/sql.js';
import { verify } from '../src/verify.js';

const DIR = 'examples/todo/supabase';
const opts = { dryRun: false, acceptDataLoss: false, backup: true, actor: 'test' };

/** What `supabase db push` does, for the test: run the file, record the version and its statements. */
async function pushed(ms: Migration[], upto = ms.length) {
  const db = createDb('memory://');
  await db.exec(SUPABASE_SHIM);
  const snaps: string[][] = [await snapshot(db)];
  for (const m of ms.slice(0, upto)) {
    await db.tx(async (q) => {
      await q.exec(m.up);
      await q.query('INSERT INTO supabase_migrations.schema_migrations (version, statements, name) VALUES ($1,$2,$3)', [m.version, splitStatements(m.up), m.name]);
    });
    snaps.push(await snapshot(db));
  }
  return { db, snaps };
}
const versions = async (db: Db) => (await db.query<{ version: string }>('SELECT version FROM supabase_migrations.schema_migrations ORDER BY version')).rows.map((r) => r.version);
const user = '00000000-0000-4000-8000-000000000001';

describe('verify', () => {
  it('passes the example project: every down restores the exact schema, every up re-applies', async () => {
    const ms = await loadMigrations(DIR);
    const r = await verify(createDb('memory://'), ms);
    expect(r.items.map((x) => x.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(r.ok).toBe(true);
  });

  it('catches a down that leaves an object behind, with the exact difference', async () => {
    const ms = await loadMigrations(DIR);
    ms[2] = { ...ms[2]!, down: ms[2]!.down!.replace(/DROP FUNCTION[^;]*;/, '') };
    const r = await verify(createDb('memory://'), ms);
    expect(r.items.map((x) => x.status)).toEqual(['not_checked', 'not_checked', 'mismatch', 'ok']);
    expect(r.items[2]!.detail.some((d) => d.startsWith('+ function public.touch_updated_at()'))).toBe(true);
    expect(r.ok).toBe(false);
  });

  it('refuses a scratch database that is not empty', async () => {
    const db = createDb('memory://');
    await db.exec('create table public.important (id int)');
    await expect(verify(db, await loadMigrations(DIR))).rejects.toThrow(/scratch database is not empty/);
  });

  it('reports missing and failing downs', async () => {
    const ms = await loadMigrations(DIR);
    const noDown = ms.map((m, i) => (i === 3 ? { ...m, down: undefined } : m));
    expect((await verify(createDb('memory://'), noDown)).items[3]!.status).toBe('no_down');
    const broken = ms.map((m, i) => (i === 3 ? { ...m, down: 'DROP TABLE nope_not_here;' } : m));
    const r = await verify(createDb('memory://'), broken);
    expect(r.items[3]).toMatchObject({ status: 'down_failed' });
    expect(r.items[3]!.detail[0]).toMatch(/nope_not_here/);
  });

  it('catches a down that breaks re-applying the up', async () => {
    const ms = await loadMigrations(DIR);
    // Drops the policy but "forgets" nothing visible to the snapshot... then re-up fails because the type was left behind.
    const leftType = ms.map((m, i) => (i === 1 ? { ...m, down: m.down!.replace(/DROP TYPE[^;]*;/, '') } : m));
    const r = await verify(createDb('memory://'), leftType);
    expect(r.items[1]!.status).toBe('mismatch');
  });
});

describe('down', () => {
  it('rolls back the last migrations in one transaction and keeps Supabase history in sync', async () => {
    const ms = await loadMigrations(DIR);
    const { db, snaps } = await pushed(ms);
    const r = await runDown(db, ms, { ...opts, last: 2 });
    expect(r.applied).toBe(true);
    expect(r.steps.map((s) => s.version)).toEqual(['20260101000004', '20260101000003']);
    expect(await versions(db)).toEqual(['20260101000001', '20260101000002']);
    expect(diffSnapshots(snaps[2]!, await snapshot(db))).toEqual([]);
    const h = (await db.query<{ version: string; executed_by: string }>('SELECT version, executed_by FROM _rollback.history ORDER BY id')).rows;
    expect(h).toEqual([{ version: '20260101000004', executed_by: 'test' }, { version: '20260101000003', executed_by: 'test' }]);
  });

  it('refuses to destroy data unless accepted, then backs it up first', async () => {
    const ms = await loadMigrations(DIR);
    const { db } = await pushed(ms);
    await db.exec(`insert into auth.users (id) values ('${user}');
      insert into public.projects (owner, name) values ('${user}', 'Home'), ('${user}', 'Work');
      insert into public.todos (user_id, title, project_id) values ('${user}', 'a', 1), ('${user}', 'b', null)`);
    await expect(runDown(db, ms, { ...opts, last: 1 })).rejects.toMatchObject({ code: 'data_loss', details: { risks: [
      { object: 'public.todos.project_id', rows: 1, kind: 'column' }, { object: 'public.projects', rows: 2, kind: 'table' }] } });
    expect(await versions(db)).toHaveLength(4);
    const r = await runDown(db, ms, { ...opts, last: 1, acceptDataLoss: true });
    expect(r.backups).toHaveLength(2);
    const backup = r.backups.find((b) => b.includes('public_projects'))!;
    expect(Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${backup.replace('.', '."')}"`)).rows[0]!.n)).toBe(2);
    expect((await db.query("SELECT to_regclass('public.projects') AS r")).rows[0]!.r).toBeNull();
  });

  it('is all-or-nothing: a failing down leaves every migration applied', async () => {
    const ms = await loadMigrations(DIR);
    const broken = ms.map((m, i) => (i === 2 ? { ...m, down: 'ALTER TABLE public.todos DROP COLUMN no_such_column;' } : m));
    const { db, snaps } = await pushed(broken);
    await expect(runDown(db, broken, { ...opts, last: 2 })).rejects.toThrow(/no_such_column/);
    expect(await versions(db)).toHaveLength(4);
    expect(diffSnapshots(snaps[4]!, await snapshot(db))).toEqual([]);
  });

  it('refuses missing downs, unknown applied versions, and non-transactional statements; dry run changes nothing', async () => {
    const ms = await loadMigrations(DIR);
    const { db } = await pushed(ms);
    await expect(runDown(db, ms.map((m, i) => (i === 3 ? { ...m, down: undefined } : m)), { ...opts, last: 1 })).rejects.toMatchObject({ code: 'missing_down' });
    await expect(runDown(db, ms.slice(0, 3), { ...opts, last: 1 })).rejects.toMatchObject({ code: 'unknown_applied' });
    await expect(runDown(db, ms.map((m, i) => (i === 3 ? { ...m, down: 'DROP INDEX CONCURRENTLY x;' } : m)), { ...opts, last: 1 })).rejects.toMatchObject({ code: 'non_transactional' });
    const dry = await runDown(db, ms, { ...opts, to: '20260101000001', dryRun: true });
    expect(dry.steps).toHaveLength(3);
    expect(dry.applied).toBe(false);
    expect(await versions(db)).toHaveLength(4);
    await expect(plan(db, ms, { to: '20990101000000' })).rejects.toThrow(/not an applied migration/);
    await expect(plan(db, ms, { last: 9 })).rejects.toThrow(/only 4/);
  });

  it('flags drift when an applied migration file was edited afterwards', async () => {
    const ms = await loadMigrations(DIR);
    const { db } = await pushed(ms);
    const edited = ms.map((m, i) => (i === 3 ? { ...m, up: `${m.up}\ncreate index extra on public.projects (name);` } : m));
    const s = await status(db, edited);
    expect(s.rows.map((r) => r.drift)).toEqual([false, false, false, true]);
    expect((await plan(db, edited, { last: 1 })).steps[0]!.drift).toBe(true);
  });

  it('counts only rows that would actually be lost', async () => {
    const ms = await loadMigrations(DIR);
    const { db } = await pushed(ms);
    expect(await assessDataLoss(db, (await plan(db, ms, { last: 4 })).steps)).toEqual([]);
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)('holds a lock: a concurrent rollback on real Postgres is refused', async () => {
    const ms = await loadMigrations(DIR);
    const url = process.env.TEST_DATABASE_URL!;
    const a = createDb(url);
    const b = createDb(url);
    await a.exec('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS supabase_migrations CASCADE; DROP SCHEMA IF EXISTS _rollback CASCADE; DROP SCHEMA IF EXISTS auth CASCADE;');
    await a.exec(SUPABASE_SHIM);
    for (const m of ms) await a.tx(async (q) => { await q.exec(m.up); await q.query('INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ($1,$2)', [m.version, m.name]); });
    let release!: () => void;
    const held = a.tx(async (q) => { await q.query('SELECT pg_advisory_xact_lock(727279001)'); await new Promise<void>((r) => { release = r; }); });
    await new Promise((r) => setTimeout(r, 200));
    await expect(runDown(b, ms, { ...opts, last: 1 })).rejects.toMatchObject({ code: 'locked' });
    release();
    await held;
    expect((await runDown(b, ms, { ...opts, last: 1 })).applied).toBe(true);
    await a.close();
    await b.close();
  });
});
