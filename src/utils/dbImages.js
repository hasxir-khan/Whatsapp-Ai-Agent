// The backup format is SQLite itself. Two reserved rows in the existing settings
// table bind a snapshot to a tenant and to the last completed privacy erasure.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { config } from '../config/env.js';

export const DAY = 86_400_000;
export const GENERATION = '__db_privacy_generation';
const OWNER = '__db_snapshot_owner';
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const namespace = (file, slug = config.tenant.slug) => 'bot-' + hash(slug + '\0' + path.basename(file)).slice(0, 24);
export const suppressionKey = (number, slug = config.tenant.slug) => 'forgotten:' + hash(slug + '\0' + number);
export const scalar = (db, sql, args = []) => db.exec(sql, args)[0]?.values[0]?.[0];
const setting = (db, key) => scalar(db, 'SELECT value FROM settings WHERE key=?', [key]);
export const generation = db => setting(db, GENERATION) || null;
export const setInternal = (db, key, value) => db.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', [key, value]);

export function openImage(SQL, bytes, { floor, tenant, snapshot = false } = {}) {
  let db;
  try {
    // sql.js treats a zero-length buffer as a new, perfectly healthy database.
    if (bytes.length < 100 || Buffer.from(bytes.subarray(0, 16)).toString('latin1') !== 'SQLite format 3\0') throw new Error();
    const header = Buffer.from(bytes.subarray(0, 100));
    const size = header.readUInt16BE(16), page = size === 1 ? 65_536 : size;
    const pages = header.readUInt32BE(28);
    if (page < 512 || (page & (page - 1)) || bytes.length % page || (pages && pages * page !== bytes.length)) throw new Error();
    db = new SQL.Database(bytes);
    const checks = db.exec('PRAGMA integrity_check')[0]?.values;
    if (checks?.length !== 1 || checks[0][0] !== 'ok') throw new Error();
    for (const table of ['contacts', 'messages', 'leads', 'settings']) {
      if (!scalar(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [table])) throw new Error();
    }
    if (floor && generation(db) !== floor) throw new Error();
    const owner = setting(db, OWNER);
    if (tenant && (snapshot || owner) && owner !== tenant) throw Object.assign(new Error(), { foreign: true });
    return db;
  } catch (err) {
    db?.close();
    if (err instanceof RangeError || /out of memory/i.test(err.message)) throw new Error('Insufficient memory to verify database');
    throw Object.assign(new Error('Invalid or ineligible bot database image'), { code: 'DB_IMAGE_INVALID', foreign: !!err.foreign });
  }
}

export function rowCounts(db) {
  return Object.fromEntries(['contacts', 'messages', 'leads'].map(t => [t, scalar(db, `SELECT count(*) FROM ${t}`)]));
}

export function applyExpiry(db, { now, days, retryHours }) {
  if (days > 0) {
    const cutoff = new Date(now.getTime() - days * DAY).toISOString();
    db.run("UPDATE messages SET content='[purged]', meta=NULL WHERE created_at < ?", [cutoff]);
    db.run('DELETE FROM seen_messages WHERE created_at < ?', [cutoff]);
  }
  db.run('DELETE FROM seen_messages WHERE created_at < ?', [new Date(now.getTime() - 3 * DAY).toISOString()]);
  db.run('DELETE FROM outbound_messages WHERE expires_at <= ? OR created_at < ?', [now.toISOString(), new Date(now.getTime() - Math.min(retryHours, days > 0 ? days * 24 : Infinity) * 3_600_000).toISOString()]);
}

// Minimise the copy, never unblock a forgotten contact on restore. Read-back
// verification is separate. VACUUM also removes dead cells from legacy images
// written before secure_delete was enabled. No .env, session or proof files.
export function backupBytes(db, tenant, policy, slug = config.tenant.slug) {
  db.run('PRAGMA secure_delete=ON');
  applyExpiry(db, policy);
  db.run('DELETE FROM tool_confirmations'); // expiring authorisation tokens are not restorable
  for (const [key] of db.exec('SELECT key FROM settings')[0]?.values || []) {
    if (/(api[_-]?key|password|secret|token|wa_session)/i.test(key)) db.run('DELETE FROM settings WHERE key=?', [key]);
  }
  const forgotten = db.exec(`SELECT number FROM contacts WHERE category='forgotten'
    UNION SELECT number FROM growth_optouts WHERE reason='forgotten'`)[0]?.values.flat() || [];
  for (const n of forgotten) {
    if (n.startsWith('forgotten:')) continue;
    db.run('DELETE FROM contacts WHERE number=?', [n]);
    db.run('DELETE FROM growth_optouts WHERE number=?', [n]);
    db.run("INSERT OR REPLACE INTO growth_optouts(number,reason) VALUES(?,'forgotten')", [suppressionKey(n, slug)]);
  }
  setInternal(db, OWNER, tenant);
  db.run('VACUUM');
  const bytes = Buffer.from(db.export());
  // Fail closed if legacy unstructured fields still identify a forgotten subject.
  if (forgotten.some(n => /^\d{7,}$/.test(n) && bytes.includes(n))) throw new Error('Backup privacy check failed');
  return bytes;
}
