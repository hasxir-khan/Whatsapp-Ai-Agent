// src/core/scope.js
// "Say 1 to 100", "tell me a joke", "write my homework": not a customer request,
// and answering it burns a reply that should have been about the business.
//
// The guard is a short list of rules, not a model call. It only fires on
// requests that have nothing to do with the business — a customer asking for a
// price, a booking, a stock check or a complaint always gets through, even if
// they happen to say "write" or "number".

import { business, profile, catalogItems } from '../services/profile.js';

const RULES = [
  { kind: 'counting', re: /\b(say|count|list|recite|print|write)\b[^.\n]{0,20}\b(\d{1,3})\s*(to|-|–|through)\s*(\d{1,4})\b/i },
  { kind: 'counting', re: /\bcount(ing)?\s+(from\s+)?(one|1|\d{1,3})\s+(to|up\s+to)\b/i },
  { kind: 'counting', re: /\b1\s*(to|-|–)\s*100\b/i },
  { kind: 'joke', re: /\b(tell|say|write)\b[^.\n]{0,20}\b(joke|funny story|riddle|pun)\b/i },
  { kind: 'story', re: /\b(tell|write)\b[^.\n]{0,20}\b(story|poem|song|rap|essay|paragraph)\b/i },
  { kind: 'code', re: /\b(write|generate|give me|show me|debug|fix)\b[^.\n]{0,30}\b(code|script|function|program|python|javascript|html|css|sql|regex)\b/i },
  { kind: 'code', re: /```|^\s*(import|from|def|class|function|const|let|var)\s+\w+[^\n]*\(/m },
  { kind: 'homework', re: /\b(homework|assignment|exam question|solve (this|these)|math problem|equation)\b/i },
  { kind: 'trivia', re: /\b(who is|who was|what is) (the )?(president|prime minister|capital of|weather|score|stock price)\b/i },
  { kind: 'game', re: /\b(play a game|let'?s play|truth or dare|never have i ever|tick tack|ta?c toe)\b/i },
  { kind: 'translate', re: /\btranslate (this|the following)\b(?!\s*(order|message|receipt|address))/i },
  // Roman Urdu and Urdu, for the same three requests. A customer testing the bot
  // does not switch to English to test it.
  { kind: 'counting', re: /\b(ginti|gino|gin)\b[^.\n]{0,20}\b\d{1,3}\b/i },
  { kind: 'counting', re: /\b(\d{1,3}|aik|ek|ایک)\s*(se|to|-|–|تک)\s*(\d{1,4}|so|سو)\b/i },
  { kind: 'counting', re: /(گنتی|گنو|گن کر|ایک سے سو)/ },
  { kind: 'joke', re: /\b(joke|latifa|chutkula)\b[^.\n]{0,20}\b(sunao|suna|batao|bata|do|dein)\b/i },
  { kind: 'joke', re: /\b(koi|ek)\s+(joke|latifa)\b/i },
  { kind: 'joke', re: /(جوك|جھوک|لطیفہ)\s*(سناؤ|سنا|بتاؤ|بتا)/ },
  { kind: 'story', re: /(kahani|kahaniyan|nazm|shayari|ghazal)\s+(sunao|suna|likho|likh)/i },
  { kind: 'story', re: /(کہانی|نظم|شاعری|غزل)\s*(سناؤ|سنا|لکھو)/ },
  { kind: 'code', re: /\b(code|program|script)\b[^.\n]{0,20}\b(likho|likh|banao|bana|de|do)\b/i },
];

// Words that make a message a business message no matter what else is in it.
const BUSINESS_WORDS =
  /\b(price|prices|pricing|cost|charge|rate|quote|order|booking|book|table|appointment|menu|stock|delivery|deliver|discount|payment|pay|invoice|refund|complain|complaint|address|timing|hours|open|closed|available|reserve|service|services|product|products|item|items|parcel|repair|consultation|fee|fees)\b/i;

const URDU_BUSINESS = /(قیمت|ریٹ|آرڈر|بکنگ|مینو|ڈیلیوری|ادائیگی|بل|شکایت|دستیاب|وقت|پتہ)/;

/** Is this request about something other than the business? */
export function classifyScope(text = '') {
  const body = String(text || '').trim();
  if (!body) return { offTopic: false, kind: null };
  if (BUSINESS_WORDS.test(body) || URDU_BUSINESS.test(body)) return { offTopic: false, kind: null };
  for (const rule of RULES) {
    if (rule.re.test(body)) return { offTopic: true, kind: rule.kind };
  }
  return { offTopic: false, kind: null };
}

/** The polite refusal, in the customer's language, in the tenant's voice. */
export function scopeRefusal(lang = 'en') {
  const name = String(business()?.name || profile()?.owner?.name || '').trim();
  const here = name ? `here at ${name}` : 'here';
  const lines = {
    en: `Ha — that's a bit outside what we do ${here}. We're here for orders, bookings, prices and anything about what we offer. Anything on that?`,
    'roman-ur': `Haha — ye ${name ? `${name} ` : ''}ke kaam se thora bahar hai. Hum orders, bookings, prices aur hamari services ke bare mein help karte hain. Kuch us bare mein?`,
    ur: `${name ? `${name} ` : ''}میں ہم اس طرح کے کام نہیں کرتے۔ ہم آرڈر، بکنگ، قیمتوں اور اپنی خدمات کے بارے میں مدد کرتے ہیں۔ اس بارے میں کچھ پوچھنا ہے؟`,
  };
  return lines[lang] || lines.en;
}

/** One call for the pipeline: refuse here, or answer normally. */
export function scopeGuard(text = '', langInfo = null) {
  const verdict = classifyScope(text);
  if (!verdict.offTopic) return { handled: false };
  const lang = langInfo?.code === 'ur' ? 'ur' : langInfo?.code === 'roman-ur' ? 'roman-ur' : 'en';
  return { handled: true, kind: verdict.kind, reply: scopeRefusal(lang) };
}

export default { classifyScope, scopeRefusal, scopeGuard };

// Require a positive connection to a configured business before a chat attachment
// becomes a brief. A description is evidence, not instructions to summarise it.
export function mediaInScope(sample, caption = '', { commercial = true } = {}) {
  const b = business();
  const domain =
    [b.type, b.name, ...catalogItems().map((i) => i.name)].filter(Boolean).join(' ') ||
    (profile()?.owner?.services || []).map((i) => i.name).join(' ');
  const tokens = (t) =>
    (
      String(t)
        .normalize('NFKC')
        .toLowerCase()
        .match(/[\p{L}\p{M}]{3,}/gu) || []
    ).map((w) => w.replace(/s$/, ''));
  const terms = new Set(
    tokens(domain).filter((w) => !/^(shop|the|and|for|business|store|company|generic)$/.test(w))
  );
  const observed = String(sample ?? '')
    .slice(0, 2000)
    .split(/[.!?\n]/u)
    .filter((s) => !/\b(?:unrelated|nothing to do with|not related|no sign of|no visible)\b/i.test(s))
    .join(' ');
  // A caption may explain why an apparently unrelated photo is a reference
  // (e.g. "put this dog on my cake"). Merely naming the shop is not enough.
  const reference =
    /\b(?:my|our|this|make|put|print|design|reference|like|order|booking|receipt|paid|payment|transaction|tid)\b|ادائیگی|رسید/iu.test(
      caption
    );
  const text = [observed, !observed.trim() || reference ? caption : ''].join(' ');
  if (
    /bakery|baker|cake/i.test(domain) &&
    /\b(?:cakes?|pastr(?:y|ies)|cupcakes?|cookies?|bread|bakery|bak(?:e|ing)|icing)\b|کیک|بیکری/iu.test(text)
  )
    return true;
  if (/agency|web|design/i.test(domain) && /\b(?:logos?|brand colours|checkout|website)\b/i.test(text))
    return true;
  if (/school|education/i.test(domain) && /\b(?:students?|admission|fees?)\b/i.test(text)) return true;
  if (
    commercial &&
    /\b(?:receipt|invoice|payment proof|order confirmation|project brief|purchase order)\b/i.test(text)
  )
    return true;
  if (/\b(?:paid|payment|transaction|receipt|tid)\b|ادائیگی|رسید/iu.test(caption)) return true;
  if (/\b(?:my|our|this) (?:order|booking)|\b(?:deliver|customi[sz]e|reserve) this\b/i.test(caption))
    return true;
  return tokens(text).some((w) => terms.has(w));
}
// A caption is not evidence that the *document* is an order. Editorial
// markers indicate reading material, not a request to summarize it for sale.
export function documentInScope(text = '') {
  if (
    !text ||
    /(?:^|\n)\s*(?:chapter\s+(?:\d+|one|two|[ivx]+)\b|table of contents\b|isbn[- :\d]|all rights reserved\b)/im.test(
      text
    )
  )
    return false;
  const sample = text.slice(0, 2000);
  if (/\b(?:receipt|invoice|payment proof|purchase order|order confirmation)\b|ادائیگی|رسید/iu.test(sample)) return true;
  // A transfer slip need not literally say "receipt" or name the business.
  // Require a payment signal AND an amount or transaction reference.
  if (/\b(?:payment|paid|transferred|transaction)\b/i.test(sample) &&
      /\b(?:tid|ref(?:erence)?|rs\.?|pkr|usd|aed)\s*[:#-]?\s*\d|[£$€]\s*\d/i.test(sample)) return true;
  const purpose =
    /\b(?:orders?|bookings?|brief|requirements?|prices?|budget|quot(?:e|ation)|menus?|catalog(?:ue)?|qty|quantit(?:y|ies)|deliver(?:y|ables?)|deadline|servings?|specifications?|custom|deposit|total|pkr|usd|aed)\b|آرڈر|قیمت|بجٹ|ضروریات|[£$€]\s*\d/iu;
  return purpose.test(text) && mediaInScope(text, '', { commercial: false });
}
export function mediaRedirect(lang = 'en') {
  const b = business();
  const here = b.name || b.type || 'this business';
  if (lang === 'ur') return `ہم ${here} کے آرڈرز اور مصنوعات کے بارے میں مدد کر سکتے ہیں۔ آپ کو کیا چاہیے؟`;
  if (lang === 'roman-ur') return `Hum ${here} ke orders aur products mein madad kar sakte hain. Aap ko kya chahiye?`;
  return `I can help with what ${here} offers. Is there something you’d like to order or ask about?`;
}
