// Runs in an isolated thread with the pinned tenant's storage environment,
// not the controller's singleton DB. No bot boot, providers or network.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import initSqlJs from 'sql.js';
import {
  applyExpiry,
  GENERATION,
  generation,
  hash,
  namespace,
  openImage,
  scalar,
  setInternal,
} from '../../src/utils/dbImages.js';
import { privateDir, regular, publish, durableRename } from '../../src/utils/dbFiles.js';
import {
  backupFloor,
  recoveryFloor,
  retained,
  snapshotDir,
  snapshots,
  verifySnapshot,
  writeFloor,
} from '../../src/utils/dbSnapshots.js';
import { databasePresence } from '../../src/utils/dbPresence.js';
import { expiryPolicy } from '../../src/utils/dbPolicy.js';
import { recordSafety, safetyState } from '../../src/utils/tenantStore.js';
import { regularPath } from './files.js';

const reasons = {
  missing: 'The live database is missing but there is evidence of an earlier installation.',
  empty: 'The live database is zero bytes. It is not a new database.',
  corrupt: 'The live database failed integrity, schema or privacy verification.',
  blocked:
    'Cannot safely read the database, backup volume or safety records. Check paths, tenant, permissions and privacy records; no reset is available.',
};
const blocked = () => ({
  state: 'blocked',
  attention: true,
  reason: reasons.blocked,
  choices: [],
  fresh: false,
});
const changed = () => {
  throw Error('changed');
};
async function task({ l, request, cloud }) {
  const file = regularPath(path.join(l.data, 'assistant.db')),
    tenant = namespace(file, l.slug),
    prev = regularPath(file + '.prev');
  regularPath(file + '.safety.json');
  const state = safetyState(file);
  if (state.tenant && state.tenant !== tenant) return blocked();
  const prior =
    fs.existsSync(regularPath(path.join(l.home, 'db-seen'))) ||
    fs.existsSync(regularPath(path.join(l.sessions, 'creds.json')));
  const live = regular(file);
  const SQL = live?.size || request ? await initSqlJs() : null;
  let kind = live ? 'empty' : null,
    original = null;
  if (live?.size) {
    original = fs.readFileSync(file);
    try {
      const liveDb = openImage(SQL, original, {
        tenant,
        floor: state.initializedAt ? state.floor : recoveryFloor(file, state.floor),
      });
      let identity = 'unknown';
      try {
        if (cloud) {
          const pair = JSON.parse(
            scalar(liveDb, 'SELECT value FROM settings WHERE key=?', ['cloud_connected_phone']) || 'null'
          );
          if (pair?.number && pair.phoneId === cloud.phoneId)
            identity = pair.number === cloud.owner ? 'owner' : 'other';
        }
      } catch {
        /* unknown is not a matching account */
      } finally {
        liveDb.close();
      }
      if (request) changed();
      return { state: 'ready', attention: false, ...(cloud ? { identity } : {}) };
    } catch (e) {
      if (e.foreign) return blocked();
      if (e.code !== 'DB_IMAGE_INVALID') throw e;
      kind = 'corrupt';
    }
  }
  // A verified live DB doesn't require an available backup mount. But when
  // restoring, a missing configured mirror could hide the only privacy fence.
  for (const mirror of [false, true]) {
    const root = mirror ? process.env.DB_BACKUP_OFFSITE_DIR : process.env.DB_BACKUP_DIR;
    if (root) {
      const st = fs.statSync(regularPath(root), { throwIfNoEntry: false });
      if ((st && !st.isDirectory()) || (mirror && !st)) return blocked();
    }
    const dest = snapshotDir(file, { mirror });
    if (dest) regularPath(dest);
  }
  kind ||= databasePresence(file, prior);
  if (kind === 'new') return { state: kind, attention: false };
  const floors = new Set(
    [state.floor, backupFloor(file), backupFloor(file, { mirror: true })].filter(Boolean)
  );
  if (floors.size > 1) return blocked();
  const floor = [...floors][0] || null,
    options = { tenant, floor };
  const revision = hash(
    JSON.stringify([kind, live ? hash(original || Buffer.alloc(0)) : null, floor, tenant])
  );
  const sql = SQL || (await initSqlJs()),
    choices = [];
  let selected;
  function candidate(id, label, at, open) {
    let image;
    try {
      image = open();
    } catch {
      return;
    } // never offer a failed candidate
    try {
      choices.push({ id, label, at });
      if (request?.choice === id) selected = image.bytes;
    } finally {
      image.db.close();
    }
  }
  if (regular(prev)) {
    const bytes = fs.readFileSync(prev);
    candidate('previous-' + hash(bytes), 'Previous copy', null, () => ({
      db: openImage(sql, bytes, options),
      bytes,
    }));
  }
  for (const mirror of [false, true]) {
    for (const r of snapshots(file, { mirror }).filter((r) => retained(r))) {
      const source = mirror ? 'mirror' : 'backup';
      candidate(
        source + '-' + path.basename(r.file),
        mirror ? 'Off-site backup' : 'Local backup',
        new Date(r.at).toISOString(),
        () => verifySnapshot(sql, r, tenant, floor)
      );
    }
  }
  // A known erasure fence means a blank image would also lose opt-out /
  // suppression state. Never turn typed confirmation into a privacy bypass.
  const view = { state: kind, reason: reasons[kind], attention: true, revision, choices, fresh: !floor };
  if (!request) return view;
  const fresh = request.choice === 'fresh';
  if (
    request.revision !== revision ||
    (fresh ? request.confirm !== 'START FRESH' || !view.fresh : !selected || request.confirm !== 'RESTORE')
  )
    changed();
  let image;
  if (fresh) image = (await import('../../src/utils/db.js')).blankDatabase(sql);
  else image = openImage(sql, selected, options);
  let bytes, nextFloor;
  try {
    image.run('PRAGMA secure_delete=ON');
    nextFloor = fresh ? randomUUID() : generation(image);
    if (fresh) setInternal(image, GENERATION, nextFloor);
    else applyExpiry(image, expiryPolicy());
    image.run('VACUUM');
    bytes = image.export();
  } finally {
    image.close();
  }
  const id = randomUUID(),
    at = new Date().toISOString();
  privateDir(l.data);
  // Stage + fsync + re-open BEFORE moving the original. Hold the same lock as
  // the real worker until the live image and safety records have been published.
  publish(file, bytes, (tmp) => {
    openImage(sql, fs.readFileSync(tmp), { tenant, floor: nextFloor }).close();
    if (
      live
        ? !regular(file) || hash(fs.readFileSync(file)) !== hash(original || Buffer.alloc(0))
        : regular(file)
    )
      changed();
    if (live) durableRename(file, file + '.quarantine-' + id);
    if (fresh || nextFloor !== floor) {
      recordSafety(file, { floor: nextFloor });
      writeFloor(file, nextFloor);
      if (process.env.DB_BACKUP_OFFSITE_DIR) writeFloor(file, nextFloor, { mirror: true });
    }
  });
  const source = fresh ? 'owner-fresh' : request.choice.startsWith('previous-') ? 'previous' : 'backup';
  recordSafety(file, {
    tenant,
    initializedAt: state.initializedAt || at,
    floor: nextFloor,
    recovery: { id, at, source, quarantined: !!live },
    integrity: { at, source, result: 'passed' },
  });
  return { state: 'ready', attention: false };
}
try {
  parentPort.postMessage(await task(workerData));
} catch (e) {
  parentPort.postMessage(e.message === 'changed' ? { changed: true } : blocked());
}
