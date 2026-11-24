// Which private conversations the business may automate. This is a routing
// policy, not a prompt or a replacement for the shorter explicit handoff.
import { AsyncLocalStorage } from 'node:async_hooks';
import { config, isFriend, normalizePhone } from '../config/env.js';
import { get, isForgotten, run, saveDB } from '../utils/db.js';
import { staff } from './customerTest.js';

export function phone(value) {
  if (typeof value !== 'string' || !/^\+?[\d ()-]+$/.test(value.trim())) return '';
  const n = normalizePhone(value);
  return /^[1-9]\d{6,14}$/.test(n) ? n : '';
}
export function respondPolicy(
  raw = config.owner.profile?.business?.respond,
  friends = config.owner.profile?.owner?.friends ?? [],
) {
  const rule = raw || {};
  const { mode = 'all', allowlist = [], ownerSilenceHours = 24 } = rule;
  const errors = [];
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw)))
    errors.push('business.respond must be an object');
  if (!['all', 'not_friends', 'allowlist'].includes(mode))
    errors.push('business.respond.mode must be all, not_friends or allowlist');
  if (
    mode === 'not_friends' &&
    (!Array.isArray(friends) || friends.some((f) => !phone(typeof f === 'string' ? f : f?.number)))
  )
    errors.push('owner.friends must contain valid phone numbers for not_friends mode');
  if (!Array.isArray(allowlist) || allowlist.some((n) => !phone(n)))
    errors.push('business.respond.allowlist must be a list of phone number strings with country codes');
  if (!Number.isFinite(ownerSilenceHours) || ownerSilenceHours <= 0 || ownerSilenceHours > 8760)
    errors.push('business.respond.ownerSilenceHours must be greater than 0 and at most 8760');
  return {
    mode,
    allowlist: new Set(Array.isArray(allowlist) ? allowlist.map(phone) : []),
    ownerSilenceHours,
    errors,
  };
}

// A LID is NOT a phone number. Accept a phone alias supplied by WhatsApp or
// a previously established JID/number mapping, never guess from LID digits.
export function contactNumber(jid, known = '') {
  const local = String(jid || '')
    .split('@')[0]
    .replace(/:\d+$/, '');
  if (!String(jid).endsWith('@lid')) return normalizePhone(local || known);
  if (known && known !== local) return normalizePhone(known);
  const mapped = get('SELECT number FROM contacts WHERE jid=? AND number!=?', [jid, local]);
  return mapped?.number || '';
}
export function rosterDenial(number, policy = respondPolicy()) {
  if (!number || policy.errors.length) return 'unknown_contact_or_policy';
  if (policy.mode === 'allowlist' && !policy.allowlist.has(number)) return 'not_allowlisted';
  if (policy.mode === 'not_friends' && isFriend(number)) return 'friend';
  return null;
}
export function manualSilenceUntil(row, policy = respondPolicy()) {
  return Date.parse(row?.last_manual_at) + policy.ownerSilenceHours * 3600000;
}
export function responseDenial(number, now = Date.now()) {
  const policy = respondPolicy();
  const denied = rosterDenial(number, policy);
  if (denied) return denied;
  if (isForgotten(number)) return 'forgotten';
  const row = get('SELECT last_manual_at FROM contacts WHERE number=?', [number]);
  if (manualSilenceUntil(row, policy) > Number(now)) return 'recent_owner';
  return null;
}

// Persist even when a friend never had a customer row or the assistant is
// paused for billing. No personal text, transcript or push name is needed.
export function recordManual(number, jid, now) {
  if (!number || isForgotten(number)) return;
  const at = new Date(now).toISOString();
  run(
    `INSERT INTO contacts(number,jid,last_manual_at,ai_notice_language) VALUES (?,?,?,?)
       ON CONFLICT(number) DO UPDATE SET last_manual_at=excluded.last_manual_at
       WHERE last_manual_at IS NULL OR last_manual_at<excluded.last_manual_at`,
    [number, jid, at, config.owner.profile?.bot?.firstReplyDisclosure === true ? 'unknown' : null],
  );
  // A reply prepared before the human takeover is obsolete, even if the next
  // online flush comes after the silence period has already expired.
  run('DELETE FROM pending WHERE number=?', [number]);
  run(
    "DELETE FROM outbox WHERE status IN ('pending','held') AND jid IN (?,?,?,(SELECT jid FROM contacts WHERE number=?))",
    [jid, `${number}@s.whatsapp.net`, number, number],
  );
  saveDB();
}

const manual = new AsyncLocalStorage();
// Only the authenticated live-inbox's explicit human send uses this.
export const isManualSend = (number) => manual.getStore() === number;
export const sendAsOwner = (number, fn) => manual.run(number, fn);
export function outboundDenial(jid, { number: known, now, customer = false } = {}) {
  if (!/@(?:s\.whatsapp\.net|lid)$/.test(jid)) return null;
  const number = contactNumber(jid, known);
  if (number && (manual.getStore() === number || (!customer && staff(number)))) return null;
  return responseDenial(number, now);
}
