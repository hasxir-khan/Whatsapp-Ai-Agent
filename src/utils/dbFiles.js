// Files owned by one tenant worker. Never truncate a published image, follow a
// symlink to chmod its target, or rely on the daemon's umask for confidentiality.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { nativeLocalDb, moveThrough } from './windowsDbFiles.js';
import { during } from './dbErrors.js';
import { randomUUID } from 'node:crypto';

export function dedicatedDirectory(dir) {
  dir = path.resolve(dir);
  if ([path.parse(dir).root, os.homedir(), os.tmpdir(), process.cwd()].includes(dir)) {
    throw new Error('A dedicated private database directory is required');
  }
  return dir;
}

export function privateDir(dir) {
  dir = dedicatedDirectory(dir);
  const firstNew = during('create directory', () => fs.mkdirSync(dir, { recursive: true, mode: 0o700 }));
  if (firstNew && process.platform !== 'win32') {
    // Persist newly created directory entries all the way to the existing root.
    for (let d = dir; ; d = path.dirname(d)) {
      syncDir(path.dirname(d));
      if (d === firstNew) break;
    }
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error('Unsafe database directory');
  if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}

export function regular(file, { tighten = false } = {}) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new Error('Unsafe database file');
  if (tighten && process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  return st;
}

const unsupportedDirSync = new Set(['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP']);
export function syncDir(dir) {
  // This concession applies ONLY to opening/flushing a directory, never
  // to the regular temp file, close, mkdir or replacement of the live name.
  if (process.platform === 'win32') return;
  let fd;
  try {
    fd = during('open directory', () => fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY));
    during('fsync directory', () => fs.fsyncSync(fd));
  } catch (err) {
    if (!unsupportedDirSync.has(err.code)) throw err;
  } finally {
    if (fd !== undefined) during('close directory', () => fs.closeSync(fd));
  }
}

export function durableRename(from, to) {
  during('rename', () => nativeLocalDb() ? moveThrough(from, to) : fs.renameSync(from, to));
  syncDir(path.dirname(to));
}

// The optional check opens the actual completed temporary file, not the buffer
// we hoped we wrote. Until both it and fsync succeed readers see the old name.
export function publish(file, bytes, check) {
  const tmp = `${file}.partial-${randomUUID()}`;
  const fd = during('open file', () => fs.openSync(tmp, 'wx', 0o600));
  try {
    try {
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
      during('write file', () => fs.writeFileSync(fd, bytes));
      during('fsync file', () => fs.fsyncSync(fd));
    } finally { fs.closeSync(fd); }
    if (check) during('verify image', () => check(tmp));
    durableRename(tmp, file);
  } catch (err) {
    // A Windows lock can deny both rename and unlink. Keep the *publish*
    // failure; the existing private-partial sweep handles leftover temps.
    try { fs.rmSync(tmp, { force: true }); } catch { /* still private */ }
    throw err;
  }
}

export function readJson(file) {
  if (!regular(file)) return {};
  const bytes = fs.readFileSync(file, 'utf8'); // an I/O error is not malformed JSON
  try {
    const value = JSON.parse(bytes);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new Error('Database safety record unreadable; inspect it before recovery'); }
}

// Single writer; the external, read-only restore drill owns a different record.
export function patchRecord(file, patch) {
  publish(file, JSON.stringify({ ...readJson(file), ...patch }));
}

// Stop at the volume root, including an unavailable drive or UNC share.
export function existingDirectory(dir) {
  for (let p = path.resolve(dir); ; p = path.dirname(p)) {
    const st = fs.statSync(p, { throwIfNoEntry: false });
    if (st?.isDirectory()) return p;
    if (st) throw Object.assign(Error('Not a directory'), { code: 'ENOTDIR' });
    if (path.dirname(p) === p) throw Object.assign(Error('Volume unavailable'), { code: 'ENOENT' });
  }
}
// Resolve even a not-yet-created child through existing ancestor symlinks.
export function physical(p) {
  p = path.resolve(p);
  if (fs.lstatSync(p, { throwIfNoEntry: false })) return fs.realpathSync(p);
  const parent = path.dirname(p);
  if (parent === p) throw Object.assign(Error('Volume unavailable'), { code: 'ENOENT' });
  return path.join(physical(parent), path.basename(p));
}
export function inside(parent, child) {
  const rel = path.relative(physical(parent), physical(child));
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}
