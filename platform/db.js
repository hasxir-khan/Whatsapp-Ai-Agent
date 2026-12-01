// platform/db.js
// The platform's own database. Separate file, separate process from any bot.
//
// SQLite remains the default single-file writer. Only the PG boundary opens a pool.
import { backend } from './storage/config.js';
import { placeholders } from './storage/sql.js';
import { legacyConnection } from './storage/legacy.js';
let pg = null;
import { legalSchema } from './legal/schema.js';
import { billingSchema } from './billing/schema.js';
import { draftMetadata } from './draftMetadata.js';
import { writeTenantUndo } from '../src/services/adminPanel.js';
import { migrateNumbers } from './numberIdentity.js';
import { migrateMeterIdentities } from './meterIdentity.js';
import { migrateReports } from './reportSchema.js';
import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { platformDbFile, ensurePlatformDir } from './env.js';
import { schemaStatements, MIGRATIONS, PLAN_SEEDS, SCHEMA_VERSION } from './schema.js';

let SQL = null;
let db = null;
let file = null;
let saveTimer = null;
let borrowed = false;
let sqliteQueue = Promise.resolve();

export function dialect() {
  return backend();
}

/** `?` → `$1, $2, …` for Postgres. Exported so the conversion is testable. */
export function toDialect(sql, target = dialect()) {
  if (target !== 'postgres') return sql;
  return placeholders(String(sql));
}

function ensure() {
  if (borrowed) throw Error('sqlite_transaction_in_progress');
  if (!db) throw new Error('platform_db_not_ready');
  return db;
}

export function isOpen() {
  return !!db || !!pg;
}

export function currentFile() {
  return file;
}

/** Operator tools inspect a snapshot without creating, migrating or periodically
 * flushing the live writer's file. The callback must complete synchronously. */
export async function readSnapshot(fn, target = platformDbFile()) {
  if (backend() === 'postgres') {
    const snapshot = legacyConnection({ readOnly: true });
    try {
      snapshot.invoke('begin', { readOnly: true });
      return fn((sql, params = []) => snapshot.invoke('all', { sql, params }));
    } finally {
      snapshot.close();
    }
  }
  const engine = SQL || (await initSqlJs());
  const copy = new engine.Database(fs.readFileSync(target));
  try {
    return fn((query, params = []) => {
      const stmt = copy.prepare(query),
        rows = [];
      try {
        stmt.bind(params);
        while (stmt.step()) rows.push(stmt.getAsObject());
        return rows;
      } finally {
        stmt.free();
      }
    });
  } finally {
    copy.close();
  }
}

/** Open (or create) the platform database and apply the schema. */
export async function initPlatformDb({ file: target = platformDbFile() } = {}) {
  if (backend() === 'postgres') {
    pg ||= legacyConnection();
    return pg;
  }
  if (db && file === target) return db;
  if (db) closePlatformDb();
  ensurePlatformDir();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  SQL = SQL || (await initSqlJs());
  if (db && file === target) return db; // concurrent first request during WASM load

  if (fs.existsSync(target)) {
    db = new SQL.Database(fs.readFileSync(target));
  } else {
    db = new SQL.Database();
  }
  file = target;
  const version = Number(db.exec('PRAGMA user_version')[0]?.values[0][0]) || 0;
  db.run('PRAGMA secure_delete=ON');
  let compact = false;
  db.run('BEGIN');
  try {
    for (const statement of schemaStatements('sqlite')) db.run(statement);
    if (version < 2) {
      for (const statement of MIGRATIONS) {
        try {
          db.run(statement);
        } catch (err) {
          if (!/duplicate column name/i.test(err.message)) throw err;
        }
      }
      // Upgrade the bundled Growth seed, not an operator's customised plan.
      const growth = PLAN_SEEDS.find((p) => p.id === 'growth').features;
      db.run("UPDATE plans SET features = ? WHERE id = 'growth' AND features = ?", [
        JSON.stringify(growth),
        JSON.stringify(growth.filter((f) => f !== 'conversationControl')),
      ]);
      // Pre-BYOK active rows cannot attest a key, compatibility run or sandbox turn.
      db.run("UPDATE tenants SET status = 'provisioned' WHERE status = 'active' AND test_chat_at IS NULL");
      db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    db.run(
      'CREATE TABLE IF NOT EXISTS operator_guard(id INTEGER PRIMARY KEY,since INTEGER,failures INTEGER,locked_until INTEGER,last_step INTEGER)',
    );
    for (const statement of billingSchema) db.run(statement);
    if (!all('PRAGMA table_info(b_delivery)').some((c) => c.name === 'attempts'))
      db.run('ALTER TABLE b_delivery ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
    compact = migrateReports(db);
    for (const statement of legalSchema) db.run(statement);
    for (const table of ['consents', 'sessions', 'platform_audit']) {
      if (get(`SELECT 1 FROM ${table} WHERE ip IS NOT NULL LIMIT 1`)) {
        db.run(`UPDATE ${table} SET ip=NULL WHERE ip IS NOT NULL`);
        compact = true;
      }
    }
    const installSalt = migrateNumbers(db);
    compact = migrateMeterIdentities(db, installSalt) || compact;
    for (const r of all(
      "SELECT slug,token,before FROM settings_undo WHERE before!='tenant-backup' ORDER BY created_at",
    )) {
      try {
        writeTenantUndo(r.slug, r.token, r.before);
      } catch (err) {
        if (err.message !== 'missing_profile') throw err;
        // An absent mount is not evidence that the customer was deleted.
        // Roll the upgrade back until their durable volume is available.
        if (get('SELECT 1 FROM tenants WHERE slug=?', [r.slug]))
          throw new Error('restore_tenant_volume_before_undo_migration');
        run('DELETE FROM settings_undo WHERE slug=? AND token=?', [r.slug, r.token]);
        compact = true;
        continue;
      }
      compact = true;
      run("UPDATE settings_undo SET before='tenant-backup' WHERE slug=? AND token=?", [r.slug, r.token]);
    }
    // Wizard values are already in the atomically written business profile.
    for (const r of all('SELECT slug,data FROM wizard_drafts')) {
      let old;
      try {
        old = JSON.parse(r.data);
      } catch {
        old = {};
      }
      const data = JSON.stringify(draftMetadata(old));
      if (r.data !== data) {
        run('UPDATE wizard_drafts SET data=? WHERE slug=?', [data, r.slug]);
        compact = true;
      }
    }
    db.run('COMMIT');
  } catch (err) {
    db.run('ROLLBACK');
    db.close();
    db = file = null;
    throw err;
  }
  // Rebuild legacy pages once; removed values must not persist on the freelist.
  if (compact) db.run('VACUUM');
  save(true);
  if (!saveTimer) {
    saveTimer = setInterval(() => save(), 5000);
    saveTimer.unref?.();
  }
  return db;
}

/** Throwing guard for synchronous code paths: routes open the database first. */
export function ensureOpen() {
  if (borrowed) throw Error('sqlite_transaction_in_progress');
  if (pg) return pg;
  if (!db) throw new Error('platform_db_not_ready');
  return db;
}

/** Open on first use, so a route never has to think about boot order. */
export async function ensurePlatformDb() {
  if (db) return db;
  return initPlatformDb();
}

function save(force = false, durable = false) {
  if (!db || !file || borrowed) return false;
  try {
    const bytes = Buffer.from(db.export());
    // sql.js reopens its connection on export, resetting connection pragmas.
    db.run('PRAGMA secure_delete=ON');
    fs.writeFileSync(file + '.tmp', bytes, { mode: 0o600 });
    if (durable) {
      const fd = fs.openSync(file + '.tmp', 'r+');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.renameSync(file + '.tmp', file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
    return true;
  } catch {
    return false;
  }
}

export function flush() {
  if (pg) return true; // each autocommit/transaction is already durable
  return save(true);
}

export function closePlatformDb() {
  if (borrowed) throw Error('sqlite_transaction_in_progress');
  if (pg) {
    const active = pg;
    pg = null;
    active.close();
  }
  if (db) {
    save(true);
    db.close();
  }
  clearInterval(saveTimer);
  saveTimer = db = file = null;
  return true;
}

/** Everything the platform reads or writes goes through these four. */
export function all(sql, params = []) {
  if (pg) return pg.invoke('all', { sql, params });
  const stmt = ensure().prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

export function get(sql, params = []) {
  return all(sql, params)[0] || null;
}

export function run(sql, params = []) {
  // sql.js refuses `undefined` with a message that says nothing about where it
  // came from; this turns that into a usable error without hiding it.
  for (let i = 0; i < params.length; i += 1) {
    if (params[i] === undefined)
      throw new Error(`platform_db_undefined_param:${i}:${String(sql).slice(0, 60)}`);
  }
  if (pg) return pg.invoke('run', { sql, params }) > 0;
  ensure().run(sql, params);
  return true;
}

/** Last inserted rowid for the autoincrement tables. */
export function lastId() {
  if (pg) return pg.invoke('last');
  const row = get('SELECT last_insert_rowid() AS id');
  return row ? Number(row.id) : null;
}

/**
 * One transaction helper. sql.js is synchronous, so a thrown error rolls the
 * whole unit back and the caller decides what to tell the user.
 */
let insideDomainWrite = false;
function writeCallback(fn) {
  insideDomainWrite = true;
  try {
    return fn();
  } finally {
    insideDomainWrite = false;
  }
}
// Receipt writes may also be part of a broader account-creation transaction.
// In that case the outer command owns rollback, commit and durability.
export function joinWriteOrDurable(fn) {
  return insideDomainWrite ? fn() : transaction(fn, { durable: true });
}
export function transaction(fn, { durable = false } = {}) {
  if (pg) {
    pg.invoke('begin');
    try {
      const v = writeCallback(fn);
      if (v?.then) throw Error('async_callback_requires_async_adapter');
      pg.invoke('commit');
      return v;
    } catch (e) {
      try {
        pg.invoke('rollback');
      } catch {}
      throw e;
    }
  }
  const database = ensure();
  database.run('BEGIN');
  try {
    const result = writeCallback(fn);
    database.run('COMMIT');
    const saved = save(false, durable);
    if (durable && !saved) throw new Error('billing_storage_unavailable');
    return result;
  } catch (err) {
    try {
      database.run('ROLLBACK');
    } catch {
      /* already gone */
    }
    throw err;
  }
}

// A failed flush must not acknowledge money or dispatch its outbox. The in-memory
// command is still idempotent; retry after restoring the volume.
export const billingTransaction = (fn) => transaction(fn, { durable: true });

// Async adapter clients share the single SQLite writer. Fence synchronous
// legacy callers and the export timer while a callback yields; never export
// an uncommitted sql.js transaction (export reopens the connection).
export function sqliteTransaction(fn, { readOnly = false, rollback = false } = {}) {
  const task = sqliteQueue.then(async () => {
    const raw = ensure();
    borrowed = true;
    let active = true;
    const query = (sql, params = []) => {
      if (!active) throw Error('transaction_closed');
      const stmt = raw.prepare(sql),
        rows = [];
      try {
        stmt.bind(params);
        while (stmt.step()) rows.push(stmt.getAsObject());
        return { rows, rowCount: stmt.getColumnNames().length ? rows.length : raw.getRowsModified() };
      } finally {
        stmt.free();
      }
    };
    try {
      if (readOnly) raw.run('PRAGMA query_only=ON');
      raw.run('BEGIN');
      const result = await fn({ query });
      raw.run(rollback ? 'ROLLBACK' : 'COMMIT');
      if (!readOnly && !rollback) {
        borrowed = false;
        if (!save(true, true)) throw Error('platform_db_flush_failed');
      }
      return result;
    } catch (e) {
      try {
        raw.run('ROLLBACK');
      } catch {}
      throw e;
    } finally {
      active = false;
      if (readOnly) raw.run('PRAGMA query_only=OFF');
      borrowed = false;
    }
  });
  sqliteQueue = task.catch(() => {});
  return task;
}

export function batch(sql, iterable) {
  if (pg) return pg.invoke('batch', { sql, rows: [...iterable] });
  const stmt = ensure().prepare(sql);
  try {
    for (const row of iterable) stmt.run(row);
  } finally {
    stmt.free();
  }
}
export function dbHealth() {
  if (pg) return pg.invoke('health');
  const a = performance.now();
  return {
    engine: 'sqlite',
    ok: !!get('SELECT 1'),
    latencyMs: +(performance.now() - a).toFixed(2),
    pool: null,
  };
}
export default {
  initPlatformDb,
  ensurePlatformDb,
  ensureOpen,
  closePlatformDb,
  flush,
  get,
  all,
  run,
  lastId,
  transaction,
  toDialect,
  dialect,
  isOpen,
};
