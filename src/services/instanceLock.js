// src/services/instanceLock.js
// One process per session folder.
//
// Two bot processes on the same WhatsApp login fight over the same keys: both
// write `creds.json`, both send, and WhatsApp sees a session that keeps changing
// underneath it. The symptom is exactly the one in the bug report — incoming
// works, outgoing does not, and the other phone says *Waiting for this message*.
//
// So: a small lock file next to the session, holding the PID that owns it. A
// second process refuses to start. A lock left by a crashed process is detected
// (the PID is gone) and taken over.
//
// **What this cannot do**, and why the README says the same thing: a lock file on
// a disk sees processes on that disk. Two containers with two copies of the
// session folder — or a rolling deploy where old and new overlap — will not see
// each other. The lock is a safety net, not a substitute for running one
// replica, stopping the old one before starting the new one, and keeping the
// sessions folder on a persistent volume.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config/env.js';

const LOCK = 'session.lock';

/** Is the lock on? `SESSION_LOCK=0` disables it (not recommended). */
export function lockEnabled() {
  const raw = process.env.SESSION_LOCK;
  if (raw === undefined || raw === '') return true;
  return !['0', 'false', 'off', 'no'].includes(String(raw).toLowerCase());
}

export function lockPath(dir = config.paths.sessions) {
  return path.join(dir, LOCK);
}

/** Is this PID running on this machine right now? */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to another user — still alive.
    return err?.code === 'EPERM';
  }
}

export function readLock(dir = config.paths.sessions) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath(dir), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Take the lock for this session folder.
 *
 * @returns {{ok:true, path:string, recovered?:boolean} | {ok:false, reason:string, holder:object|null, path:string}}
 */
export function acquireSessionLock({
  dir = config.paths.sessions,
  pid = process.pid,
  now = new Date(),
} = {}) {
  const file = lockPath(dir);
  if (!lockEnabled()) return { ok: true, path: file, skipped: true };
  const record = { pid: Number(pid), host: os.hostname(), startedAt: now.toISOString(), transport: config.transport };
  const claim = () => fs.writeFileSync(file, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  const busy = () => ({ ok: false, reason: 'in_use', holder: readLock(dir), path: file });
  const live = h => !h?.pid || h.host !== record.host || pidAlive(h.pid);
  try {
    fs.mkdirSync(dir, { recursive: true });
    try { claim(); return { ok: true, path: file }; }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    const old = readLock(dir);
    if (old?.pid === record.pid && old.host === record.host) return { ok: true, path: file };
    if (live(old)) return busy(); // includes a partially written file
    // Serialize stale recovery, then re-read. Never unlink a fresh contender's lock.
    const recovery = file + '.reclaim';
    try { fs.writeFileSync(recovery, String(pid), { flag: 'wx', mode: 0o600 }); }
    catch (err) { if (err.code === 'EEXIST') return busy(); throw err; }
    try {
      const current = readLock(dir);
      if (live(current)) return busy();
      fs.unlinkSync(file);
      try { claim(); } catch (err) { if (err.code === 'EEXIST') return busy(); throw err; }
      return { ok: true, path: file, recovered: true };
    } finally { fs.unlinkSync(recovery); }
  } catch (err) {
    return { ok: false, reason: `unwritable: ${err.code}`, holder: readLock(dir), path: file };
  }
}

/** Release only if we hold it: a crashed process releasing someone else's lock is worse than a stale file. */
export function releaseSessionLock({ dir = config.paths.sessions, pid = process.pid } = {}) {
  const existing = readLock(dir);
  if (!existing) return false;
  if (existing.host !== os.hostname() || Number(existing.pid) !== Number(pid)) return false;
  try {
    fs.rmSync(lockPath(dir), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** A refusal a human can act on, printed once before we exit. */
export function lockRefusalMessage(holder = {}, file = lockPath()) {
  holder ||= {};
  const since = holder.startedAt ? new Date(holder.startedAt).toLocaleString('en-GB') : 'unknown time';
  return [
    '🔒 Another process is already using this WhatsApp session.',
    `   pid ${holder.pid || '?'} on ${holder.host || 'this host'}, started ${since}`,
    `   Lock file: ${file}`,
    '',
    '   Two processes on one login fight over the same encryption keys, which is',
    '   what makes outgoing messages unreadable ("Waiting for this message").',
    '',
    '   • Is the bot already running?  pm2 list · systemctl status <service>',
    '   • Stop the other one, then start this one.',
    '   • Only if all workers are stopped and the lock is partial, delete the file above. Never delete credentials.',
    '   • Deliberately running two? You need two numbers, not one session.',
  ].join('\n');
}

export default {
  lockEnabled,
  lockPath,
  readLock,
  pidAlive,
  acquireSessionLock,
  releaseSessionLock,
  lockRefusalMessage,
};
