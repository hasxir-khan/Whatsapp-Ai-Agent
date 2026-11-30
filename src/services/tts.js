import { billedWorker } from './billingLease.js';
import { admit } from './billingMeter.js';
import { mediaUsage } from './mediaUsage.js';
// src/services/tts.js
// Voice replies ("send me a voice note") for $0.
//
// Providers, in order:
//   edge → Microsoft Edge neural voices (free, no key, 100+ languages)
//   groq → Groq Orpheus (excellent English/Arabic, tiny per-character cost)
// Output is converted to Ogg/Opus so WhatsApp shows a real voice note (PTT).
// Without ffmpeg it still works — the note arrives as a normal audio file.

import fs from 'node:fs';
import { config } from '../config/env.js';
import { bumpUsage, getUsage, logEvent, getSetting, setSetting, saveDB } from '../utils/db.js';
import { voiceForLanguage } from './language.js';
import { forSpeech } from '../core/humanizer.js';
import { synthesizeEdge } from './edgeTts.js';
import { hasFfmpeg, toOggOpus } from './ffmpeg.js';
import { tempFile, cleanupPath, boundedMedia } from './media.js';

import { ttsFault, ttsReason, ttsPausedLine } from './ttsFailure.js';

const voiceMap = () => config.owner.profile?.bot?.voice?.voiceByLanguage || {};

function requested() {
  return (
    !['', 'off', 'never', 'none', 'no'].includes(config.tts.mode) &&
    (config.owner.profile?.bot?.voice?.enabled ?? true)
  );
}
export function ttsEnabled() {
  return (
    requested() &&
    (config.tts.providers.includes('edge') || (config.tts.providers.includes('groq') && !!config.keys.groq))
  );
}

function withinQuota(chars) {
  const used = getUsage().tts_chars || 0;
  return used + chars <= config.limits.dailyTtsChars;
}

/** Trim to something a voice note can handle, cutting at a sentence boundary. */
function speechChunk(text, maxChars) {
  const clean = forSpeech(text);
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return (lastStop > maxChars * 0.5 ? cut.slice(0, lastStop + 1) : cut).trim();
}

async function groqSpeech(text, options = {}) {
  if (!config.keys.groq) return null;
  const isArabic = options.code ? options.code === 'ar' : /[\u0600-\u06FF]/.test(text);
  const model = isArabic ? config.tts.groqModelArabic : config.tts.groqModelEnglish;
  const voice = options.voice || (isArabic ? 'fahad' : config.tts.groqVoice);

  const res = await fetch('https://api.groq.com/openai/v1/audio/speech', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.keys.groq}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      voice,
      input: text.slice(0, 195), // Orpheus caps at 200 characters
      response_format: 'wav',
    }),
    signal: options.signal || AbortSignal.timeout(45000),
  });

  if (!res.ok) {
    let hint;
    try {
      const body = JSON.parse((await boundedMedia(res.body, 8192)).toString());
      hint = { code: body?.error?.code, message: body?.error?.message };
    } catch {
      /* HTTP status still classifies auth and quota without a body */
    }
    throw ttsFault(ttsReason(hint, res.status));
  }
  const buffer = await boundedMedia(res.body, 8 * 1024 * 1024);
  return buffer.length > 44 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WAVE'
    ? { buffer, ext: 'wav', provider: 'groq', model }
    : null;
}

// Swappable adapters share one contract: text + a language-bound voice → audio.
export const speechProviders = {
  edge: async (text, options) => {
    const buffer = await synthesizeEdge(text, options);
    return buffer?.length > 1000 ? { buffer, ext: 'mp3', provider: 'edge', model: options.voice } : null;
  },
  groq: groqSpeech,
};
export function configuredVoice(provider, language, business = config.owner.profile?.business || {}) {
  const map = business.voice?.voiceByLanguage ?? voiceMap();
  const setting = map?.[language];
  if (provider === 'edge') {
    const v = typeof setting === 'string' ? setting : setting?.edge;
    return typeof v === 'string' && /^[a-z]{2,3}-[A-Za-z0-9-]+$/.test(v) && v.split('-')[0] === language
      ? v
      : null;
  }
  if (provider === 'groq' && config.keys.groq && ['en', 'ar'].includes(language))
    return setting?.groq ?? (language === 'ar' ? 'fahad' : config.tts.groqVoice);
  return null;
}

// A single attempt, also used by voice:test (no chat, DB writer or breaker changes).
export async function probeSpeech(
  provider,
  code,
  text,
  { providers = speechProviders, gate, legacy = false } = {},
) {
  if (provider === 'groq' && !config.keys.groq) throw ttsFault('handshake_auth');
  let voice = configuredVoice(provider, code);
  if (legacy && provider === 'edge' && !voice) {
    const fallback = config.tts.edgeVoice || voiceForLanguage({ code }, voiceMap());
    if (fallback.split('-')[0] === code) voice = fallback;
  }
  if (!voice || !Object.hasOwn(providers, provider)) throw ttsFault('unsupported_voice');
  let reason,
    attempted = false;
  const call = async (signal) => {
    attempted = true;
    try {
      const made = await providers[provider](text, { voice, code, signal, timeoutMs: gate?.timeoutMs });
      if (!made?.buffer?.length) throw ttsFault('invalid_audio');
      return made;
    } catch (err) {
      reason = ttsReason(err);
      throw ttsFault(reason);
    }
  };
  try {
    return gate ? await gate.attempt('tts', provider, call) : await call();
  } catch (err) {
    throw Object.assign(ttsFault(reason || ttsReason(err)), { attempted });
  }
}

const breakerKey = 'tts_breaker';
export function ttsBreaker(now = Date.now()) {
  const state = getSetting(breakerKey, {});
  if (state.until && state.until <= now) return { open: false, failures: 0, until: 0 };
  return {
    open: state.until > now,
    failures: state.failures || 0,
    until: state.until || 0,
    reason: state.reason ? ttsReason({ code: state.reason }) : undefined,
  };
}
async function trackSpeech(text, options, make) {
  if (!text || !requested() || ttsBreaker().open) return null;
  try {
    const result = await make();
    const prior = getSetting(breakerKey);
    if (prior?.failures && !(prior.until > Date.now())) setSetting(breakerKey, {});
    return result;
  } catch (err) {
    const reason = ttsReason(err);
    logEvent('tts_failed', null, { reason });
    const state = ttsBreaker();
    if (state.open) return null; // another in-flight request already paged the owner
    const failures = state.failures + 1;
    const until = failures >= 3 ? Date.now() + 10 * 60000 : 0;
    setSetting(breakerKey, { failures, until, reason });
    if (until) {
      saveDB(); // visible to read-only doctor and survives a worker restart
      const notify = options.notify || (await import('./health.js')).sendOwner;
      try {
        if ((await notify(ttsPausedLine(reason), reason)) === false) throw Error('not_sent');
      } catch {
        logEvent('tts_alert_unavailable', null, { reason });
      }
    }
    return null;
  }
}
async function renderSpeech(text, { langInfo, policy, gate, providers } = {}) {
  const chunk = speechChunk(text, config.tts.maxChars);
  if (chunk.length < 2) throw ttsFault('invalid_audio');
  if (!withinQuota(chunk.length)) throw ttsFault('quota');
  const code = policy?.language || (langInfo?.code === 'roman-ur' ? 'ur' : langInfo?.code) || 'en';
  let last = 'unsupported_voice';
  for (const provider of config.tts.providers) {
    try {
      const result = await probeSpeech(provider, code, chunk, { gate, providers, legacy: !policy });
      bumpUsage('tts_chars', chunk.length);
      mediaUsage('voice', provider, result.model, {
        input: Math.ceil(chunk.length / 4),
        estimated: true,
        protectedCall: !!policy,
      });
      return result;
    } catch (err) {
      const reason = ttsReason(err);
      logEvent('tts_error', null, {
        provider: ['edge', 'groq'].includes(provider) ? provider : 'unknown',
        reason,
      });
      if (reason !== 'unsupported_voice') last = reason;
      // A missing mapping, missing key or open provider gate made no billable request.
      if (err.attempted)
        mediaUsage('voice', provider, null, { error: 'provider_error', protectedCall: !!policy });
    }
  }
  throw ttsFault(last);
}
export function synthesize(text, options = {}) {
  return trackSpeech(text, options, () => renderSpeech(text, options));
}

/**
 * The spoken version of a reply: whole sentences, cut so the note stays under
 * ~20 seconds. What does not fit is not lost — the caller sends it as text.
 * Numbers and prices are kept in the spoken part; they are what people listen
 * for twice.
 */
export function speechTextFor(text, { maxSeconds = config.tts.maxSeconds, langInfo = null, wholeOnly = false } = {}) {
  const clean = forSpeech(text);
  const limit = Math.max(5, Number(maxSeconds) || 20);
  if (estimateSeconds(clean) <= limit) return clean;
  if (wholeOnly) return null;
  const parts = clean.split(/(?<=[.!?۔])\s+/);
  let out = '';
  for (const p of parts) {
    const next = out ? `${out} ${p}` : p;
    if (estimateSeconds(next) > limit) break;
    out = next;
  }
  if (!out) {
    // A single monster sentence: cut on a word boundary rather than send
    // nothing.
    const words = clean.split(/\s+/);
    out = '';
    for (const w of words) {
      const next = out ? `${out} ${w}` : w;
      if (estimateSeconds(next) > limit) break;
      out = next;
    }
  }
  return out.trim() || clean.slice(0, 180);
}

/** Estimate for a language, if the caller has one. */
export function buildVoiceNote(text, options = {}) {
  return trackSpeech(text, options, () => makeNote(text, options));
}
async function makeNote(text, options) {
  const { policy } = options;
  const cap = Math.max(1, config.tts.maxSeconds);
  if ((billedWorker() || policy) && !hasFfmpeg()) throw ttsFault('conversion');
  if (billedWorker() && !admit('voice', Math.ceil(cap))) throw ttsFault('quota');
  const audio = await renderSpeech(text, options);

  if (hasFfmpeg()) {
    const input = tempFile(audio.ext, 'tts');
    const output = tempFile('ogg', 'tts');
    try {
      fs.writeFileSync(input, audio.buffer, { mode: 0o600 });
      await toOggOpus(input, output, { maxSeconds: policy || billedWorker() ? cap : null });
      if (fs.existsSync(output)) {
        const buffer = fs.readFileSync(output);
        return {
          provider: audio.provider,
          payload: {
            audio: buffer,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true,
            seconds: policy ? Math.min(cap, estimateSeconds(text)) : estimateSeconds(text),
          },
        };
      }
    } catch (err) {
      logEvent('tts_convert_error', null, { reason: 'conversion' });
    } finally {
      cleanupPath(input);
      cleanupPath(output);
    }
  }

  if (policy || billedWorker()) throw ttsFault('conversion');
  // No ffmpeg: send as a playable audio file (WhatsApp shows a player, not PTT)
  return {
    provider: audio.provider,
    payload: {
      audio: audio.buffer,
      mimetype: audio.ext === 'wav' ? 'audio/wav' : 'audio/mpeg',
      ptt: false,
      fileName: `voice-reply.${audio.ext}`,
      seconds: estimateSeconds(text),
    },
  };
}

export function estimateSeconds(text) {
  const words = String(text || '')
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(2, Math.round(words / 2.6));
}

const VOICE_REQUEST_RE =
  /\b(voice ?note|voice ?message|audio ?(note|message)?|send (me )?(a )?voice|bol ?kar|bol ?ke|sunao|suna ?do|speak (it|to me)|say it|record(ing)?|awaz|awaaz|samajh nahi aa raha|can'?t read)\b/i;

export function wantsVoice(text = '') {
  return VOICE_REQUEST_RE.test(String(text));
}

/**
 * @param {object} opts
 * @param {'off'|'on_request'|'match_voice'|'always'} [opts.mode]
 * @param {boolean} [opts.clientSentVoice] client sent a voice note
 * @param {string} [opts.text] what the client wrote
 */
export function shouldSpeak({ mode, clientSentVoice = false, text = '', firstMessage = false }) {
  if (!requested()) return false;
  const m = normalizeMode(mode || config.tts.mode);
  const asked = wantsVoice(text);
  if (m === 'always') return true;
  if (m === 'match_voice') return clientSentVoice || asked || (firstMessage && config.tts.greetVoice);
  if (m === 'on_request') return asked;
  return false;
}

/** `match` / `match-voice` / `match_voice` all mean the same thing. */
export function normalizeMode(mode) {
  const m = String(mode || '')
    .toLowerCase()
    .trim();
  if (m === 'match' || m === 'match-voice') return 'match_voice';
  if (m === 'request' || m === 'on-request') return 'on_request';
  if (m === 'never' || m === 'none' || m === 'no') return 'off';
  return m;
}

export function ttsStatus() {
  return {
    enabled: ttsEnabled(),
    breaker: ttsBreaker(),
    mode: config.tts.mode,
    providers: config.tts.providers,
    ffmpeg: hasFfmpeg(),
    usedChars: getUsage().tts_chars,
    limit: config.limits.dailyTtsChars,
  };
}

export default {
  synthesize,
  buildVoiceNote,
  ttsEnabled,
  shouldSpeak,
  wantsVoice,
  ttsStatus,
  speechTextFor,
  normalizeMode,
};
