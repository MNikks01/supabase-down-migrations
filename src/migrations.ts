import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export interface Migration {
  version: string;
  name: string;
  upPath: string;
  up: string;
  downPath?: string;
  down?: string;
}

export class UsageError extends Error {
  constructor(message: string) { super(message); this.name = 'UsageError'; }
}

const FILE = /^(\d{14})_([A-Za-z0-9_.-]+)\.sql$/;

export const checksum = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

async function list(dir: string): Promise<{ version: string; name: string; file: string }[]> {
  let names: string[];
  try { names = await readdir(dir); } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return [];
    throw err;
  }
  return names.map((f) => ({ f, m: FILE.exec(f) })).filter((x) => x.m).map((x) => ({ version: x.m![1]!, name: x.m![2]!, file: path.join(dir, x.f) }));
}

/**
 * Reads `<supabaseDir>/migrations/<version>_<name>.sql` (the Supabase CLI layout) and the matching
 * down scripts from `<supabaseDir>/rollbacks/<version>_<name>.sql`. Down scripts live outside
 * `migrations/` because the Supabase CLI applies every .sql file found there.
 */
export async function loadMigrations(supabaseDir: string): Promise<Migration[]> {
  const ups = await list(path.join(supabaseDir, 'migrations'));
  if (!ups.length) throw new UsageError(`no migrations found in ${path.join(supabaseDir, 'migrations')}`);
  const downs = await list(path.join(supabaseDir, 'rollbacks'));
  const seen = new Set<string>();
  for (const u of ups) {
    if (seen.has(u.version)) throw new UsageError(`two migrations share version ${u.version}`);
    seen.add(u.version);
  }
  const orphan = downs.filter((d) => !seen.has(d.version));
  if (orphan.length) throw new UsageError(`rollbacks without a migration: ${orphan.map((d) => path.basename(d.file)).join(', ')}`);
  const out: Migration[] = [];
  for (const u of ups.sort((a, b) => a.version.localeCompare(b.version))) {
    const d = downs.filter((x) => x.version === u.version);
    if (d.length > 1) throw new UsageError(`two rollbacks for version ${u.version}`);
    out.push({ version: u.version, name: u.name, upPath: u.file, up: await readFile(u.file, 'utf8'), ...(d[0] ? { downPath: d[0].file, down: await readFile(d[0].file, 'utf8') } : {}) });
  }
  return out;
}
