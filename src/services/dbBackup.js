// Only the bot's existing writer schedules checkpoints. A backup reader opens
// an immutable published inode: writes that race the read are wholly before or
// wholly after it. It never calls initDB or writes its copy back to the writer.
import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { dbFile, saveDB } from '../utils/db.js';
import { backupBytes, hash, namespace, openImage } from '../utils/dbImages.js';
import { expiryPolicy } from '../utils/dbPolicy.js';
import { recordSafety, safetyState } from '../utils/tenantStore.js';
import { privateSnapshot } from '../utils/windowsDbFiles.js';
import { physical } from '../utils/dbFiles.js';
import { pruneSnapshots, snapshotDir, writeFloor, writeSnapshot } from '../utils/dbSnapshots.js';

export function verifiedFile(file, state) {
  const good = state.lastGood;
  if (!good || good.floor !== (state.floor || null) || !/^[\d:TZ.-]+-[0-9a-f]{64}\.sqlite$/.test(good.name)) return false;
  try {
    const image = path.join(snapshotDir(file), good.name), st = fs.lstatSync(image);
    return st.size === good.bytes && st.ctimeMs === good.ctimeMs && privateSnapshot(image, st);
  } catch { return false; }
}

async function capture(now, force) {
  const file = dbFile(), at = now.toISOString();
  const state = safetyState(file), floor = state.floor || null;
  let mirror = null;
  try {
    pruneSnapshots(file, now);
    const policy = expiryPolicy(now);
    const current = verifiedFile(file, state) && state.lastGood.at.slice(0, 10) === at.slice(0, 10)
      && state.policy?.days === policy.days && state.policy?.retryHours === policy.retryHours;
    const hasMirror = !!process.env.DB_BACKUP_OFFSITE_DIR;
    if (!force && current && (!hasMirror || state.attempt?.mirror === 'passed')) return { ok: true, skipped: true };
    const SQL = await initSqlJs();
    let bytes, name, capturedAt = now;
    const checkFloor = () => {
      if ((safetyState(file).floor || null) !== floor) throw new Error('Superseded checkpoint');
    };
    if (!force && current) {
      // Retry an unavailable mirror, not one more whole local snapshot per hour.
      name = state.lastGood.name;
      bytes = await fs.promises.readFile(path.join(snapshotDir(file), name));
      if (!name.endsWith(`-${hash(bytes)}.sqlite`)) throw new Error('Changed snapshot');
      capturedAt = new Date(state.lastGood.at);
    } else {
      saveDB();
      const image = await fs.promises.readFile(file);
      const copy = openImage(SQL, image, { tenant: namespace(file), floor });
      try { bytes = backupBytes(copy, namespace(file), policy); } finally { copy.close(); }
      // A forget can run during readFile. No await between the generation
      // check and atomic publication. Never publish an obsolete generation.
      checkFloor();
      writeFloor(file, floor);
      name = writeSnapshot(SQL, file, bytes, { now, floor });
      const { ctimeMs } = fs.statSync(path.join(snapshotDir(file), name));
      recordSafety(file, { lastGood: { at, name, bytes: bytes.length, ctimeMs, floor }, attempt: { at, result: 'passed' },
        policy: { days: policy.days, retryHours: policy.retryHours } });
    }
    if (hasMirror) {
      checkFloor();
      mirror = 'failed';
      const options = { mirror: true };
      if (physical(snapshotDir(file)) === physical(snapshotDir(file, options))) throw new Error('Off-host folder overlaps local backups');
      pruneSnapshots(file, now, options);
      writeFloor(file, floor, options);
      writeSnapshot(SQL, file, bytes, { now: capturedAt, floor, ...options });
      mirror = 'passed';
      recordSafety(file, { attempt: { at, result: 'passed', mirror } });
    }
    return { ok: true, name, mirror };
  } catch {
    recordSafety(file, { attempt: { at, result: mirror ? 'passed' : 'failed', mirror } });
    console.warn(mirror ? 'Database off-host copy failed; retry scheduled' : 'Database snapshot failed; retry scheduled');
    return { ok: false, mirror };
  }
}

let inFlight, timer;
export function takeSnapshot({ now = new Date(), force = false } = {}) {
  return inFlight ||= capture(now, force).finally(() => { inFlight = null; });
}
export function startDailySnapshots() {
  if (timer) return;
  const tick = () => takeSnapshot().catch(() => console.error('Database backup status unavailable'));
  tick(); // do not wait a day or for a WhatsApp connection
  timer = setInterval(tick, 3_600_000);
  timer.unref();
}
