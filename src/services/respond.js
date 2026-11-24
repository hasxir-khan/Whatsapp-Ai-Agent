// Which private conversations the business may automate. This is a routing
// policy, not a prompt or a replacement for the shorter explicit handoff.
import { AsyncLocalStorage } from 'node:async_hooks';
import { config, isFriend, normalizePhone } from '../config/env.js';
import { get, getContact, isForgotten, run, saveDB, setContactPaused } from '../utils/db.js';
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
  const { mode = 'all', allowlist = [], ownerSilenceHours = 24, ownerFirstUnknown = 'protect' } = rule;
  const errors = [];
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw)))
    errors.push('business.respond must be an object');
  if (!['all', 'not_friends', 'allowlist'].includes(mode))
    errors.push('business.respond.mode must be all, not_friends or allowlist');
  if (!Array.isArray(friends) || friends.some((f) => !phone(typeof f === 'string' ? f : f?.number)))
    errors.push('owner.friends must contain valid phone numbers with country codes');
  if (!Array.isArray(allowlist) || allowlist.some((n) => !phone(n)))
    errors.push('business.respond.allowlist must be a list of phone number strings with country codes');
  if (!Number.isFinite(ownerSilenceHours) || ownerSilenceHours <= 0 || ownerSilenceHours > 8760)
    errors.push('business.respond.ownerSilenceHours must be greater than 0 and at most 8760');
  if (!['protect', 'handoff'].includes(ownerFirstUnknown))
    errors.push('business.respond.ownerFirstUnknown must be protect or handoff');
  return {
    mode,
    ownerFirstUnknown,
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
// Match the contact, not a free-text phone in an order's delivery address.
function hasBusinessRecord(number, jid) {
  return !!get(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM leads WHERE number=?1)
    OR EXISTS (SELECT 1 FROM orders WHERE chat IN (?1,?2,?3))
    OR EXISTS (SELECT 1 FROM bookings WHERE chat IN (?1,?2,?3))
    OR EXISTS (SELECT 1 FROM payment_proofs WHERE contact=?1)
    OR EXISTS (SELECT 1 FROM decision_requests WHERE type='payment' AND contact=?1)`,
    [number, `${number}@s.whatsapp.net`, jid || number],
  );
}

const permanent = {
  not_allowlisted:
    'Not allowlisted. No automatic release; edit business.respond.allowlist to permit replies.',
  friend:
    'Listed friend in not_friends mode. No automatic release; the roster must change to permit replies.',
  unknown_contact_or_policy: 'Unknown number or invalid reply policy. Correct the number or policy first.',
  forgotten: 'Forgotten contact. Replies are suppressed; no automatic release.',
  blocked: 'Blocked contact. No automatic release; unblock the contact first.',
};

// The roster is checked before this. Among admitted contacts, an explicit
// owner mark wins; an allowlisted test can also be a friend in mode=all.
function classification(number, row, policy) {
  if (row?.reply_mark === 'personal') return 'marked personal';
  if (row?.reply_mark === 'customer') return 'marked customer';
  if (policy.allowlist.has(number)) return 'allowlisted';
  if (isFriend(number)) return 'listed friend';
  if (row?.first_turn === 'user' || hasBusinessRecord(number, row?.jid)) return 'known customer';
  if (row?.first_turn === 'owner' || row?.last_manual_at) return 'owner-first unknown';
  return 'no first turn yet';
}

/** Single decision for routing, sends and owner-facing status. The operator's
 * explicit pause is a separate floor; changing a classification cannot clear it. */
export function responseState(
  number,
  now = Date.now(),
  row = get('SELECT * FROM contacts WHERE number=?', [number]),
) {
  const policy = respondPolicy();
  const hard =
    rosterDenial(number, policy) || (isForgotten(number) ? 'forgotten' : row?.is_blocked ? 'blocked' : null);
  if (hard)
    return {
      denial: hard,
      reason: hard,
      paused: true,
      pausedUntil: null,
      minutes: null,
      canRelease: false,
      pauseNote: permanent[hard],
    };

  const reason = classification(number, row, policy);
  const personal =
    reason === 'marked personal' ||
    reason === 'listed friend' ||
    (['owner-first unknown', 'no first turn yet'].includes(reason) && policy.ownerFirstUnknown === 'protect');
  const minutes = personal ? policy.ownerSilenceHours * 60 : config.behavior.handoffMinutes;
  const manualAt = Math.max(
    Date.parse(row?.last_manual_at) || 0,
    reason === 'marked personal' ? Date.parse(row.reply_mark_at) || 0 : 0,
  );
  const manual =
    manualAt && (personal || row.released_manual_at !== row.last_manual_at) ? manualAt + minutes * 60000 : 0;
  const pause = Date.parse(row?.bot_paused_until) || 0;
  const until = Math.max(pause, manual);
  const pausedUntil = until > +now ? new Date(until).toISOString() : null;
  const denial = manual > +now ? 'recent_owner' : pause > +now ? 'paused' : null;
  const label = `${reason} · ${personal ? policy.ownerSilenceHours + 'h personal protection' : minutes + '-minute hand-off'}`;
  const guidance =
    personal && manual > +now
      ? `For a business chat, mark .customer ${number}; then .resume ${number} if still paused.`
      : `Release now: .resume ${number}.`;
  return {
    denial,
    reason,
    personal,
    minutes,
    paused: !!denial,
    pausedUntil,
    canRelease: pause > +now || (!personal && manual > +now),
    pauseNote: pausedUntil
      ? `${label}. Quiet until ${pausedUntil}${pause > manual ? ' (explicit pause)' : ''}. ${guidance}`
      : `${label}. No active chat pause.`,
  };
}
export function responseDenial(number, now = Date.now()) {
  return responseState(number, now).denial;
}

export function releaseResponse(number, now = Date.now()) {
  const before = responseState(number, now);
  if (before.paused && !before.pausedUntil) return before; // an indefinite exclusion can't be released here
  setContactPaused(number, null);
  if (!before.personal && before.denial === 'recent_owner')
    run('UPDATE contacts SET released_manual_at=last_manual_at WHERE number=?', [number]);
  saveDB();
  return responseState(number, now);
}

export function markResponse(number, mark, now = Date.now()) {
  if (!phone(number) || !['personal', 'customer'].includes(mark)) throw Error('Invalid contact mark');
  if (isForgotten(number)) return responseState(number, now);
  run(
    `INSERT INTO contacts(number,jid,reply_mark,reply_mark_at,ai_notice_language) VALUES (?,?,?,?,?)
    ON CONFLICT(number) DO UPDATE SET reply_mark=excluded.reply_mark,reply_mark_at=excluded.reply_mark_at`,
    [
      number,
      `${number}@s.whatsapp.net`,
      mark,
      new Date(now).toISOString(),
      config.owner.profile?.bot?.firstReplyDisclosure === true ? 'unknown' : null,
    ],
  );
  if (mark === 'personal') discardPending(number);
  saveDB();
  return responseState(number, now);
}

// Persist even when a friend never had a customer row or the assistant is
// paused for billing. No personal text, transcript or push name is needed.
export function recordManual(number, jid, now, observedAt = now) {
  if (!number || isForgotten(number)) return;
  const at = new Date(now).toISOString();
  const previous = getContact(number);
  run(
    `INSERT INTO contacts(number,jid,last_manual_at,first_turn,first_turn_at,ai_notice_language)
      VALUES (?,?,?,'owner',?,?) ON CONFLICT(number) DO UPDATE SET
      last_manual_at=MAX(COALESCE(last_manual_at,''),excluded.last_manual_at),
      first_turn=CASE WHEN first_turn_at IS NULL OR first_turn_at>excluded.first_turn_at THEN 'owner' ELSE first_turn END,
      first_turn_at=MIN(COALESCE(first_turn_at,excluded.first_turn_at),excluded.first_turn_at)`,
    [number, jid, at, at, config.owner.profile?.bot?.firstReplyDisclosure === true ? 'unknown' : null],
  );
  if (!previous?.last_manual_at || previous.last_manual_at < at) {
    // A late app echo can arrive AFTER a customer's short timer. Retire work
    // prepared before or during that takeover, not a newer eligible turn.
    const end = responseState(number, now).pausedUntil;
    discardPending(number, jid, end && Date.parse(end) <= Number(observedAt) ? end : null);
  }
  saveDB();
}

function discardPending(number, jid = `${number}@s.whatsapp.net`, through = null) {
  // A reply prepared before the human takeover is obsolete, even if the next
  // online flush comes after the silence period has already expired.
  const cutoff = ' AND (? IS NULL OR created_at IS NULL OR created_at<=?)';
  run('DELETE FROM pending WHERE number=?' + cutoff, [number, through, through]);
  run(
    "DELETE FROM outbox WHERE status IN ('pending','held') AND jid IN (?,?,?,(SELECT jid FROM contacts WHERE number=?))" +
      cutoff,
    [jid, `${number}@s.whatsapp.net`, number, number, through, through],
  );
}

const manual = new AsyncLocalStorage();
// Only the authenticated live-inbox's explicit human send uses this.
export const isManualSend = (number) => manual.getStore() === number;
export const sendAsOwner = (number, fn) => manual.run(number, fn);
export function outboundDenial(jid, { number: known, now, customer = false, toolPause } = {}) {
  if (!/@(?:s\.whatsapp\.net|lid)$/.test(jid)) return null;
  const number = contactNumber(jid, known);
  if (number && (manual.getStore() === number || (!customer && staff(number)))) return null;
  const state = responseState(number, now);
  if (toolPause && state.denial === 'paused' && state.pausedUntil === toolPause) return null;
  return state.denial;
}
