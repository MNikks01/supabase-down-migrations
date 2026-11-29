#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createDb } from './db.js';
import { RefusedError, runDown, status } from './down.js';
import { generateDown } from './generate.js';
import { UsageError, loadMigrations } from './migrations.js';
import { logger } from './obs/logger.js';
import { initTracing, shutdownTracing } from './obs/tracing.js';
import { verify } from './verify.js';

const HELP = `supabase-rollback: reversible migrations for Supabase projects

Usage: supabase-rollback <command> [options]

Commands:
  status                 applied migrations, which have a rollback file, and drift
  generate <version>     draft supabase/rollbacks/<version>_<name>.sql from the up migration
  verify                 prove every rollback on a scratch database (up, down, up again)
  down                   roll back applied migrations in one transaction

Options:
  --dir <path>           Supabase directory (default ./supabase)
  --db-url <url>         target database (default $SUPABASE_DB_URL)               [status, down]
  --scratch-url <url>    scratch database for verify (default: embedded Postgres)  [verify]
  --last <n>             roll back the last n applied migrations (default 1)      [down]
  --to <version>         roll back everything applied after <version>              [down]
  --dry-run              plan and check data loss, change nothing                  [down]
  --accept-data-loss     allow a rollback that deletes rows (backed up by default) [down]
  --no-backup            do not copy affected tables to _rollback_backup           [down]
  --confirm <host>       required for a non-local database: its host name          [down]
  --write                write the generated file (default: print it)              [generate]
  --json                 machine-readable output on stdout
  --metrics-file <path>  write Prometheus text-format metrics for this run

Exit codes: 0 ok, 1 refused or verification failed, 2 usage error.`;

const LOCAL = new Set(['localhost', '127.0.0.1', '::1', 'db', 'host.docker.internal']);

export async function main(argv: string[], out: (s: string) => void = (s) => process.stdout.write(`${s}\n`)): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
    options: {
      dir: { type: 'string', default: 'supabase' }, 'db-url': { type: 'string' }, 'scratch-url': { type: 'string' },
      last: { type: 'string' }, to: { type: 'string' }, 'dry-run': { type: 'boolean', default: false }, 'accept-data-loss': { type: 'boolean', default: false },
      'no-backup': { type: 'boolean', default: false }, confirm: { type: 'string' }, write: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }, 'metrics-file': { type: 'string' }, help: { type: 'boolean', default: false },
    },
    });
  } catch (err) {
    out(`error: ${(err as Error).message}\n\nRun with --help for usage.`);
    return 2;
  }
  const { values: v, positionals } = parsed;
  const [command, arg] = positionals;
  if (v.help || !command) { out(HELP); return command ? 0 : 2; }
  const started = Date.now();
  const print = (human: string, data: unknown) => out(v.json ? JSON.stringify(data, null, 2) : human);
  let result = 'ok';
  let count = 0;
  try {
    const migrations = await loadMigrations(path.resolve(v.dir!));
    const dbUrl = () => {
      const url = v['db-url'] ?? process.env.SUPABASE_DB_URL;
      if (!url) throw new UsageError('give --db-url or set SUPABASE_DB_URL');
      return url;
    };

    if (command === 'generate') {
      const m = migrations.find((x) => x.version === arg);
      if (!m) throw new UsageError(`no migration with version ${arg ?? '(missing)'}`);
      const g = generateDown(m.up, `${m.version}_${m.name}`);
      count = g.statements;
      if (v.write) {
        if (m.down) throw new UsageError(`${m.downPath} already exists; not overwriting`);
        const file = path.join(path.resolve(v.dir!), 'rollbacks', `${m.version}_${m.name}.sql`);
        const { mkdir } = await import('node:fs/promises');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, g.sql, { flag: 'wx' });
        print(`wrote ${file} (${g.statements} statements${g.manual.length ? `, ${g.manual.length} manual steps: the guard blocks it until reviewed` : ''})`, { file, ...g });
      } else print(g.sql, g);
      if (g.manual.length) result = 'manual_steps';
      return 0;
    }

    if (command === 'verify') {
      const db = createDb(v['scratch-url'] ?? 'memory://');
      try {
        const r = await verify(db, migrations);
        count = r.items.filter((x) => x.status === 'ok').length;
        result = r.ok ? 'ok' : 'failed';
        const lines = r.upFailed ? [`up migration ${r.upFailed.version} failed on the scratch database: ${r.upFailed.error}`]
          : r.items.map((x) => `${x.status === 'ok' ? 'ok  ' : 'FAIL'} ${x.version}_${x.name}: ${x.status}${x.detail.length ? `\n       ${x.detail.slice(0, 12).join('\n       ')}` : ''}`);
        print([...lines, r.ok ? `\nall ${r.items.length} rollbacks verified` : '\nverification failed'].join('\n'), r);
        return r.ok ? 0 : 1;
      } finally { await db.close(); }
    }

    if (command === 'status') {
      const db = createDb(dbUrl());
      try {
        const s = await status(db, migrations);
        print([...s.rows.map((r) => `${r.applied ? 'applied' : 'pending'}  ${r.hasDown ? 'down ' : 'NO DOWN'}  ${r.drift ? 'DRIFT ' : '      '}${r.version}_${r.name}`),
          ...(s.unknownApplied.length ? [`applied but missing locally: ${s.unknownApplied.join(', ')}`] : [])].join('\n'), s);
        return 0;
      } finally { await db.close(); }
    }

    if (command === 'down') {
      if (v.last !== undefined && v.to !== undefined) throw new UsageError('give --last or --to, not both');
      const last = v.last === undefined ? undefined : Number(v.last);
      if (last !== undefined && (!Number.isInteger(last) || last < 1)) throw new UsageError('--last must be a positive integer');
      const url = dbUrl();
      const host = new URL(url).hostname;
      // A rollback on a hosted database is a production change: make the operator name it.
      if (!LOCAL.has(host) && !v['dry-run'] && v.confirm !== host) throw new UsageError(`${host} is not a local database: add --confirm ${host} to roll it back`);
      const db = createDb(url);
      try {
        const r = await runDown(db, migrations, { last, to: v.to, dryRun: v['dry-run']!, acceptDataLoss: v['accept-data-loss']!, backup: !v['no-backup'], actor: process.env.USER ?? 'unknown' });
        count = r.steps.length;
        const lines = [
          `${r.applied ? 'rolled back' : 'would roll back'} ${r.steps.length} migration(s) in one transaction:`,
          ...r.steps.map((s) => `  ${s.version}_${s.name}${s.drift ? '  (warning: the up file changed after it was applied)' : ''}`),
          ...r.risks.map((x) => `  data: ${x.object} (${x.rows} rows)`),
          ...r.backups.map((b) => `  backup: ${b}`),
        ];
        print(lines.join('\n'), r);
        return 0;
      } finally { await db.close(); }
    }
    throw new UsageError(`unknown command ${command}`);
  } catch (err) {
    if (err instanceof RefusedError) {
      result = err.code;
      print(`refused (${err.code}): ${err.message}\n${JSON.stringify(err.details, null, 2)}`, { refused: err.code, message: err.message, details: err.details });
      return 1;
    }
    if (err instanceof UsageError || (err as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      result = 'usage';
      print(`error: ${(err as Error).message}`, { error: (err as Error).message });
      return 2;
    }
    result = 'error';
    logger.error({ err }, 'command failed');
    print(`error: ${(err as Error).message}`, { error: (err as Error).message });
    return 1;
  } finally {
    if (v['metrics-file']) {
      const secs = (Date.now() - started) / 1000;
      await writeFile(v['metrics-file'], [
        '# TYPE supabase_rollback_runs_total counter', `supabase_rollback_runs_total{command="${command}",result="${result}"} 1`,
        '# TYPE supabase_rollback_migrations gauge', `supabase_rollback_migrations{command="${command}"} ${count}`,
        '# TYPE supabase_rollback_duration_seconds gauge', `supabase_rollback_duration_seconds{command="${command}"} ${secs}`, ''].join('\n'));
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/supabase-rollback')) {
  initTracing(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const code = await main(process.argv.slice(2)).catch((err) => { logger.fatal({ err }, 'unexpected'); return 1; });
  await shutdownTracing();
  process.exit(code);
}
