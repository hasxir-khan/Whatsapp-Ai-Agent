// Exceptions from fs/SQLite can contain paths, SQL or private data. Only these
// fields cross the worker IPC boundary; the controller validates them again.
import { constants } from 'node:os';

const advice = new Map(
  Object.entries({
    ENOSPC: 'Free space on the database volume before retrying.',
    EDQUOT: 'Free space or increase the storage quota.',
    EACCES: 'Give the worker account access to the database directory (on NTFS, check its ACL).',
    EPERM: 'Check the worker account permissions and whether another program has locked the file.',
    EBUSY: 'Close programs holding the database file, then retry.',
    EROFS: 'Use a writable database volume.',
    EIO: 'Preserve the database and check the storage device.',
    ENOENT: 'Check the configured directory and that its volume is mounted.',
    ENOTDIR: 'A database path component is not a directory. Check DATA_DIR.',
    EISDIR: 'A file was expected. Check the configured database path.',
    MODULE_NOT_FOUND: 'Install the required dependency (including koffi for guided Windows storage).',
    ENOTSUP: 'The volume does not support this operation. Use a compatible filesystem.',
    EINVAL: 'Check that the path and operation are supported on this volume.',
    DB_UNSAFE_PATH: 'Use a dedicated private directory and regular database files, not links.',
    DB_SAFETY_RECORD: 'Inspect the safety record before recovery; do not reset the database.',
    DB_BACKUP_PATH: 'Set the backup directory outside the live data directory.',
    DB_PRIVACY_FLOOR: 'Backup privacy records disagree; manual recovery is required.',
    DB_IMAGE_INVALID: 'Preserve the database and follow the recovery procedure.',
    ENOMEM: 'Make more memory available before retrying.',
  })
);
const knownReasons = new Map([
  ['A dedicated private database directory is required', 'DB_UNSAFE_PATH'],
  ['Unsafe database directory', 'DB_UNSAFE_PATH'],
  ['Unsafe database file', 'DB_UNSAFE_PATH'],
  ['Database safety record unreadable; inspect it before recovery', 'DB_SAFETY_RECORD'],
  ['Backup must be outside live data', 'DB_BACKUP_PATH'],
  ['Backup privacy records disagree; manual recovery required', 'DB_PRIVACY_FLOOR'],
  ['Insufficient memory to verify database', 'ENOMEM'],
]);
const syscalls = new Map(
  Object.entries({
    mkdir: 'create directory',
    open: 'open file',
    read: 'read file',
    write: 'write file',
    fsync: 'fsync file',
    rename: 'rename',
    unlink: 'remove file',
    close: 'close file',
    stat: 'inspect path',
    lstat: 'inspect path',
    scandir: 'list directory',
    access: 'check directory access',
    chmod: 'set permissions',
    fchmod: 'set permissions',
  })
);
const operations = new Set([
  ...syscalls.values(),
  'open directory',
  'fsync directory',
  'close directory',
  'load database',
  'publish image',
  'verify image',
  'export image',
]);
const phases = new Set(['initialization', 'checkpoint', 'preflight']);
const safeCode = (code) =>
  typeof code === 'string' &&
  (advice.has(code) ||
    Object.hasOwn(constants.errno, code) ||
    code === 'DB_ERROR' ||
    /^WIN32_[0-9]{1,10}$/.test(code));

export function databaseReason({ phase, operation, code }) {
  if (!phases.has(phase) || !operations.has(operation) || !safeCode(code)) return null;
  return `Database ${phase} failed: ${operation} (${code}). ${advice.get(code) || 'Run doctor memory and inspect the database volume.'}`;
}

// Mark ambiguous syscalls at the point of failure (notably fsync on an fd).
export function during(operation, fn) {
  try {
    return fn();
  } catch (err) {
    err.operation ??= operation;
    throw err;
  }
}
export function databaseFailure(err, phase) {
  if (databaseReason(err)) phase = err.phase; // keep the phase, never an untrusted message
  const operation = operations.has(err.operation)
    ? err.operation
    : syscalls.get(err.syscall) ||
      { initialization: 'load database', checkpoint: 'publish image', preflight: 'inspect path' }[phase];
  const code = safeCode(err.code) ? err.code : knownReasons.get(err.message) || 'DB_ERROR';
  const fields = { phase, operation, code };
  return Object.assign(new Error(databaseReason(fields)), fields);
}
