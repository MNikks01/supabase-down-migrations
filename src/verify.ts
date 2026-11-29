import type { Db } from './db.js';
import { UsageError, type Migration } from './migrations.js';
import { withSpan } from './obs/tracing.js';
import { SUPABASE_SHIM, diffSnapshots, snapshot } from './snapshot.js';

export type VerifyStatus = 'ok' | 'no_down' | 'down_failed' | 'mismatch' | 'reup_failed' | 'reup_mismatch' | 'not_checked';
export interface VerifyItem { version: string; name: string; status: VerifyStatus; detail: string[] }
export interface VerifyReport { ok: boolean; upFailed?: { version: string; error: string }; items: VerifyItem[] }

const msg = (e: unknown) => (e as Error).message.split('\n')[0]!;

/**
 * Proves every down script on a scratch database:
 * 1. apply all ups, snapshotting the schema before and after each;
 * 2. walk down from the newest: each down must bring the schema back to exactly its "before" snapshot;
 * 3. walk up again: each up must reproduce its "after" snapshot (a down that left debris breaks this).
 * Each step runs in its own transaction, as the Supabase CLI applies migrations.
 */
export async function verify(db: Db, migrations: Migration[], opts: { shim: boolean } = { shim: true }): Promise<VerifyReport> {
  return withSpan('verify', { migrations: migrations.length }, async () => {
    // verify runs every down script: it must never touch a database that holds anything.
    const existing = await snapshot(db);
    if (existing.length) throw new UsageError(`the scratch database is not empty (${existing.length} objects, e.g. ${existing[0]}); verify needs an empty database`);
    if (opts.shim) await db.exec(SUPABASE_SHIM);
    const before: string[][] = [];
    const after: string[][] = [];
    for (const m of migrations) {
      before.push(await snapshot(db));
      try { await db.tx((q) => q.exec(m.up)); } catch (e) { return { ok: false, upFailed: { version: m.version, error: msg(e) }, items: [] }; }
      after.push(await snapshot(db));
    }
    const items: VerifyItem[] = migrations.map((m) => ({ version: m.version, name: m.name, status: 'not_checked', detail: [] }));
    let lowest = migrations.length;
    // After a mismatch the schema is in an unknown state, so re-applying ups on top of it proves nothing.
    // After success, a missing down or a failed (rolled back) down, it equals the state before `lowest`.
    let mismatched = false;
    for (let i = migrations.length - 1; i >= 0; i--) {
      const m = migrations[i]!;
      const item = items[i]!;
      if (!m.down) { item.status = 'no_down'; item.detail = ['no rollback file: older migrations cannot be checked past this one']; break; }
      try { await db.tx((q) => q.exec(m.down!)); } catch (e) { item.status = 'down_failed'; item.detail = [msg(e)]; break; }
      const diff = diffSnapshots(before[i]!, await snapshot(db));
      if (diff.length) { item.status = 'mismatch'; item.detail = diff; mismatched = true; break; }
      item.status = 'ok';
      lowest = i;
    }
    for (let i = lowest; !mismatched && i < migrations.length; i++) {
      const item = items[i]!;
      if (item.status !== 'ok') break;
      try { await db.tx((q) => q.exec(migrations[i]!.up)); } catch (e) { item.status = 'reup_failed'; item.detail = [msg(e)]; break; }
      const diff = diffSnapshots(after[i]!, await snapshot(db));
      if (diff.length) { item.status = 'reup_mismatch'; item.detail = diff; break; }
    }
    return { ok: items.every((x) => x.status === 'ok'), items };
  });
}
