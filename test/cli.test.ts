import { mkdtemp, readFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const run = async (args: string[]) => {
  const out: string[] = [];
  const code = await main(args, (s) => out.push(s));
  return { code, out: out.join('\n') };
};

describe('cli', () => {
  it('prints help and rejects bad usage with exit code 2', async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(['--help'])).out).toContain('Exit codes');
    expect((await run(['frobnicate', '--dir', 'examples/todo/supabase'])).code).toBe(2);
    expect((await run(['down', '--dir', 'examples/todo/supabase'])).out).toMatch(/give --db-url or set SUPABASE_DB_URL/);
    expect((await run(['down', '--last', '0', '--db-url', 'postgres://x@localhost/db', '--dir', 'examples/todo/supabase'])).code).toBe(2);
    expect((await run(['status', '--bogus'])).code).toBe(2);
  });

  it('refuses to roll back a hosted database unless its host is confirmed (before connecting)', async () => {
    const r = await run(['down', '--db-url', 'postgres://u:p@db.abcdefgh.supabase.co:5432/postgres', '--dir', 'examples/todo/supabase']);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/add --confirm db\.abcdefgh\.supabase\.co/);
    expect(r.out).not.toContain(':p@');
  });

  it('verifies the example and writes metrics', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rb-'));
    const metrics = path.join(dir, 'm.prom');
    const r = await run(['verify', '--dir', 'examples/todo/supabase', '--json', '--metrics-file', metrics]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).ok).toBe(true);
    expect(await readFile(metrics, 'utf8')).toContain('supabase_rollback_runs_total{command="verify",result="ok"} 1');
  });

  it('generates a draft, refuses to overwrite, and the guard makes verify fail until it is reviewed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rb-'));
    await cp('examples/todo/supabase', dir, { recursive: true });
    const { writeFile, rm } = await import('node:fs/promises');
    await writeFile(path.join(dir, 'migrations', '20260101000005_cleanup.sql'), 'alter table public.todos drop column done;');
    expect((await run(['generate', '20260101000004', '--write', '--dir', dir])).code).toBe(2);
    const g = await run(['generate', '20260101000005', '--write', '--dir', dir]);
    expect(g.out).toMatch(/1 manual steps/);
    const v = await run(['verify', '--dir', dir]);
    expect(v.code).toBe(1);
    expect(v.out).toMatch(/FAIL 20260101000005_cleanup: down_failed/);
    await rm(path.join(dir, 'rollbacks', '20260101000005_cleanup.sql'));
    expect((await run(['verify', '--dir', dir])).out).toMatch(/no_down/);
  });
});
