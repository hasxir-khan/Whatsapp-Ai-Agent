// A reply budget belongs to an inbound turn, not a pipeline, async task or
// choice of sender. Reserve immediately before the customer-facing operation;
// presence/read receipts and sends to the owner do not consume it.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { uniqueSentences } from '../core/brevity.js';
import { get, logEvent, run, saveDB, setContactPaused } from '../utils/db.js';
import { contactNumber, outboundDenial } from './respond.js';

const context = new AsyncLocalStorage();
const keyFor = (n, id) => createHash('sha256').update(`${n}:${id}`).digest('hex');
export function withReplyTurn({ number, jid, ids, clock = Date.now }, fn) {
  const keys = [...new Set(ids.filter(Boolean).map((id) => keyFor(number, id)))];
  if (!keys.length) keys.push(randomUUID());
  return context.run({ number, jid, keys, clock, used: false }, fn);
}
const turnFor = (jid) => {
  const t = context.getStore();
  return t && (jid === t.jid || contactNumber(jid) === t.number) ? t : null;
};
// Only the turn that executed the handoff tool may send its final acknowledgement
// through that exact pause. An actual owner turn or a roster exclusion still wins.
export function pauseForToolHandoff(number, until) {
  setContactPaused(number, until);
  const turn = context.getStore();
  if (turn?.number === number) turn.toolPause = until;
}
export function assertMaySend(jid) {
  const turn = turnFor(jid);
  const reason = outboundDenial(jid, {
    number: turn?.number,
    now: turn?.clock(),
    customer: !!turn,
    toolPause: turn?.toolPause,
  });
  if (reason)
    throw Object.assign(new Error('contact_protected'), { code: 'contact_protected', permanent: true });
}
export function blockExtra(reason, number = context.getStore()?.number) {
  if (number) logEvent('duplicate_reply_blocked', number, { reason }); // never log message bodies
}
export function turnClaimed() {
  const t = context.getStore();
  return (
    !!t &&
    (t.used ||
      t.keys.some((key) =>
        get("SELECT 1 FROM events WHERE type='customer_reply_claim' AND number=? AND detail=? LIMIT 1", [
          t.number,
          key,
        ]),
      ))
  );
}
// Last pass for deterministic and direct senders that never call polish().
// Only touch customer prose, not operator exports, numbers, URLs or list rows.
export function customerPayload(jid, payload) {
  const field =
    typeof payload?.text === 'string' ? 'text' : typeof payload?.caption === 'string' ? 'caption' : null;
  if (!field || !turnFor(jid)) return payload;
  const text = uniqueSentences(payload[field]);
  return text !== payload[field] ? { ...payload, [field]: text } : payload;
}
// An acknowledgement can be lost after delivery. Retrying that request (or
// sending a text after a possibly accepted note) would defeat the guard.
function acknowledgementUnknown(err) {
  return (
    err?.deliveryUnknown ||
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    /timed? ?out|econnreset|epipe|acknowledg(?:e?ment)? lost/i.test(
      `${err?.code || ''} ${err?.message || ''}`,
    )
  );
}
export async function atCustomerWire(jid, send) {
  assertMaySend(jid);
  const t = turnFor(jid);
  if (!t) return send();
  if (turnClaimed()) {
    blockExtra('customer_transport', t.number);
    return { blocked: true };
  }
  // Persist BEFORE crossing the network/queue boundary. Concurrent senders,
  // interleaved batches and a restarted worker see the same reservation. A
  // process crash mid-send favours no duplicate over retrying blindly.
  for (const key of t.keys) logEvent('customer_reply_claim', t.number, key);
  saveDB();
  try {
    const result = await send();
    t.used = true; // even if an adapter did not supply a delivery id
    return result;
  } catch (err) {
    if (acknowledgementUnknown(err)) {
      t.used = true;
      logEvent('customer_reply_uncertain', t.number); // no content and no blind retry
      throw Object.assign(new Error('customer_reply_uncertain'), {
        code: 'customer_reply_uncertain',
        permanent: true,
      });
    }
    // An unsuccessful attempt may be replaced by a text fallback or outbox row.
    for (const key of t.keys)
      run("DELETE FROM events WHERE type='customer_reply_claim' AND number=? AND detail=?", [t.number, key]);
    saveDB();
    throw err;
  }
}

// Native transports call atCustomerWire immediately at the socket/Graph
// boundary (after any upload). Raw sockets and injected transports get the
// same protection, without double-reserving native calls.
export const guardsCustomerWire = Symbol('guards customer wire');
const adapters = new WeakMap();
const methods = new Set(['sendMessage', 'send', 'sendButtons', 'sendMedia', 'sendVoice', 'sendReaction']);
export function wireTransport(sock) {
  if (!sock || sock[guardsCustomerWire]) return sock;
  if (!adapters.has(sock))
    adapters.set(
      sock,
      new Proxy(sock, {
        get(target, prop) {
          if (prop === guardsCustomerWire) return true;
          const v = target[prop];
          if (typeof v !== 'function') return v;
          if (!methods.has(prop)) return v.bind(target);
          return (jid, payload, ...args) =>
            atCustomerWire(jid, () => v.call(target, jid, customerPayload(jid, payload), ...args));
        },
      }),
    );
  return adapters.get(sock);
}
