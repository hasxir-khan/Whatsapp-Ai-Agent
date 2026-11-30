import { parseArgs } from 'node:util';
import { backend } from '../storage/config.js';
import { readSnapshot } from '../db.js';
import { platformDbFile } from '../env.js';
import { createPostgres, OWNER } from '../storage/postgres.js';
import { migrations } from '../storage/migrate.js';
import { copySqlite } from '../storage/copy.js';
import { backup, restoreScratch } from '../storage/backup.js';
import { verifySecurity, saveVerification } from '../storage/security.js';
async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const { values: v } = parseArgs({
    args,
    options: Object.fromEntries(
      ['from', 'to', 'sqlite-file', 'output', 'restore-scratch', 'dry-run', 'encrypt', 'canary'].map(
        (k, i) => [k, { type: i < 5 ? 'string' : 'boolean' }],
      ),
    ),
  });
  const allowed = {
    doctor: [],
    lint: [],
    migrate: ['from', 'to', 'sqlite-file', 'dry-run'],
    backup: ['output', 'encrypt', 'restore-scratch'],
    verify: ['canary'],
  };
  if (!allowed[cmd] || Object.keys(v).some((k) => !allowed[cmd].includes(k)))
    throw Error('invalid_arguments');
  if (cmd === 'doctor') {
    if (backend() === 'sqlite') {
      const a = performance.now();
      await readSnapshot((q) => q('SELECT 1'));
      return { ok: true, engine: 'sqlite', latencyMs: +(performance.now() - a).toFixed(2), pool: null };
    }
    const d = createPostgres();
    try {
      const health = await d.health(),
        security = await verifySecurity({ short: true });
      const ok = health.ok && security.ok;
      if (!ok) process.exitCode = 1;
      return { ...health, ok, security };
    } finally {
      await d.close();
    }
  }
  if (cmd === 'lint') return { ok: true, versions: migrations().map((m) => m.version) };
  if (cmd === 'verify') {
    const r = await verifySecurity({ canary: v.canary });
    if (!r.ok) process.exitCode = 1;
    try {
      saveVerification(r);
    } catch {
      process.exitCode = 1;
    }
    return r;
  }
  if (cmd === 'backup') {
    if (v['restore-scratch'] && !v.output && !v.encrypt)
      return restoreScratch({ input: v['restore-scratch'] });
    if (v.output && !v['restore-scratch']) return backup({ output: v.output, encrypted: v.encrypt });
    throw Error('invalid_arguments');
  }
  const db = createPostgres({ key: 'PLATFORM_MIGRATION_URL', role: OWNER });
  try {
    if (!Object.keys(v).length) return await db.migrate();
    if (v.from !== 'sqlite' || v.to !== 'postgres') throw Error('invalid_arguments');
    return await copySqlite({ file: v['sqlite-file'] || platformDbFile(), db, dryRun: v['dry-run'] });
  } finally {
    await db.close();
  }
}
main()
  .then((r) => console.log(JSON.stringify(r, null, 2)))
  .catch((e) => {
    console.error(
      /^(?:platform_db_(?:[0-9A-Z]{5}|unavailable)|(?:copy_checksum_mismatch|privacy_review_required|restore_mismatch|column_mismatch|foreign_key_mismatch|unique_key_mismatch|identity_mismatch):[a-z_]+|[a-z_]{3,60})$/.test(
        e.message,
      )
        ? e.message
        : 'database_operation_failed',
    );
    process.exitCode = 1;
  });
