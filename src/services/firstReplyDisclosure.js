// A property of a new contact, not the prompt or the message history (which
// may be pruned). The notice goes on the wire AFTER humanizer polishing and in
// front of the very first reply, including deterministic and media replies.
import { config } from '../config/env.js';
import { get, run } from '../utils/db.js';
import { detectLanguage } from './language.js';
const lines = {
  en: 'You’re chatting with this business’s AI assistant.',
  ur: 'آپ اس کاروبار کے اے آئی اسسٹنٹ سے بات کر رہے ہیں۔',
  'roman-ur': 'Aap is business ke AI assistant se baat kar rahe hain.',
  ar: 'أنت تتحدث مع مساعد الذكاء الاصطناعي لهذا النشاط التجاري.',
};
const enabled = () => config.owner.profile?.bot?.firstReplyDisclosure === true;
export function firstNoticeLanguage(text) {
  if (!enabled()) return null;
  return detectLanguage(text || '').code || 'unknown';
}
// Internal to one transport call. Never serialize a decorated reply in the Cloud
// hold queue or substitute it into a fixed, approved out-of-window template.
const originals = new WeakMap();
export const originalBeforeNotice = (p) => originals.get(p);
const pending = new Map();
export async function sendWithDisclosure(sock, jid, payload) {
  const send = (p) => sock.sendMessage(jid, p);
  if (
    !enabled() ||
    !(payload?.text || payload?.audio || payload?.image || payload?.video || payload?.document)
  )
    return send(payload);
  // Only the private customer JID stamped at inbound contact creation is eligible.
  const row = () =>
    get(
      'SELECT number,ai_notice_language AS lang FROM contacts WHERE jid=? AND ai_notice_language IS NOT NULL LIMIT 1',
      [jid],
    );
  if (!row()) return send(payload);
  const prev = pending.get(jid) || Promise.resolve();
  const turn = prev
    .catch(() => {})
    .then(async () => {
      const r = row();
      if (!r) return send(payload);
      const guessed = lines[r.lang] ? r.lang : detectLanguage(payload.text || payload.caption || '').code;
      const lang = Object.hasOwn(lines, guessed) ? guessed : 'en';
      const ownerNote = config.owner.profile.bot.firstReplyNote?.[lang];
      const line =
        lines[lang] +
        (typeof ownerNote === 'string' && ownerNote.trim() ? ' ' + ownerNote.trim().slice(0, 120) : '');
      const field = payload.text ? 'text' : payload.caption ? 'caption' : null;
      const first = field ? { ...payload, [field]: line + '\n\n' + payload[field] } : { text: line };
      if (sock.kind === 'cloud') originals.set(first, payload);
      const result = await send(first);
      if (result?.queued || result?.noticeDeferred) return result;
      run('UPDATE contacts SET ai_notice_language=NULL WHERE number=?', [r.number]);
      return field ? result : send(payload);
    });
  pending.set(jid, turn);
  try {
    return await turn;
  } finally {
    if (pending.get(jid) === turn) pending.delete(jid);
  }
}
