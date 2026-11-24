import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { namespace, openImage } from './dbImages.js';
import { patchRecord, privateDir, publish, readJson, regular, syncDir } from './dbFiles.js';
import { databasePresence } from './dbPresence.js';
import { expiryPolicy } from './dbPolicy.js';
import { recoveryFloor, retained, snapshots, verifySnapshot } from './dbSnapshots.js';

export const recordFile = file => `${file}.safety.json`;
export const restoreRecord = file => `${file}.restore-test.json`;
export const safetyState = file => readJson(recordFile(file));
export const recordSafety = (file, patch) => patchRecord(recordFile(file), patch);
export const quarantineFiles = file => fs.existsSync(path.dirname(file)) ? fs.readdirSync(path.dirname(file)).filter(n => n.startsWith(`${path.basename(file)}.quarantine-`)) : [];

export class TenantStore {
  constructor(file, SQL) {
    this.file = file;
    this.SQL = SQL;
    this.previous = `${file}.prev`;
  }

  load() {
    const { file, SQL } = this, dir = privateDir(path.dirname(file));
    const now = new Date().toISOString();
    const state = safetyState(file);
    // The controller also checks before forking, but only THIS check runs under
    // the worker's session lock. A file can disappear/change between the two.
    const guided = process.env.LOCAL_CONTROL_WORKER === '1';
    const refuse = () => { throw Object.assign(Error('Database needs owner-authorized recovery.'), { code: 'DB_RECOVERY_REQUIRED' }); };
    if (guided) {
      const prior = fs.existsSync(path.resolve('.local-control', 'db-seen')) || fs.existsSync(path.join(process.env.SESSION_FOLDER, 'creds.json'));
      if ((state.tenant && state.tenant !== namespace(file)) || ['missing','empty'].includes(databasePresence(file, prior))) refuse();
    }
    this.floor = state.initializedAt ? state.floor || null : recoveryFloor(file, state.floor);
    this.baseline = state.baseline;
    for (const name of [recordFile(file), restoreRecord(file), this.previous]) regular(name, { tighten: true });
    if (!guided) this.cleanPartials();
    const options = { floor: this.floor, tenant: namespace(file) };
    let recovery = state.recovery;
    const existed = regular(file, { tighten: true });
    if (existed) {
      const bytes = fs.readFileSync(file); // I/O errors are not corruption
      try {
        const db = openImage(SQL, bytes, options);
        if (regular(this.previous)) {
          try { openImage(SQL, fs.readFileSync(this.previous), options).close(); this.keepPrevious = true; }
          catch (err) { if (err.code !== 'DB_IMAGE_INVALID') { db.close(); throw err; } }
        }
        if (guided) this.cleanPartials(); // only after proving the live image
        this.lastGood = bytes;
        this.source = 'live';
        return db;
      } catch (err) {
        if (err.code !== 'DB_IMAGE_INVALID') throw err;
      }
      if (guided) refuse();
      const id = randomUUID();
      recovery = { id, at: now, source: 'none', quarantined: true };
      recordSafety(file, { recovery, integrity: { at: now, result: 'failed' } });
      fs.renameSync(file, `${file}.quarantine-${id}`);
      syncDir(dir);
    }

    // Do not require a mounted backup volume to open a verified live image.
    // For disaster recovery, consult the replicated erasure fence as well.
    this.floor = recoveryFloor(file, this.floor);
    options.floor = this.floor;
    if (!existed && state.integrity?.result === 'passed') recovery = null; // a new loss, not an old acknowledged incident
    if (guided) {
      if (this.floor || existed || Object.keys(state).length || databasePresence(file) !== 'new') refuse();
      this.source = 'new';
      return new SQL.Database(); // no path from a local start to an automatic restore
    }
    const adopt = (db, bytes, source) => {
      this.lastGood = bytes;
      this.source = source;
      recordSafety(file, { recovery: { ...recovery, id: recovery?.id || randomUUID(), at: recovery?.at || now, source } });
      console.warn(`Database recovery: verified ${source} image selected`);
      return db;
    };
    if (regular(this.previous)) {
      const bytes = fs.readFileSync(this.previous);
      let db;
      try { db = openImage(SQL, bytes, options); } catch (err) { if (err.code !== 'DB_IMAGE_INVALID') throw err; }
      if (db) return adopt(db, bytes, 'previous');
    }
    let inaccessible = false;
    const candidates = [false, true].flatMap(mirror => {
      try { return snapshots(file, { mirror }); } catch { inaccessible = true; return []; }
    }).sort((a, b) => b.at - a.at);
    for (const candidate of candidates) {
      if (!retained(candidate)) continue;
      let image;
      try { image = verifySnapshot(SQL, candidate, options.tenant, this.floor); } catch { continue; }
      return adopt(image.db, image.bytes, 'backup');
    }
    if (inaccessible || this.floor || existed || Object.keys(state).length || regular(this.previous) || candidates.length || quarantineFiles(file).length) {
      recordSafety(file, { integrity: { at: now, result: 'failed' }, recovery: recovery || { id: randomUUID(), at: now, source: 'none' } });
      throw Object.assign(new Error('Database recovery required: no eligible verified image. Live data was not reset.'), { code: 'DB_RECOVERY_REQUIRED' });
    }
    this.source = 'new';
    return new SQL.Database();
  }

  // Called only by the single writer. An interrupted publish has at most a
  // private partial file; never guess that it is a newer committed version.
  cleanPartials() {
    const dir = path.dirname(this.file), base = path.basename(this.file);
    for (const name of fs.readdirSync(dir)) {
      if ([`${base}.partial-`, `${base}.prev.partial-`, `${base}.safety.json.partial-`].some(prefix => name.startsWith(prefix)) || name === `${base}.tmp`) {
        if (regular(path.join(dir, name))) fs.unlinkSync(path.join(dir, name));
      }
    }
    const exports = path.join(dir, 'exports');
    if (fs.existsSync(exports)) {
      privateDir(exports);
      for (const name of fs.readdirSync(exports).filter(n => /^export-[\dTZ-]+\.json$/.test(n))) regular(path.join(exports, name), { tighten: true });
    }
  }

  save(bytes, { initial = false, erasure } = {}) {
    // Previous bytes came from the verified loader or our successfully committed
    // in-memory SQLite image, not from a possibly tampered-with live filename.
    const before = this.lastGood?.length ?? bytes.length;
    if (erasure) {
      // Install a clean fallback BEFORE advancing the privacy floor. Even a kill
      // between advancing it and publishing live has an eligible recovery path.
      publish(this.previous, bytes);
      this.lastGood = bytes;
      recordSafety(this.file, { floor: erasure });
      this.floor = erasure;
    } else if (!initial || !this.keepPrevious) {
      publish(this.previous, this.lastGood || bytes);
    }
    publish(this.file, bytes);
    this.lastGood = bytes;
    const at = new Date().toISOString(), day = at.slice(0, 10);
    const patch = {};
    if (this.baseline?.day !== day) patch.baseline = { day, bytes: before };
    if (initial) {
      const state = safetyState(this.file);
      patch.initializedAt = state.initializedAt || at;
      patch.tenant = namespace(this.file);
      const { days, retryHours } = expiryPolicy();
      patch.policy = { days, retryHours };
      patch.floor = this.floor;
      if (state.recovery?.source === 'none' && this.source === 'live') {
        patch.recovery = { ...state.recovery, source: 'live' }; // operator installed a verified scratch copy
      }
      patch.integrity = { at, result: 'passed', source: this.source };
    }
    if (Object.keys(patch).length) {
      recordSafety(this.file, patch);
      if (patch.baseline) this.baseline = patch.baseline;
    }
  }
}
