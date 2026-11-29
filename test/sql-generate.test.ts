import { describe, expect, it } from 'vitest';
import { generateDown, invert } from '../src/generate.js';
import { normalize, splitStatements } from '../src/sql.js';

describe('splitStatements', () => {
  it('keeps semicolons inside strings, identifiers, comments and dollar-quoted bodies', () => {
    const sql = `
      insert into t values ('a;b', 'it''s; fine', E'x\\';y');
      create table "we;ird" (id int); -- trailing; comment
      /* block; /* nested; */ still comment */
      create function f() returns int language sql as $body$ select 1; $body$;
      do $$ begin perform 1; end $$;
      select 1`;
    const parts = splitStatements(sql);
    expect(parts).toHaveLength(5);
    expect(parts[0]).toContain("'it''s; fine'");
    expect(parts[1]).toContain('"we;ird"');
    expect(parts[2]).toContain('$body$ select 1; $body$');
    expect(parts[4]).toBe('select 1');
  });

  it('drops empty and comment-only statements', () => {
    expect(splitStatements(';; -- only a comment\n;')).toEqual([]);
    expect(normalize('SELECT   1 -- x\n')).toBe('select 1');
  });
});

describe('generate', () => {
  const sql = (stmt: string) => invert(stmt).map((x) => ('sql' in x ? x.sql : `MANUAL: ${x.manual}`));

  it('inverts the common reversible statements', () => {
    expect(sql('create table if not exists public.a (id int)')).toEqual(['DROP TABLE IF EXISTS public.a']);
    expect(sql('CREATE UNIQUE INDEX CONCURRENTLY idx ON app.t (x)')).toEqual(['DROP INDEX IF EXISTS app.idx']);
    expect(sql('create policy "read own" on public.t for select using (true)')).toEqual(['DROP POLICY IF EXISTS "read own" ON public.t']);
    expect(sql('create trigger trg before update on public.t for each row execute function f()')).toEqual(['DROP TRIGGER IF EXISTS trg ON public.t']);
    expect(sql("create function public.f(a int, b text default 'x') returns int language sql as $$ select 1 $$")).toEqual(['DROP FUNCTION IF EXISTS public.f(a int, b text)']);
    expect(sql("create type public.p as enum ('a')")).toEqual(['DROP TYPE IF EXISTS public.p']);
    expect(sql('alter table public.t enable row level security')).toEqual(['ALTER TABLE public.t DISABLE ROW LEVEL SECURITY']);
    expect(sql('alter table public.t rename column a to b')).toEqual(['ALTER TABLE public.t RENAME COLUMN b TO a']);
    expect(sql('alter table public.t rename to u')).toEqual(['ALTER TABLE public.u RENAME TO t']);
    expect(sql('grant select on public.v to authenticated')).toEqual(['REVOKE select ON public.v FROM authenticated']);
    expect(sql('alter table t add column a int, add column b numeric(10,2) default 0, add constraint c check (a > 0)'))
      .toEqual(['ALTER TABLE t DROP CONSTRAINT IF EXISTS c', 'ALTER TABLE t DROP COLUMN IF EXISTS b', 'ALTER TABLE t DROP COLUMN IF EXISTS a']);
  });

  it('flags what cannot be inverted and guards the file', () => {
    for (const s of ['drop table public.old', 'alter table t alter column a type bigint', "alter type p add value 'x'", 'update t set a = 1', 'delete from t'])
      expect(sql(s)[0]).toMatch(/^MANUAL/);
    expect(sql('create or replace function f() returns int language sql as $$ select 1 $$')[1]).toMatch(/MANUAL: f used CREATE OR REPLACE/);
    const g = generateDown('create table a (id int); drop table b;', '1_x');
    expect(g.manual).toHaveLength(1);
    expect(g.sql).toContain("RAISE EXCEPTION 'supabase-rollback: unresolved manual steps");
    expect(g.sql.indexOf('RAISE EXCEPTION')).toBeLessThan(g.sql.indexOf('DROP TABLE IF EXISTS a'));
    const clean = generateDown('create table a (id int); create index i on a (id);', '1_x');
    expect(clean.sql).not.toContain('RAISE');
    expect(clean.sql.indexOf('DROP INDEX')).toBeLessThan(clean.sql.indexOf('DROP TABLE'));
  });
});
