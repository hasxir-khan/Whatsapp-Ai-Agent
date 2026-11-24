// Files owned by one tenant worker. Never truncate a published image, follow a
// symlink to chmod its target, or rely on the daemon's umask for confidentiality.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { nativeLocalDb, moveThrough } from './windowsDbFiles.js';
import { randomUUID } from 'node:crypto';

export function privateDir(dir) {
  dir = path.resolve(dir);
  if ([path.parse(dir).root, os.homedir(), os.tmpdir(), process.cwd()].includes(dir)) {
    throw new Error('A dedicated private database directory is required');
  }
  const firstNew = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (firstNew) {
    // Persist newly created directory entries all the way to the existing root.
    for (let d = dir; ; d = path.dirname(d)) {
      syncDir(path.dirname(d));
      if (d === firstNew) break;
    }
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error('Unsafe database directory');
  if (!nativeLocalDb() && (st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}

export function regular(file, { tighten = false } = {}) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new Error('Unsafe database file');
  if (tighten && !nativeLocalDb() && (st.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  return st;
}

export function syncDir(dir) {
  if (nativeLocalDb()) return; // published names use MoveFileExW(WRITE_THROUGH) instead
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function durableRename(from, to) {
  if (nativeLocalDb()) return moveThrough(from, to);
  fs.renameSync(from, to);
  syncDir(path.dirname(to));
}

// The optional check opens the actual completed temporary file, not the buffer
// we hoped we wrote. Until both it and fsync succeed readers see the old name.
export function publish(file, bytes, check) {
  const tmp = `${file}.partial-${randomUUID()}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      if (!nativeLocalDb()) fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    check?.(tmp);
    durableRename(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function readJson(file) {
  if (!regular(file)) return {};
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new Error('Database safety record unreadable; inspect it before recovery'); }
}

// Single writer; the external, read-only restore drill owns a different record.
export function patchRecord(file, patch) {
  publish(file, JSON.stringify({ ...readJson(file), ...patch }));
}

// Resolve even a not-yet-created child through existing ancestor symlinks.
export function physical(p) {
  p = path.resolve(p);
  return fs.lstatSync(p, { throwIfNoEntry: false }) ? fs.realpathSync(p) : path.join(physical(path.dirname(p)), path.basename(p));
}
export function inside(parent, child) {
  const rel = path.relative(physical(parent), physical(child));
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}
