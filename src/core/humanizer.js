// src/core/humanizer.js
// Paces a single WhatsApp payload with a typing indicator, read receipts and an
// optional quiet-hours window so it never replies like a machine at 3 a.m.

import { config } from '../config/env.js';
import { sendReliable } from '../services/outbox.js';
import { replyTiming, planReplyDelay, createTypingSession, typingCapabilities, readDelayMs } from './timing.js';
import { accepted } from '../services/traffic.js';
import { blockExtra } from '../services/replyDelivery.js';
import { needsTextNotice } from '../services/firstReplyDisclosure.js';
import * as timeline from '../services/timeline.js';
import * as providerTrace from '../services/providerTrace.js';
import { isNumberHeavy, uniqueSentences } from './brevity.js';
import { presenceChannel } from '../transport/contract.js';
import { noteTyping } from '../services/transportAudit.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rand = (min, max) => min + Math.random() * (max - min);

/** Copy model output into something that looks typed on a phone. */
export function polish(text = '') {
  let out = String(text).trim();

  out = out
    .replace(/^```[\w]*\n?/gm, '')
    .replace(/```/g, '')
    .replace(/\*\*(.+?)\*\*/g, '*$1*') // markdown bold → WhatsApp bold
    .replace(/^#{1,6}\s+/gm, '') // headers
    .replace(/^\s*[-–]\s+/gm, '• ') // dashes → bullets
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\u00a0/g, ' ');

  // Strip the tells that instantly break the illusion
  out = out
    .replace(/^(as an ai( language model)?|i am an ai|i'm an ai)[^\n]*/gim, '')
    .replace(/^(sure|certainly|absolutely|of course)[,!]\s*/i, (m) => (Math.random() < 0.7 ? '' : m))
    .replace(/^(here('|’)s|here is) (the|a|your) [^:\n]*:\s*/i, '')
    .trim();

  return uniqueSentences(out);
}

/** Compatibility shape for callers that consume a list; never split an answer. */
export function splitIntoBubbles(text) {
  const body = polish(text);
  return body ? [body] : [];
}

/** How long a human would take to read + type this. */
export function humanDelay({ replyText = '', incomingText = '', isVoice = false } = {}) {
  const cps = Math.max(4, config.behavior.typingSpeedCharsPerSec);
  const typingMs = (replyText.length / cps) * 1000;
  const readingMs = Math.min(4, incomingText.length / 18) * 1000;
  const jitter = rand(0.7, 1.5);

  let total = (typingMs * 0.7 + readingMs + 700) * jitter;
  if (isVoice) total += rand(1200, 2600); // "recording" takes longer

  return Math.round(
    Math.min(config.behavior.maxDelayMs, Math.max(config.behavior.minDelayMs, total))
  );
}

export async function setPresence(sock, jid, state) {
  try {
    // One place knows the argument order (see src/transport/contract.js): the
    // transport's method is (jid, state), a raw socket's is (state, jid).
    const channel = presenceChannel(sock);
    if (!channel) return;
    await channel.send(state, jid);
    noteTyping({ jid, state, via: channel.via, order: channel.order, sock, ok: true });
  } catch (err) {
    noteTyping({ jid, state, via: 'unknown', order: 'broken', sock, ok: false, error: err?.message });
    /* presence is cosmetic — never fail a message because of it */
  }
}

/**
 * A reaction instead of a whole reply — for "ok", "thanks", "👍".
 * @returns {Promise<boolean>} false when the transport cannot do it
 */
export async function sendReaction(sock, jid, key, emoji = '👍') {
  if (!key) return false;
  // The transport wrapper and a raw Baileys socket answer to different names;
  // ask the capability matrix rather than guessing.
  const cap = typingCapabilities(sock);
  if (!cap.reactions) return false;
  const messageKey = typeof key === 'string' ? { remoteJid: jid, id: key, fromMe: false } : key;
  try {
    if (typeof sock?.sendReaction === 'function') {
      await sock.sendReaction(jid, messageKey, emoji);
      return true;
    }
    // Baileys spells it as a message payload.
    await sendReliable(sock, jid, { react: { text: emoji, key: messageKey } });
    return true;
  } catch {
    return false;
  }
}

export async function markRead(sock, keys = []) {
  if (!config.behavior.readReceipts || !keys.length) return;
  try {
    await sock.readMessages(keys);
  } catch {
    /* ignore */
  }
}

/**
 * Read receipt after 1–3 s, like someone glancing at the phone — not the
 * instant the message lands. Returns a handle so a test (or shutdown) can flush
 * it; nothing waits for it, because the customer should not wait for a tick.
 *
 * @returns {{at:number, done:Promise<void>, cancel:()=>void}}
 */
export function scheduleRead(sock, keys = [], { chat = null, shouldRead = () => true } = {}) {
  const timing = replyTiming();
  if (timing.enabled === false) {
    return { at: 0, done: shouldRead() ? markRead(sock, keys) : Promise.resolve(), cancel: () => {} };
  }
  const at = readDelayMs(timing);
  let timer = null;
  let cancelled = false;
  const done = new Promise((resolve) => {
    timer = setTimeout(async () => {
      if (cancelled || !shouldRead()) return resolve();
      timeline.mark(chat, 'read');
      await markRead(sock, keys);
      resolve();
    }, at);
    timer.unref?.();
  });
  // In tests (and in a burst) the env scale makes this a few milliseconds.
  return {
    at,
    done,
    cancel: () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/** Timing changes presence and delay, never the number of customer messages. */
export function needsReadableReply(jid, text) {
  return isNumberHeavy(text) || /https?:\/\//i.test(text) || needsTextNotice(jid);
}
export async function sendHuman(sock, jid, text, {
  incomingText = '', voice = null, session = null, receivedAt = null, chat = null,
  shouldSend, preferText = false, verbatim = false,
} = {}) {
  const body = verbatim ? uniqueSentences(text).trim() : polish(text);
  if (!body) return [];
  const audio = !preferText && !needsReadableReply(jid, body) && voice?.payload?.audio;
  const timing = replyTiming();
  const key = chat || String(jid).split('@')[0];
  const indicator = session || (timing.enabled && createTypingSession(sock, jid, {voice:!!audio,timing}));
  const readyAt = Date.now();
  try {
    if (timing.enabled) {
      markProviderDone(key, key);
      if (receivedAt && readyAt - receivedAt > timing.holdingAfterMs && !audio) blockExtra('slow_holding');
      const plan = planReplyDelay({text:body, voice:!!audio, receivedAt:receivedAt || indicator.startedAt, readyAt,timing});
      if (plan.waitMs > 0) await sleep(plan.waitMs);
      await indicator.stop({paused:true});
    } else {
      await setPresence(sock, jid, audio ? 'recording' : 'composing');
      await sleep(humanDelay({replyText:body, incomingText, isVoice:!!audio}));
      await setPresence(sock, jid, 'paused');
    }
    if (shouldSend && !shouldSend()) return [];
    let msg;
    if (audio) {
      try { msg = await sendReliable(sock, jid, voice.payload); }
      catch (err) {
        if (err.code === 'contact_protected' || err.code === 'customer_reply_uncertain' || (shouldSend && !shouldSend())) return [];
        msg = await sendReliable(sock, jid, {text:body}); // replace a refused note, never accompany it
      }
    } else msg = await sendReliable(sock, jid, {text:body});
    if (timing.enabled && accepted(msg)) { timeline.mark(key, 'sent', {bubbles:1}); timeline.commit(key); }
    return [msg];
  } finally { if (indicator) await indicator.stop({paused:true}); }
}

/** Note the moment the text existed, plus who wrote it. */
function markProviderDone(key, chat) {
  try {
    const rows = providerTrace.lastFor(chat || key, 1);
    const row = rows[0];
    const fresh = row && Date.now() - new Date(row.created_at || 0).getTime() < 120_000;
    timeline.mark(key, 'provider_done', {
      at: Date.now(),
      provider: fresh ? row.provider : null,
      model: fresh ? row.model : null,
      ms: fresh ? row.ms : undefined,
    });
  } catch {
    timeline.mark(key, 'provider_done', { at: Date.now() });
  }
}

/** Plain send with a typing indicator — used for owner notifications. */
export async function sendTyping(sock, jid, text, { delay = 600 } = {}) {
  let session = null;
  try {
    if (replyTiming().enabled) {
      // Short, fixed pause: these are notifications, not conversations.
      session = createTypingSession(sock, jid, { timing: replyTiming() });
      await sleep(delay);
      await session.stop({ paused: true });
    } else {
      await setPresence(sock, jid, 'composing');
      await sleep(delay);
      await setPresence(sock, jid, 'paused');
    }
    return await sendReliable(sock, jid, { text });
  } catch {
    return null; // sendReliable already made the send/queue decision; do not retry here
  } finally {
    if (session) await session.stop({ paused: true });
  }
}

// ── quiet hours (owner's timezone) ──────────────────────────
function parseWindow(spec) {
  const m = /^(\d{1,2}):?(\d{2})?\s*-\s*(\d{1,2}):?(\d{2})?$/.exec(String(spec || '').trim());
  if (!m) return null;
  return {
    from: parseInt(m[1], 10) * 60 + (parseInt(m[2] || '0', 10)),
    to: parseInt(m[3], 10) * 60 + (parseInt(m[4] || '0', 10)),
  };
}

export function ownerClock(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: config.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hour = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10) % 24;
  const minute = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
  return { hour, minute, minutes: hour * 60 + minute };
}

export function isQuietNow(date = new Date()) {
  const window = parseWindow(config.behavior.quietHours);
  if (!window) return false;
  const now = ownerClock(date).minutes;
  if (window.from <= window.to) return now >= window.from && now < window.to;
  return now >= window.from || now < window.to;
}

/** When the quiet window ends (ISO), or now if we're not in it. */
export function quietEndsAt(date = new Date()) {
  const window = parseWindow(config.behavior.quietHours);
  if (!window || !isQuietNow(date)) return date.toISOString();
  const now = ownerClock(date).minutes;
  const minutesLeft = window.to > now ? window.to - now : 24 * 60 - now + window.to;
  return new Date(date.getTime() + minutesLeft * 60000).toISOString();
}

/** Avoid sending the same sentence twice in a row. */
export function isRepetitive(reply, recentReplies = []) {
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const candidate = norm(reply).slice(0, 160);
  if (!candidate) return false;
  return recentReplies.some((prev) => {
    const p = norm(prev);
    if (!p) return false;
    if (p === candidate) return true;
    // near-duplicate: same opening (a repeated "Sure! I can do that…" reads robotic)
    const window = 32;
    return candidate.length > window && p.slice(0, window) === candidate.slice(0, window);
  });
}

/** Speech-friendly text for TTS: no emoji, no markdown, no URLs. */
export function forSpeech(text = '') {
  return polish(text)
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_~`]/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/•/g, ',')
    .replace(/\s{2,}/g, ' ')
    .replace(/\n+/g, '. ')
    .trim();
}

export default {
  sleep, polish, splitIntoBubbles, humanDelay, sendHuman, sendTyping, sendReaction,
  markRead, scheduleRead, isQuietNow, quietEndsAt, isRepetitive, forSpeech, ownerClock, setPresence,
};
