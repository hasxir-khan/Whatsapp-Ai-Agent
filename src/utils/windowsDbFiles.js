// NTFS has neither POSIX directory fsync nor meaningful 0600 mode bits. Limit
// the write-through rename to the opted-in local worker / recovery thread;
// every Windows snapshot must pass the same ACL check.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url);
export const nativeLocalDb = () => process.platform === 'win32' && process.env.LOCAL_CONTROL_WORKER === '1';
let dll, lastError, move, space, openDir, closeDir;
const kernel = () => (dll ||= require('koffi').load('kernel32.dll'));
const bindError = () => (lastError ||= kernel().func('uint32_t __stdcall GetLastError()'));
// Capture the OS result immediately, before doing other I/O. Unmapped
// Win32 codes stay numeric rather than being misreported as a full disk.
function nativeError() {
  const n = lastError();
  const code =
    {
      2: 'ENOENT',
      3: 'ENOENT',
      5: 'EACCES',
      19: 'EROFS',
      32: 'EBUSY',
      33: 'EBUSY',
      39: 'ENOSPC',
      112: 'ENOSPC',
    }[n] || `WIN32_${n}`;
  return Object.assign(Error('Windows storage operation failed'), { code });
}
export function moveThrough(from, to) {
  move ||= kernel().func('int __stdcall MoveFileExW(str16, str16, uint32_t)');
  bindError();
  if (!move(from, to, 0x1 | 0x8)) throw nativeError();
}
// Both probes are read-only. In particular, fs.accessSync on Windows does
// not test the DACL. Ask for create rights WITHOUT creating a probe file.
export function checkCreateRights(dir, missingParents) {
  openDir ||= kernel().func(
    'intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)'
  );
  closeDir ||= kernel().func('int __stdcall CloseHandle(intptr_t)');
  bindError();
  // FILE_ADD_SUBDIRECTORY / FILE_ADD_FILE, share all, OPEN_EXISTING, BACKUP_SEMANTICS.
  const handle = openDir(dir, missingParents ? 4 : 2, 7, null, 3, 0x02000000, null);
  if (Number(handle) === -1) throw nativeError();
  if (!closeDir(handle)) throw nativeError();
}
export function windowsDiskStats(dir) {
  space ||= kernel().func('int __stdcall GetDiskFreeSpaceExW(str16, void *, void *, void *)');
  const available = Buffer.alloc(8),
    total = Buffer.alloc(8);
  bindError();
  if (!space(dir, available, total, null)) throw nativeError();
  return { bsize: 1, blocks: total.readBigUInt64LE(), bavail: available.readBigUInt64LE() };
}
// Check the effective file's allow entries, including inherited entries. No
// path interpolation, user names, ACL edits or permissive POSIX-mode fallback.
export function privateSnapshot(file, st) {
  if (!st?.isFile()) return false;
  if (process.platform !== 'win32') return (st.mode & 0o777) === 0o600;
  const cmd = `$ErrorActionPreference='Stop'; $acl=Get-Acl -LiteralPath $env:WA_CHECK_PATH; $sid=[System.Security.Principal.SecurityIdentifier]; $ok=@([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544'); if ($acl.GetOwner($sid).Value -notin $ok) {exit 1}; foreach ($r in $acl.GetAccessRules($true,$true,$sid)) {if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -notin $ok) {exit 1}}; exit 0`;
  return (
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      windowsHide: true,
      timeout: 5000,
      stdio: 'ignore',
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, WA_CHECK_PATH: file },
    }).status === 0
  );
}
