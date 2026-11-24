import { wireTransport, customerPayload } from './replyDelivery.js';
import { accepted, noteAccepted } from './traffic.js';
// A property of a new contact, not the prompt or the message history (which
// may be pruned). The notice goes on the wire AFTER humanizer polishing and in
// front of the very first reply, including deterministic and media replies.
import { config } from '../config/env.js';
import { get, run } from '../utils/db.js';
import { detectLanguage, languageInfo } from './language.js';
const lines = {
  en: 'You’re chatting with this business’s AI assistant.',
  ur: 'آپ اس کاروبار کے اے آئی اسسٹنٹ سے بات کر رہے ہیں۔',
  'roman-ur': 'Aap is business ke AI assistant se baat kar rahe hain.',
  hi: 'आप इस व्यवसाय के एआई सहायक से बात कर रहे हैं।',
  ps: 'تاسو د دې سوداګرۍ د مصنوعي ځیرکتیا له مرستیال سره خبرې کوئ.',
  ar: 'أنت تتحدث مع مساعد الذكاء الاصطناعي لهذا النشاط التجاري.',
};
const enabled = () => config.owner.profile?.bot?.firstReplyDisclosure === true;
export function firstNoticeLanguage(text) {
  if (!enabled()) return null;
  return detectLanguage(text || '').code || 'unknown';
}
// Bind a pending introduction to the chosen voice language, not an acoustic
// label or the script guessed from a short companion line. Never re-arm a notice.
export function bindVoiceNotice(number, policy) {
  if (!enabled() || !policy?.language || !policy.code) return;
  run('UPDATE contacts SET ai_notice_language=? WHERE number=? AND ai_notice_language IS NOT NULL', [
    'voice:' + policy.code, number,
  ]);
}
// Internal to one transport call. Never serialize a decorated reply in the Cloud
// hold queue or substitute it into a fixed, approved out-of-window template.
const originals = new WeakMap();
export const originalBeforeNotice = (p) => originals.get(p);
const pending = new Map();
export const needsTextNotice = (jid) =>
  enabled() && !!get('SELECT 1 FROM contacts WHERE jid=? AND ai_notice_language IS NOT NULL', [jid]);
export async function sendWithDisclosure(sock, jid, payload) {
  payload = customerPayload(jid, payload);
  const send = async (p) => {
    const result = await wireTransport(sock).sendMessage(jid, p);
    noteAccepted(jid, p, result); // also covers raw sockets; native transports are idempotent by wire id
    return result;
  };
  if (!enabled() || !(payload?.text || payload?.audio || payload?.image || payload?.video || payload?.document))
    return send(payload);
  // Only the private customer JID stamped at inbound contact creation is eligible.
  const row = () =>
    get(
      'SELECT number,ai_notice_language AS lang FROM contacts WHERE jid=? AND ai_notice_language IS NOT NULL LIMIT 1',
      [jid]
    );
  if (!row()) return send(payload);
  const prev = pending.get(jid) || Promise.resolve();
  const turn = prev
    .catch(() => {})
    .then(async () => {
      const r = row();
      if (!r) return send(payload);
      const voice = r.lang.startsWith('voice:') && r.lang.slice(6);
      const guessed =
        voice ||
        (Object.hasOwn(lines, r.lang) ? r.lang : detectLanguage(payload.text || payload.caption || '').code);
      const lang = voice || (Object.hasOwn(lines, guessed) ? guessed : 'en');
      let intro = lines[lang];
      if (!intro && voice) {
        const { mediaLine } = await import('./mediaReplies.js');
        intro = await mediaLine('introduction', { ...languageInfo(lang), language: lang });
        if (!intro) throw Error('first_notice_translation_unavailable');
      }
      const ownerNote = config.owner.profile.bot.firstReplyNote?.[lang];
      const line =
        intro + (typeof ownerNote === 'string' && ownerNote.trim() ? ' ' + ownerNote.trim().slice(0, 120) : '');
      const field = payload.text
        ? 'text'
        : payload.image || payload.video || payload.document
          ? 'caption'
          : null;
      if (!field) throw Error('first_notice_requires_text');
      const first = { ...payload, [field]: [line, payload[field]].filter(Boolean).join('\n\n') };
      if (sock.kind === 'cloud') originals.set(first, payload);
      const result = await send(first);
      if (!accepted(result)) return result;
      run('UPDATE contacts SET ai_notice_language=NULL WHERE number=?', [r.number]);
      return result;
    });
  pending.set(jid, turn);
  try {
    return await turn;
  } finally {
    if (pending.get(jid) === turn) pending.delete(jid);
  }
}
