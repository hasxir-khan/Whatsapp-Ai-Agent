import { createHash } from 'node:crypto';
// Traffic != stored memory, model calls, batches, attempted sends or delivery receipts.
import { AsyncLocalStorage } from 'node:async_hooks';
import { config, normalizePhone } from '../config/env.js';
import { get, getDB, getSetting, setSetting, logEvent } from '../utils/db.js';
import { isManualSend } from './respond.js';
import { staff } from './customerTest.js';
const context = new AsyncLocalStorage();
export const asTestCustomer = (number, fn) => context.run(number, fn);
const sent = new Set();
const ids = new Set();
export function noteSent(values = []) {
  for (const id of values)
    if (id) {
      ids.add(id);
      if (ids.size > 4000) ids.delete(ids.values().next().value);
    }
}
const hashId = id => createHash('sha256').update(String(id)).digest('hex');
// Accepted audio/media may have no retryable payload. Remember just the id
// hash so its later own-device echo is not mistaken for a human after restart.
export function rememberWireId(number,id) {
  if (number && id && getDB() && !knownWireId(number,id)) logEvent('worker_wire_id', number, hashId(id));
}
export const knownWireId = (number,id) => !!id && !!get("SELECT 1 FROM events WHERE type='worker_wire_id' AND number=? AND detail=? LIMIT 1", [number,hashId(id)]);
export const seenSendId = (id) => ids.has(id);
const key = (jid, id) => `${jid}:${id}`;
export const ownEcho = (jid, id) => !!id && sent.has(key(jid, id));
export const accepted = (result) =>
  !!result?.key?.id && !result.queued && !result.held && !result.noticeDeferred;
const kinds = new Set([
  'text',
  'audio',
  'voice',
  'image',
  'sticker',
  'video',
  'document',
  'interactive',
  'template',
  'location',
  'contact',
]);
export function traffic(type, number, kind) {
  if (!kinds.has(kind) || !getDB()) return;
  if (!getSetting('traffic_since')) setSetting('traffic_since', new Date().toISOString());
  logEvent(type, number, { kind });
}
export function noteAccepted(jid, payload, result) {
  if (!accepted(result) || ownEcho(jid, result.key.id)) return;
  noteSent([result.key.id]);
  sent.add(key(jid, result.key.id));
  if (sent.size > 4000) sent.delete(sent.values().next().value);
  if (!/@(?:s\.whatsapp\.net|lid)$/.test(jid) || !getDB()) return;
  try {
    const n = get('SELECT number FROM contacts WHERE jid=?', [jid])?.number || jid.split('@')[0];
    if (isManualSend(n)) return;
    if (staff(n) && context.getStore() !== n) return;
    const kind = typeof payload === 'string' ? payload : [...kinds].find((k) => payload?.[k]);
    traffic('traffic_out', n, kind);
  } catch {
    /* reporting must never turn an accepted send into a resend */
  }
}
export function identityIssues() {
  const members = config.owner.profile?.owner?.team || [];
  const team = members.map((m) => normalizePhone(m.number)).filter(Boolean);
  const names = new Map();
  for (const m of members) {
    const name = String(m.name || '')
      .normalize('NFKC')
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase();
    if (!name || !m.number) continue;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(normalizePhone(m.number));
  }
  const ambiguous = [...names.values()].filter((numbers) => numbers.size > 1).length;
  const duplicateNumbers = team.length - new Set(team).size + Number(team.includes(config.owner.number));
  const duplicateStaff = duplicateNumbers + ambiguous;
  let staffCustomers = 0;
  const warnings = [];
  if (ambiguous) warnings.push('Several team numbers share a name. Confirm they are different people.');
  if (new Set(team).size !== team.length) warnings.push('Duplicate team number: list each person once.');
  if (team.includes(config.owner.number))
    warnings.push('The owner is also listed on the team. Remove the duplicate entry.');
  for (const n of new Set([config.owner.number, ...team])) {
    if (get("SELECT 1 FROM contacts WHERE number=? AND category!='forgotten'", [n])) {
      staffCustomers++;
      warnings.push(
        `${n === config.owner.number ? 'Owner' : 'Team'} number ending ${n.slice(-4)} is also a customer. Staff shortcuts win unless .testmode is active.`,
      );
    }
  }
  return { duplicateStaff, duplicateNumbers, staffCustomers, warnings };
}

export const identityWarnings = () => identityIssues().warnings;
