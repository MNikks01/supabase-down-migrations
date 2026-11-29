import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Runs a whole SQL script (several statements, no parameters). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Real Postgres via node-postgres. One connection: rollbacks are sequential by design. */
function pgDb(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 1, application_name: 'supabase-rollback' });
  return {
    query: (sql, params) => pool.query(sql, params as unknown[]) as never,
    exec: async (sql) => { await pool.query(sql); },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: (s, p) => client.query(s, p as unknown[]) as never, exec: async (s) => { await client.query(s); } });
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** Embedded Postgres (WASM): the default scratch database for `verify`, and the test database. */
function pgliteDb(): Db {
  const db = new PGlite();
  return {
    query: (sql, params) => db.query(sql, params) as never,
    exec: async (sql) => { await db.exec(sql); },
    tx: (fn) => db.transaction((t) => fn({ query: (s, p) => t.query(s, p) as never, exec: async (s) => { await t.exec(s); } })),
    close: () => db.close(),
  };
}

export function createDb(url: string): Db {
  return url === 'memory://' ? pgliteDb() : pgDb(url);
}
