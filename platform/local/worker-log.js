// Never persist raw output. Worker libraries can put credentials, QR payloads,
// message text and arbitrary ANSI/control sequences on either stream. Project
// known diagnostics into fixed local text; unknown lines reveal no characters.
import fs from 'node:fs';
import path from 'node:path';
import { databaseReason } from '../../src/utils/dbErrors.js';
import { regularPath } from './files.js';

const causes = new Map(
  Object.entries({
    EADDRINUSE: 'Worker webhook port already in use.',
    EACCES: 'Access denied. Check the install and volume permissions.',
    EPERM: 'Operation not permitted. Check Windows permissions and file locks.',
    ENOSPC: 'Volume full. Free disk space before restarting.',
    EROFS: 'Volume is read-only.',
    EIO: 'Storage I/O failed. Preserve and inspect the volume.',
    DB_RECOVERY_REQUIRED: 'Database needs attention. Open the recovery card.',
    OWNER_CONFIRM_REQUIRED: 'Owner reply policy needs confirmation. Review Start answering.',
    baileys_missing: 'WhatsApp transport missing. Install optional dependencies.',
    ERR_MODULE_NOT_FOUND: 'Required module missing. Check the installation.',
    MODULE_NOT_FOUND: 'Required module missing. Check the installation.',
    cloud_not_configured: 'Cloud webhook credentials are not configured.',
    cloud_no_secret: 'Cloud webhook signing secret is not configured.',
    contained: 'Could not contain the worker. Check optional dependencies and Job Object permissions.',
    spawn: 'Could not launch the worker executable.',
    boot: 'Boot failed before the worker became ready. Run local doctor.',
  })
);
export const causeText = (code) => causes.get(code);
const lineRules = [
  [/another process is already using this WhatsApp session/i, 'Session lock held by another process.'],
  [/Session replaced by another WhatsApp/i, 'WhatsApp session was replaced.'],
  [/Logged out\./, 'WhatsApp logged this device out. Relink the device.'],
  [/Database (?:shutdown )?checkpoint failed/, 'Database checkpoint failed. Inspect the volume.'],
  [/Verified memory loaded/, 'Verified database opened.'],
  [/New memory created/, 'New database initialized.'],
  [/Bot is running in DRY RUN|DRY RUN/, 'Dry-run worker.'],
  [/Shutting down…/, 'Worker shutting down.'],
];
function redact(line) {
  // Keep the operation even for shutdown/autosave stderr (no failure IPC).
  // Reconstruct the entire line; never copy the suffix from the child.
  const db = /^Database (checkpoint|initialization) failed: ([a-z ]{1,32}) \(([A-Z0-9_]{1,32})\)\./.exec(line);
  if (db) {
    const reason = databaseReason({ phase: db[1], operation: db[2], code: db[3] });
    if (reason) return reason;
  }
  for (const [code, reason] of causes) if (code.length >= 5 && line.includes(code)) return reason;
  return lineRules.find(([re]) => re.test(line))?.[1] || '[private output omitted]';
}
export function captureTail(stream) {
  const lines = [];
  let partial = '',
    overflow = false;
  function finish() {
    if (partial || overflow) {
      lines.push(overflow ? '[private output omitted]' : redact(partial));
      if (lines.length > 8) lines.shift();
    }
    partial = '';
    overflow = false;
  }
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const parts = chunk.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (i) finish();
      if (!overflow && partial.length + parts[i].length <= 2048) partial += parts[i];
      else overflow = true;
    }
  });
  stream.once('end', finish);
  return lines;
}
export const logPath = '.local-control/worker.log';
export function recordExit(home, record, limit = 64 * 1024) {
  const file = regularPath(path.join(home, 'worker.log'));
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw Error('unsafe log');
  const line = JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n';
  if (st && st.size + Buffer.byteLength(line) > limit) fs.renameSync(file, regularPath(file + '.1'));
  fs.appendFileSync(file, line, { mode: 0o600 });
}
