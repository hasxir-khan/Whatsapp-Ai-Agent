// Read-only classification shared by doctor and guarded local startup. ENOENT
// is not evidence of a first run if a previous image, fence or incident remains.
import fs from 'node:fs';
import path from 'node:path';
import { regular } from './dbFiles.js';
import { snapshotDir } from './dbSnapshots.js';

export function databasePresence(file, prior = false) {
  const live = regular(file);
  if (live) return live.size ? 'present' : 'empty';
  if (prior) return 'missing';
  const dir = path.dirname(file),
    prefix = path.basename(file) + '.';
  if (fs.lstatSync(dir, { throwIfNoEntry: false }) && fs.readdirSync(dir).some((n) => n.startsWith(prefix)))
    return 'missing';
  for (const mirror of [false, true]) {
    const dest = snapshotDir(file, { mirror });
    if (dest && fs.lstatSync(dest, { throwIfNoEntry: false }) && fs.readdirSync(dest).length)
      return 'missing';
  }
  return 'new';
}
