import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { tables } from './sql.js';
import { columns, pgManifest } from './copy.js';
import { verifySecurity } from './security.js';
import { endpoint } from './config.js';
import { createPostgres, OWNER } from './postgres.js';
const hexKey = () => {
  const h = process.env.PLATFORM_BACKUP_KEY;
  if (!/^[0-9a-f]{64}$/i.test(h || '')) throw Error('backup_key_required');
  return Buffer.from(h, 'hex');
};
const manifest = async (tx) =>
  pgManifest(tx, [...tables, 'schema_migrations', 'db_canary'], await columns(tx));
const magic = Buffer.from('PLATPG01');
// libpq gets independent fields, never a URI/password in argv or diagnostics.
function command(bin, args, key) {
  const c = endpoint(key, OWNER),
    env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) =>
        ['PATH', 'SYSTEMROOT', 'LD_LIBRARY_PATH', 'LANG', 'LC_ALL', 'HOME'].includes(k),
      ),
    );
  Object.assign(env, {
    PGHOST: c.host,
    PGPORT: String(c.port),
    PGUSER: c.user,
    PGDATABASE: c.database,
    PGPASSWORD: c.password,
    PGSSLMODE: 'verify-full',
    PGCONNECT_TIMEOUT: '5',
    PGSSLROOTCERT: process.env.PLATFORM_DB_CA_FILE || 'system',
  });
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: 'ignore' });
    child.on('error', () => reject(Error('postgres_tools_unavailable')));
    child.on('close', (code) => (code === 0 ? resolve() : reject(Error(bin + '_failed'))));
  });
}
async function encrypt(src, out) {
  const iv = randomBytes(12),
    c = createCipheriv('aes-256-gcm', hexKey(), iv);
  await fsp.writeFile(out, Buffer.concat([magic, iv]), { mode: 0o600, flag: 'wx' });
  await pipeline(fs.createReadStream(src), c, fs.createWriteStream(out, { flags: 'a' }));
  await fsp.appendFile(out, c.getAuthTag());
}
async function extract(file, tmp) {
  const fd = await fsp.open(file, 'r');
  let length, head, tag;
  try {
    length = (await fd.stat()).size;
    head = Buffer.alloc(20);
    await fd.read(head, 0, 20, 0);
    if (!head.subarray(0, 8).equals(magic)) return file;
    if (length < 37) throw Error('invalid_backup');
    tag = Buffer.alloc(16);
    await fd.read(tag, 0, 16, length - 16);
  } finally {
    await fd.close();
  }
  const d = createDecipheriv('aes-256-gcm', hexKey(), head.subarray(8));
  d.setAuthTag(tag);
  const out = path.join(tmp, 'verified.dump');
  try {
    await pipeline(
      fs.createReadStream(file, { start: 20, end: length - 17 }),
      d,
      fs.createWriteStream(out, { flags: 'wx', mode: 0o600 }),
    );
  } catch {
    throw Error('backup_authentication_failed');
  }
  return out;
}
export async function backup({ output, encrypted = false }) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'platform-dump-')),
    dump = path.join(tmp, 'private.dump'),
    db = createPostgres({ key: 'PLATFORM_MIGRATION_URL', role: OWNER });
  let published = false;
  try {
    const counts = await db.transaction(
      async (tx) => {
        const snap = (await tx.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
        await command(
          'pg_dump',
          [
            '--no-password',
            '--format=custom',
            '--schema=platform',
            '--enable-row-security',
            '--inserts',
            '--snapshot=' + snap,
            '--file=' + dump,
          ],
          'PLATFORM_MIGRATION_URL',
        );
        return manifest(tx);
      },
      { readOnly: true, repeatable: true },
    );
    const payload = encrypted ? path.join(tmp, 'sealed') : dump;
    if (encrypted) await encrypt(dump, payload);
    await fsp.chmod(payload, 0o600);
    await fsp.copyFile(payload, output, fs.constants.COPYFILE_EXCL);
    published = true;
    await fsp.writeFile(output + '.manifest.json', JSON.stringify(counts, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    return { ok: true, encrypted, tables: Object.keys(counts).length };
  } catch (e) {
    if (published) await fsp.unlink(output);
    throw e;
  } finally {
    await db.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}
export async function restoreScratch({ input }) {
  const c = endpoint('PLATFORM_RESTORE_URL', OWNER),
    live = endpoint('PLATFORM_MIGRATION_URL', OWNER);
  const app = endpoint('PLATFORM_RESTORE_APP_URL', 'platform_app');
  if (
    app.host !== c.host ||
    app.port !== c.port ||
    app.database !== c.database ||
    !c.database.startsWith('platform_restore_') ||
    c.database === live.database
  )
    throw Error('separate_scratch_database_required');
  const expected = JSON.parse(await fsp.readFile(input + '.manifest.json', 'utf8'));
  const db = createPostgres({ key: 'PLATFORM_RESTORE_URL', role: OWNER }),
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'platform-restore-'));
  try {
    const {
      rows: [r],
    } = await db.query(
      `SELECT current_database() AS name,
        NOT EXISTS(SELECT 1 FROM pg_namespace WHERE left(nspname,3)<>'pg_' AND nspname NOT IN ('public','information_schema'))
        AND NOT EXISTS(SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace)
        AND NOT EXISTS(SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace)
        AND NOT EXISTS(SELECT 1 FROM pg_type WHERE typnamespace='public'::regnamespace)
        AND NOT EXISTS(SELECT 1 FROM pg_extension WHERE extname<>'plpgsql') AS empty`,
    );
    if (!r.empty || r.name !== c.database) throw Error('empty_scratch_database_required');
    const dump = await extract(input, tmp);
    await command(
      'pg_restore',
      [
        '--no-password',
        '--exit-on-error',
        '--single-transaction',
        '--no-owner',
        '--dbname=' + c.database,
        dump,
      ],
      'PLATFORM_RESTORE_URL',
    );
    // A schema-filtered dump does not include database-wide creator defaults.
    // Restore those in the *scratch DB* as its migration owner as well.
    for (const kind of ['TABLES', 'SEQUENCES', 'FUNCTIONS'])
      await db.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE platform_migrator REVOKE ALL ON ${kind} FROM PUBLIC, anon, authenticated, service_role`,
      );
    const security = await verifySecurity({ key: 'PLATFORM_RESTORE_APP_URL' });
    if (!security.ok) throw Error('scratch_security_failed');
    const actual = await db.transaction(manifest, { readOnly: true, repeatable: true });
    for (const table of Object.keys(actual)) {
      const a = actual[table],
        b = expected[table];
      if (a.count !== b?.count || a.sha256 !== b.sha256 || a.sample !== b.sample)
        throw Error('restore_mismatch:' + table);
    }
    return { ok: true, tables: Object.keys(actual).length };
  } finally {
    await db.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}
