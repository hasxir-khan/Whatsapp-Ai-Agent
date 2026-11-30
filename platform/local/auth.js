import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { cookieLine, cookieName } from '../legal/cookies.js';
import { cookies } from '../session.js';
import { safeEqual } from '../../src/services/adminPanel.js';
import { passwordProblem, hashPassword, verifyPassword, keySecretProblem } from '../crypto.js';
import { atomic, bytes, need, regularPath } from './files.js';
const random = () => randomBytes(32).toString('base64url');
const hash = (v) => createHash('sha256').update(String(v)).digest('hex');
const authFile = (l) => path.join(l.home, 'owner-password');
export const hasOwner = (l) => !!bytes(authFile(l));
export function resetOwner(l) {
  fs.rmSync(regularPath(authFile(l)), { force: true });
}
export function exposure(env) {
  let host = env.PLATFORM_HOST || '127.0.0.1';
  if (host === 'localhost') host = '127.0.0.1';
  need(isIP(host), 'PLATFORM_HOST must be localhost or a literal IP address.');
  const loopback = host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  const production = String(env.NODE_ENV).toLowerCase() === 'production';
  need(
    !(production && /^(?:true|1|on|yes)$/i.test(env.PLATFORM_DEV_SHOW_CODES || '')),
    'Unset PLATFORM_DEV_SHOW_CODES in production.'
  );
  const remote = !loopback || production;
  let origin = null;
  if (remote) {
    const token = env.LOCAL_CONTROL_TOKEN;
    need(
      token &&
        !keySecretProblem(token) &&
        new Set(token).size >= 10 &&
        !/^(.{1,16})\1+$/.test(token) &&
        ![env.PLATFORM_SECRET, env.PLATFORM_KEY_SECRET].includes(token),
      'Remote control needs a separate strong LOCAL_CONTROL_TOKEN (32+ random characters).'
    );
    try {
      origin = new URL(env.PLATFORM_PUBLIC_URL);
    } catch {}
    need(
      origin?.protocol === 'https:' &&
        origin.href === origin.origin + '/' &&
        !origin.username &&
        !origin.password,
      'Remote/production control requires an https PLATFORM_PUBLIC_URL origin.'
    );
  }
  return { host, loopback, remote, origin: origin?.origin || null };
}
export const TICKET_MS = 5 * 60000;
export function localAuth(l, { remote = false, access = '', now = Date.now } = {}) {
  const sessions = new Map();
  let ticket = null;
  function issue(limited = false) {
    const id = random(),
      record = { csrf: random(), limited, until: now() + (limited ? TICKET_MS : 12 * 3600000) };
    for (const [k, s] of sessions) if (s.until <= now()) sessions.delete(k);
    if (sessions.size >= 16) sessions.delete(sessions.keys().next().value);
    sessions.set(hash(id), record);
    return cookieLine('session', id, { secure: remote }).replace(
      /Max-Age=\d+/,
      `Max-Age=${((record.until - now()) / 1000) | 0}`
    );
  }
  const gate = (token) =>
    need(!remote || (typeof token === 'string' && safeEqual(access, token)), 'Sign-in failed.', 401);
  return {
    ticket() {
      need(!remote, 'Use password sign-in over HTTPS.', 403);
      const value = random();
      ticket = { digest: hash(value), until: now() + TICKET_MS };
      return value;
    },
    exchange(value) {
      need(
        !remote &&
          ticket &&
          ticket.until > now() &&
          typeof value === 'string' &&
          safeEqual(ticket.digest, hash(value)),
        'Local link expired or already used. Restart the controller for a new link.',
        401
      );
      ticket = null;
      return issue(!hasOwner(l)); // consumed synchronously, before setting the cookie
    },
    login({ password, token }) {
      gate(token);
      const b = bytes(authFile(l));
      need(
        typeof password === 'string' &&
          password.length <= 200 &&
          b &&
          verifyPassword(password, b.toString('utf8')),
        'Sign-in failed.',
        401
      );
      return issue();
    },
    read(req) {
      const id = hash(cookies(req)[cookieName('session', remote)] || '');
      const s = sessions.get(id);
      if (s && s.until > now()) return { ...s, id };
      sessions.delete(id);
      return null;
    },
    create(s, password) {
      need(
        s?.limited && sessions.has(s.id) && s.until > now() && !hasOwner(l) && !remote,
        'Use a fresh local setup link.',
        403
      );
      need(
        typeof password === 'string' && !passwordProblem(password),
        passwordProblem(password) || 'Invalid password.'
      );
      atomic(authFile(l), hashPassword(password));
      sessions.clear();
      return issue();
    },
    logout(s) {
      sessions.delete(s.id);
      return cookieLine('session', '', { secure: remote, clear: true });
    },
  };
}
