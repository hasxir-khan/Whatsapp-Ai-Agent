import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_OWNER_NUMBER, normalizePhone } from '../../src/config/env.js';
import { layers, workerPreferences } from './settings.js';
import { json, regularPath } from './files.js';

export const accountPhone = (jid) => /^(\d{7,15})(?::\d+)?@s\.whatsapp\.net$/.exec(jid)?.[1] || null;
// Never return login material, the connected phone, a LID, or a pairing number.
export function startChecklist(l, env, db = {}) {
  const { effective: p } = layers(l),
    owner = normalizePhone(
      workerPreferences(p).MY_NUMBER || env.MY_NUMBER || env.OWNER_NUMBER || DEFAULT_OWNER_NUMBER
    );
  const mode = p.business?.respond?.mode ?? 'all';
  const respondMode = ['all', 'not_friends', 'allowlist'].includes(mode) ? mode : 'invalid';
  if (
    String(env.TRANSPORT || '')
      .trim()
      .toLowerCase() === 'cloud'
  )
    return {
      session: 'Cloud webhook (no QR).',
      respondMode,
      confirmation: true,
      identity: db.identity || 'unknown',
      linkFirst: false,
    };
  const file = regularPath(path.join(l.sessions, 'creds.json'));
  if (!fs.existsSync(file))
    return {
      session: 'No session — QR or pairing code needed.',
      respondMode,
      confirmation: false,
      identity: 'unknown',
      linkFirst: true,
    };
  let me, marker;
  try {
    me = json(file)?.me?.id;
  } catch {
    /* damaged credentials are not proof of identity */
  }
  try {
    marker = json(path.join(l.sessions, 'connected.marker'))?.user;
  } catch {
    /* older installations lack a marker */
  }
  const phones = [accountPhone(me), accountPhone(marker)].filter(Boolean),
    same = phones.includes(owner);
  const unknown = !phones.length || (marker && !accountPhone(marker));
  return {
    session:
      me || marker
        ? 'Saved session found; connection not yet verified this run.'
        : 'Incomplete session — QR or pairing code may be needed.',
    respondMode,
    confirmation: same || !!unknown,
    identity: same ? 'owner' : unknown ? 'unknown' : 'other',
    linkFirst: !me && !marker,
  };
}
