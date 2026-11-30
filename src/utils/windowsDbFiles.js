// NTFS has neither POSIX directory fsync nor meaningful 0600 mode bits. Limit
// this path to the opted-in native Windows local worker / recovery thread.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url);
export const nativeLocalDb = () => process.platform === 'win32' && process.env.LOCAL_CONTROL_WORKER === '1';
let move;
export function moveThrough(from, to) {
  move ||= require('koffi').load('kernel32.dll').func('int __stdcall MoveFileExW(str16, str16, uint32_t)');
  if (!move(from, to, 0x1 | 0x8))
    throw Object.assign(Error('Write-through database rename failed'), { code: 'EIO' });
}
// Check the effective file's allow entries, including inherited entries. No
// path interpolation, user names, ACL edits or permissive POSIX-mode fallback.
export function privateSnapshot(file, st) {
  if (!st?.isFile()) return false;
  if (!nativeLocalDb()) return (st.mode & 0o777) === 0o600;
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
