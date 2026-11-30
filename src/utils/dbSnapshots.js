// Discovery is confined to the current tenant namespace. Timestamps and hashes
// are part of the filename: touching a file never makes a backup fresh.
import fs from 'node:fs';
import path from 'node:path';
import { privateSnapshot } from './windowsDbFiles.js';
import { DAY, hash, namespace, openImage } from './dbImages.js';
import { inside, privateDir, publish, readJson, regular, syncDir } from './dbFiles.js';

const NAME = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d\.\d{3}Z)-([a-f0-9]{64})\.sqlite$/;
export const retention = () => {
  const days = Number(process.env.DB_BACKUP_RETENTION_DAYS || 14);
  if (!Number.isSafeInteger(days) || days < 1) throw new Error('Invalid database backup retention');
  return days;
};

export function snapshotDir(file, { mirror = false, create = false } = {}) {
  const data = path.dirname(file);
  const root = mirror ? process.env.DB_BACKUP_OFFSITE_DIR : process.env.DB_BACKUP_DIR || `${data}-backups`;
  if (!root) return null;
  const dest = path.resolve(root, namespace(file));
  if (inside(data, path.resolve(root)) || inside(path.resolve(root), data)) throw new Error('Backup must be outside live data');
  if (create) {
    // An off-host mount must already exist; never fill the root disk because
    // its configured parent path disappeared. Use a dedicated private root.
    if (mirror && !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Off-host folder missing');
    privateDir(root);
    privateDir(dest);
  }
  return dest;
}

export const retained = (record, now = new Date()) => record.at > +now - retention() * DAY;

// A host that loses DATA_DIR must not unknowingly roll back a completed
// erasure. Replicate this content-free fence separately from immutable images.
export function writeFloor(file, floor, options = {}) {
  if (!floor) return;
  const dir = snapshotDir(file, { ...options, create: true });
  const record = path.join(dir, 'privacy-floor.json');
  if (readJson(record).floor !== floor) publish(record, JSON.stringify({ floor }));
}
export function backupFloor(file, options) {
  const dir = snapshotDir(file, options);
  return dir ? readJson(path.join(dir, 'privacy-floor.json')).floor || null : null;
}
export function recoveryFloor(file, localFloor) {
  if (localFloor) return localFloor; // worker record is authoritative
  const floors = new Set([backupFloor(file), backupFloor(file, { mirror: true })].filter(Boolean));
  if (floors.size > 1) throw new Error('Backup privacy records disagree; manual recovery required');
  return [...floors][0] || null;
}

export function snapshots(file, options) {
  const dir = snapshotDir(file, options);
  const st = dir && fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return [];
  if (!st.isDirectory()) throw new Error('Unsafe snapshot namespace');
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const parts = entry.isFile() && NAME.exec(entry.name);
    if (!parts) return [];
    const at = Date.parse(`${parts[1]}:${parts[2]}:${parts[3]}`);
    return Number.isFinite(at) ? [{ file: path.join(dir, entry.name), at, digest: parts[4] }] : [];
  }).sort((a, b) => b.at - a.at);
}

export function verifySnapshot(SQL, record, tenant, floor) {
  if (!privateSnapshot(record.file, regular(record.file))) throw new Error('Unsafe snapshot permissions');
  const bytes = fs.readFileSync(record.file);
  if (hash(bytes) !== record.digest) throw new Error('Snapshot checksum mismatch');
  const db = openImage(SQL, bytes, { tenant, floor, snapshot: true });
  return { bytes, db };
}

export function pruneSnapshots(file, now, options) {
  const cutoff = +now - retention() * DAY;
  const all = snapshots(file, options);
  for (const r of all) regular(r.file, { tighten: true });
  const expired = all.filter(x => x.at <= cutoff);
  for (const x of expired) fs.unlinkSync(x.file);
  if (expired.length) syncDir(path.dirname(expired[0].file));
  const dir = snapshotDir(file, options);
  if (dir && fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      const [base, id] = name.split('.partial-');
      if ((!NAME.test(base) && base !== 'privacy-floor.json') || !/^[a-f0-9-]{36}$/.test(id || '')) continue;
      const tmp = path.join(dir, name);
      if (regular(tmp).mtimeMs < cutoff) fs.unlinkSync(tmp); // abandoned by an interrupted publisher
    }
  }
  return expired.length;
}

export function writeSnapshot(SQL, file, bytes, { now, floor, mirror = false }) {
  const dir = snapshotDir(file, { mirror, create: true });
  const digest = hash(bytes);
  const name = `${now.toISOString().replace(/:/g, '-')}-${digest}.sqlite`;
  publish(path.join(dir, name), bytes, tmp => verifySnapshot(SQL, { file: tmp, digest }, namespace(file), floor).db.close());
  return name;
}
