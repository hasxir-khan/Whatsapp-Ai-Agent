import { accepted } from '../services/traffic.js';
// src/core/replyChannel.js
// One customer message in, one reply out.
//
// The batch pipeline is a chain of pipelines — visual catalogue, receipt,
// booking, closer, tool confirmation, emergency, the main brain, and the quote
// that used to be sent on its own after the answer. Live testing produced the
// obvious symptom: two replies to one message, sometimes glued into one bubble.
//
// This channel arbitrates competing drafts. replyDelivery also reserves the
// actual wire send, including early paths and helpers below this channel.

import { blockExtra } from '../services/replyDelivery.js';
import * as db from '../utils/db.js';

const answered = new Map(); // chat -> { batch, at }
const DEDUPE_WINDOW_MS = 120_000;

/** A stable id for one debounced batch: the newest inbound message id. */
export function batchIdOf(items = []) {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const id = items[i]?.incoming?.id;
    if (id) return String(id);
  }
  return `t${Date.now()}`;
}

function prune(now = Date.now()) {
  for (const [chat, entry] of answered) {
    if (now - entry.at > DEDUPE_WINDOW_MS * 2) answered.delete(chat);
  }
}

/** Has this chat already been answered for this batch? */
export function alreadyAnswered(chat, batch) {
  prune();
  const entry = answered.get(String(chat));
  if (!entry) return false;
  if (Date.now() - entry.at > DEDUPE_WINDOW_MS) return false;
  return entry.batch === String(batch);
}

export function markAnswered(chat, batch) {
  answered.set(String(chat), { batch: String(batch), at: Date.now() });
}

/**
 * Arbitrate pipelines composing an answer for the same batch.
 *
 * `say` sends the first message and silently refuses the rest (logging them so
 * the cause is visible in `.accuracy`).
 */
export function createReplyChannel({
  chat,
  batch,
  transport = null,
  jid = null,
  sendTyping = null,
  sendHuman = null,
  sendPlain = null,
  label = 'reply',
} = {}) {
  let used = false;
  const blocked = [];

  const deliver = async (text, opts = {}) => {
    if (!text) return null;
    if (used || alreadyAnswered(chat, batch)) {
      blocked.push({ at: Date.now() });
      blockExtra('reply_channel', chat);
      return null;
    }
    used = true;
    markAnswered(chat, batch);
    const wantsHuman = opts.voice !== undefined || opts.incomingText !== undefined;
    const result =
      wantsHuman && sendHuman
        ? await sendHuman(transport, jid, text, opts)
        : sendTyping
          ? await sendTyping(transport, jid, text, opts)
          : sendPlain
            ? await sendPlain(text, opts)
            : null;
    if ((Array.isArray(result) ? result : [result]).some(accepted)) {
      try {
        db.logEvent('reply_sent', chat || null, { label, batch: batch || null });
      } catch {
        /* observational */
      }
    }
    return result;
  };

  return {
    get used() {
      return used;
    },
    get blocked() {
      return blocked.slice();
    },
    say: deliver,
    /** Claim the right to answer without sending (for a path that will send itself). */
    claim() {
      if (used) return false;
      used = true;
      markAnswered(chat, batch);
      return true;
    },
    release() {
      used = false;
    },
  };
}

/** What a queue-level guard should check before a whole batch runs. */
export function beginBatch(chat, batch) {
  if (alreadyAnswered(chat, batch)) return { skip: true, reason: 'already answered' };
  return { skip: false };
}

export function _resetForTests() {
  answered.clear();
}

export default {
  batchIdOf,
  alreadyAnswered,
  markAnswered,
  createReplyChannel,
  beginBatch,
  _resetForTests,
};
