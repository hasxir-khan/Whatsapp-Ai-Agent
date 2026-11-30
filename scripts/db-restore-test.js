#!/usr/bin/env node
// Restore drill, never a live installer. Only aggregates leave the process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import initSqlJs from 'sql.js';
import { config } from '../src/config/env.js';
import { applyExpiry, namespace, openImage, rowCounts } from '../src/utils/dbImages.js';
import { inside, publish } from '../src/utils/dbFiles.js';
import { expiryPolicy } from '../src/utils/dbPolicy.js';
import { recoveryFloor, retained, snapshotDir, snapshots, verifySnapshot } from '../src/utils/dbSnapshots.js';
import { restoreRecord, safetyState } from '../src/utils/tenantStore.js';

export async function restoreTest({ file = path.join(config.paths.data, 'assistant.db'), scratch, mirror = false, now = new Date() } = {}) {
  const at = now.toISOString(), tenant = namespace(file);
  let work, keep = false;
  try {
    const source = snapshots(file, { mirror })[0];
    if (!source || !retained(source, now)) throw new Error('No retained snapshot');
    const SQL = await initSqlJs(), floor = recoveryFloor(file, safetyState(file).floor);
    const base = path.resolve(scratch || os.tmpdir());
    if ([path.dirname(file), snapshotDir(file), snapshotDir(file, { mirror: true })].filter(Boolean).some(dir => inside(dir, base))) throw new Error('Unsafe scratch path');
    // Exclusive: never overwrite a directory or a file provided by an operator.
    if (scratch) { fs.mkdirSync(base, { mode: 0o700 }); work = base; }
    else work = fs.mkdtempSync(path.join(base, 'bot-restore-'));
    const { db } = verifySnapshot(SQL, source, tenant, floor);
    let counts, bytes;
    try {
      counts = rowCounts(db);
      applyExpiry(db, expiryPolicy(now)); // never reinstall expired bodies
      db.run('VACUUM');
      bytes = db.export();
    } finally { db.close(); }
    const restored = path.join(work, 'assistant.db');
    publish(restored, bytes);
    const check = openImage(SQL, fs.readFileSync(restored), { floor: recoveryFloor(file, safetyState(file).floor), tenant, snapshot: true });
    try {
      const actual = rowCounts(check);
      if (Object.keys(counts).some(k => counts[k] !== actual[k])) throw new Error('Restore count mismatch');
    } finally { check.close(); }
    const result = { at, result: 'passed', counts };
    publish(restoreRecord(file), JSON.stringify(result));
    keep = !!scratch;
    return result;
  } catch {
    const result = { at, result: 'failed' };
    if (fs.existsSync(path.dirname(file))) publish(restoreRecord(file), JSON.stringify(result));
    return result;
  } finally { if (work && !keep) fs.rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const mirror = args.includes('--offsite');
    const rest = args.filter(x => x !== '--offsite');
    if (rest.length && !(rest.length === 2 && rest[0] === '--scratch' && !rest[1].startsWith('-'))) throw new Error();
    const { result, counts } = await restoreTest({ mirror, scratch: rest[1] });
    if (result !== 'passed') throw new Error();
    console.log(`PASS: scratch integrity ok; contacts=${counts.contacts} messages=${counts.messages} leads=${counts.leads}`);
  } catch {
    console.error('FAIL: newest tenant snapshot not restored. Check tenant settings, privacy generation, permissions and scratch space.');
    process.exitCode = 1;
  }
}
