// Local-only paths. A registration is NOT a tenantDir: no generic tenant
// provisioner, expiry job, account deletion or recursive rm can reach it.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import {
  acquireSessionLock,
  releaseSessionLock,
  pidAlive,
  readLock,
  lockPath,
  lockEnabled,
} from '../../src/services/instanceLock.js';
import { validSlug } from '../../src/services/validation.js';

export class LocalError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
export function need(ok, message, status) {
  if (!ok) throw new LocalError(message, status);
}
export const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
export const digest = (b) => (b === null ? null : createHash('sha256').update(b).digest('hex'));
const inside = (base, file) => {
  const rel = path.relative(base, file);
  return !rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
};
export function regularPath(file) {
  // Check ancestors too (including a Windows junction replaced after adoption).
  for (let p = path.resolve(file); ; p = path.dirname(p)) {
    const s = fs.lstatSync(p, { throwIfNoEntry: false });
    need(!s || !s.isSymbolicLink(), 'Local control will not follow a symbolic link or junction.', 409);
    if (path.dirname(p) === p) break;
  }
  return file;
}
export function bytes(file) {
  regularPath(file);
  try {
    return fs.readFileSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
export function json(file, fallback = null) {
  const b = bytes(file);
  if (b === null) return fallback;
  try {
    return JSON.parse(b.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new LocalError(
      'Invalid JSON. Check the private configuration on disk; nothing was overwritten.',
      409
    );
  }
}
export const encoded = (obj) => Buffer.from(JSON.stringify(obj, null, 2) + '\n');
export function privateDir(dir) {
  regularPath(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32')
    need(!(fs.statSync(dir).mode & 0o077), 'Local control directory must be private (0700).', 409);
}
export function exclusive(file, b) {
  regularPath(file);
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, b);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
export function atomic(file, b) {
  regularPath(file);
  const tmp = path.join(path.dirname(file), `.partial-${randomUUID()}`);
  exclusive(tmp, b);
  try {
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
export function resolvedLayout(root, env, native = path) {
  const at = (v) => native.resolve(root, v);
  return {
    root: at('.'),
    config: at(env.CONFIG_DIR || 'config'),
    envFile: at(env.ENV_FILE || '.env'),
    sessions: at(env.SESSION_FOLDER || 'sessions'),
    data: at(env.DATA_DIR || 'data'),
    tmp: at(env.TMP_DIR || 'tmp'),
    home: at('.local-control'),
    slug: String(env.TENANT || 'default').trim(),
  };
}
export function layoutFor(root = process.cwd(), env = process.env) {
  const layout = resolvedLayout(root, env);
  need(
    validSlug(layout.slug) &&
      !env.PLATFORM_TENANT_TOKEN &&
      !env.TENANT_WORKER_MODE &&
      env.TENANT_BILLING !== '1',
    'Use local control only for an unmanaged installation.',
    409
  );
  const dirs = [layout.config, layout.sessions, layout.data, layout.tmp, layout.home];
  const fleet = path.resolve(root, env.TENANTS_DIR || 'tenants');
  need(
    !fs.existsSync(path.join(layout.root, 'tenant.json')) &&
      ![...dirs, layout.envFile].some((p) => inside(fleet, p)),
    'A fleet tenant must stay under its existing supervisor. Adopt only the standalone install.',
    409
  );
  for (const [i, dir] of dirs.entries()) {
    regularPath(dir);
    need(
      !inside(dir, layout.root) && !dirs.slice(i + 1).some((other) => inside(dir, other) || inside(other, dir)),
      'Config, sessions, data, temp and local control must be distinct directories.',
      409
    );
  }
  regularPath(layout.envFile);
  need(
    ![layout.sessions, layout.data, layout.tmp, layout.home].some((dir) => inside(dir, layout.envFile)) &&
      !['owner.json', 'owner.local.json'].some((n) => path.join(layout.config, n) === layout.envFile),
    'Choose a dedicated dotenv file, not a profile, session, data or control file.',
    409
  );
  return layout;
}
export function sessionBusy(l, ownPid = null) {
  if (!fs.existsSync(regularPath(lockPath(l.sessions)))) return false;
  const holder = readLock(l.sessions);
  return (
    !Number.isInteger(holder?.pid) ||
    holder.pid <= 0 ||
    holder.host !== os.hostname() ||
    (holder.pid !== ownPid && pidAlive(holder.pid))
  );
}
const held = new Set();
export function controlLock(l) {
  privateDir(l.home);
  need(lockEnabled(), 'Enable SESSION_LOCK before using local control.', 409);
  const dir = path.join(l.home, 'runtime');
  privateDir(dir);
  need(
    !held.has(dir) && acquireSessionLock({ dir }).ok,
    'Another controller owns this installation. Stop it first.',
    409
  );
  held.add(dir);
  return () => {
    if (held.delete(dir)) releaseSessionLock({ dir });
  };
}
const regFile = (l) => path.join(l.home, 'adoption.json');
const names = ['owner.json', 'owner.local.json'];
const profileFile = (l, name) => {
  need(names.includes(name), 'Invalid profile target.');
  return path.join(l.config, name);
};
function backup(l, b, prefix) {
  if (b === null) return { file: null, sha: null };
  const dir = path.join(l.home, 'backups');
  privateDir(dir);
  const file = `${prefix}-${stamp()}-${randomUUID()}.json`;
  exclusive(path.join(dir, file), b);
  return { file, sha: digest(b) };
}
function restore(l, name, record) {
  const file = profileFile(l, name);
  if (!record.file) {
    need(record.sha === null, 'Invalid backup.', 409);
    fs.rmSync(regularPath(file), { force: true });
    return;
  }
  need(/^(?:adopt|edit)-[\w-]+\.json$/.test(record.file), 'Invalid backup name.', 409);
  const b = bytes(path.join(l.home, 'backups', record.file));
  need(b !== null && digest(b) === record.sha, 'Profile backup failed verification; nothing restored.', 409);
  atomic(file, b);
}
export function registration(l) {
  const r = json(regFile(l));
  if (r)
    need(
      r.version === 1 && JSON.stringify(r.layout) === JSON.stringify(l),
      'Installation paths changed. Use the original paths and roll back before adopting another layout.',
      409
    );
  return r;
}
export function adopt(l) {
  const old = registration(l);
  if (old) return old;
  need(!sessionBusy(l), 'Session already in use. Stop the existing bot before adoption.', 409);
  privateDir(l.home);
  const original = Object.fromEntries(names.map((n) => [n, backup(l, bytes(profileFile(l, n)), 'adopt')]));
  const r = { version: 1, layout: l, adoptedAt: new Date().toISOString(), original, undo: null };
  atomic(regFile(l), encoded(r));
  return r;
}
// Journal first. A crash between the journal and rename leaves either complete
// before or complete after bytes; undo/rollback compare the hash before acting.
export function saveProfile(l, name, b, before) {
  const r = registration(l),
    file = profileFile(l, name);
  need(r && digest(bytes(file)) === digest(before), 'Profile changed. Reload before saving.', 409);
  fs.mkdirSync(l.config, { recursive: true, mode: 0o700 });
  const prior = backup(l, before, 'edit');
  if (prior.sha !== (r.heads && Object.hasOwn(r.heads, name) ? r.heads[name] : r.original[name].sha))
    r.externalEdit = true;
  r.undo = { name, before: prior, after: digest(b) };
  r.heads = { ...r.heads, [name]: digest(b) };
  atomic(regFile(l), encoded(r));
  atomic(file, b);
}
export function undo(l) {
  const r = registration(l),
    change = r?.undo;
  need(change, 'No local edit to undo.', 409);
  const current = digest(bytes(profileFile(l, change.name)));
  need(
    [change.after, change.before.sha].includes(current),
    'Profile changed outside local control. Undo refused.',
    409
  );
  if (current !== change.before.sha) restore(l, change.name, change.before);
  r.heads[change.name] = change.before.sha;
  r.undo = null;
  atomic(regFile(l), encoded(r));
}
export function rollback(l) {
  const r = registration(l);
  if (!r) return;
  need(!sessionBusy(l), 'Stop the worker before rollback.', 409);
  const edits = names.filter((n) => digest(bytes(profileFile(l, n))) !== r.original[n].sha);
  need(
    !edits.length || !r.externalEdit,
    'Preserving intervening edits. Reconcile the private adoption backup manually.',
    409
  );
  for (const n of edits) {
    const current = digest(bytes(profileFile(l, n)));
    need(
      Object.hasOwn(r.heads || {}, n) &&
        (current === r.heads[n] || (r.undo?.name === n && current === r.undo.before.sha)),
      'Unrecognized profile edit. Rollback refused; keep the private backup and reconcile manually.',
      409
    );
    const { file, sha } = r.original[n];
    if (file)
      need(
        /^adopt-[\w-]+\.json$/.test(file) && digest(bytes(path.join(l.home, 'backups', file))) === sha,
        'Original backup failed verification.',
        409
      );
  }
  for (const n of edits) restore(l, n, r.original[n]);
  fs.unlinkSync(regFile(l)); // Never delete a directory, sessions, data or keys.
}
