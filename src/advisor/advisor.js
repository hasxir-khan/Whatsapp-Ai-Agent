import * as db from '../utils/db.js';
import { featureOn, profile } from '../services/profile.js';
import { hasLLM, chat } from '../core/llm.js';
import { fenceUntrusted, detectInjection } from '../core/injection.js';
import { defaultLang, catalogCaption } from '../services/contentAgent.js';
import { eligiblePlaybook, mentionedItem } from '../playbooks/runtime.js';
import { metrics, showValue, enterSpend, windows } from './metrics.js';
import { remember, recall } from './history.js';
import { tr } from './copy.js';

export const commands = new Set([
  'advise',
  'diagnose',
  'pricing',
  'promote',
  'restock',
  'channels',
  'offer',
  'plan',
]);
const scope =
  /\b(trad(e|ing) signals?|trading|forex|crypto|bitcoin|investment|invest(ing|ments?)?|stocks|stock market|stock picks?|share prices?|buy shares?|sell shares?|equities|portfolio|legal|lawyer|litigation|tax(es|ation)?|customs?|tariffs?|medical|medicin(e|al)|dosage|diagnose my|prescri\w*|ilaaj|ilaj|qanoon\w*|wakeel|sarmaya kari)\b|سرمایہ کاری|شیئر|ٹریڈنگ|قانون|وکیل|ٹیکس|کسٹم|طبی|علاج|دوا|تشخیص.*مریض/i;
const deceptive =
  /fake (?:reviews?|testimonial|urgency|scarcity)|invent(?:ed)? (?:reviews?|prices?|competitors?|statistics)|guarantee(?:d)? (?:growth|sales|return)|number one|false (?:urgency|scarcity)|unverifiable best|without (?:permission|consent|opt.in)|spam|bina ijazat|jho[ot]+[ai]|جعلی|جھوٹ|بغیر اجازت/i;
const topics = [
  ['receivables', /receivable|ageing|aging|payment|outstanding|baqay|adaigi|بقایا|ادائیگی/i],
  ['restock', /inventory|restock|reorder|supply|supplier|stock|maal|اسٹاک|سپلائر/i],
  ['bundle', /bundle|pair|jori|جوڑی|بنڈل/i],
  ['pricing', /pric|margin|markup|ladder|tiers?|break.even|lagat|qeemat|قیمت|لاگت|منافع/i],
  ['channels', /channel|source|cpl|roas|spend|zariya|zariye|ذریع|چینل|خرچ/i],
  ['repeat', /repeat|returning buyer|loyal|dobara khareed|دوبارہ خرید/i],
  ['promote', /promot|caption|tashheer|تشہیر/i],
  ['offer', /offer|discount|riayat|رعایت|پیشکش/i],
  ['plan', /plan|ram[az]+[da]+n|eid|wedding|school|season|mansuba|منصوب|رمضان|عید|شادی/i],
  [
    'funnel',
    /funnel|business|sales|orders?|leads?|diagnos|repl(y|ies)|enquir|conversion|karobaar|farokht|فروخت|کاروبار|آرڈر/i,
  ],
];
const bookIntent = {
  funnel: 'funnel',
  offer: 'offer',
  pricing: 'pricing',
  repeat: 'repeat',
  restock: 'restock',
  plan: 'plan',
  receivables: 'receivables',
  channels: 'channels',
  promote: 'promote',
  bundle: 'bundle',
};
const primary = {
  funnel: 'follow',
  offer: 'offerCheck',
  pricing: 'priceCheck',
  repeat: 'returnCheck',
  restock: 'countStock',
  plan: 'calendar',
  receivables: 'reconcile',
  channels: 'compare',
  promote: 'caption',
  bundle: 'priceCheck',
};
const display = {
  funnel: ['chats', 'leads', 'orders', 'paidRatio'],
  plan: ['orders', 'previous', 'delta', 'goal'],
  pricing: ['price', 'cost', 'margin', 'markup', 'breakEven'],
  offer: ['cost', 'cap', 'testDiscount', 'baseUnits', 'extraUnits'],
  promote: ['price', 'cost', 'margin'],
  bundle: ['price', 'bundlePrice', 'bundleCost'],
  channels: ['spend', 'sourceLeads', 'cpl', 'roas'],
  restock: ['stock', 'point', 'cover'],
  receivables: ['current', 'days1to30', 'days31to60', 'days61to90', 'over90'],
  repeat: ['repeatRate', 'buyerValue'],
};
const tracked = {
  funnel: 'paidRatio',
  plan: 'orders',
  pricing: 'margin',
  offer: 'extraUnits',
  promote: 'leads',
  bundle: 'bundleCost',
  channels: 'cpl',
  restock: 'cover',
  repeat: 'repeatRate',
  receivables: 'days31to60',
};
const assumed = new Set(['baseUnits', 'testDiscount', 'extraUnits', 'cover', 'point', 'breakEven']);
function langFor(q) {
  if (/[\u0600-\u06ff]/.test(q)) return 'ur';
  if (
    /\b(kya|kaise|meri|mere|mera|karun|qeemat|farokht|kitn[aiye]|chahiye|batao|jaye|karain|hai|hain)\b/i.test(
      q,
    )
  )
    return 'roman-ur';
  const s = String(
    profile().advisor?.language || profile().owner?.languages?.[0] || defaultLang(),
  ).toLowerCase();
  return s.startsWith('roman') ? 'roman-ur' : s.startsWith('ur') ? 'ur' : 'en';
}
function hypotheses(intent, fs) {
  const val = (k) => fs[k]?.value,
    known = (k) => val(k) != null;
  // Evidence can oppose a hypothesis. Never turn a missing counterfactual into
  // evidence for it. Downstream uses referenced fact IDs, never synthetic stats.
  const split = (title, k, condition) => ({
    title,
    for: known(k) && condition ? k : null,
    against: known(k) && !condition ? k : null,
  });
  if (['pricing', 'offer', 'bundle', 'promote'].includes(intent))
    return [split('costH', 'margin', val('margin') <= 0), split('scopeH', 'price', false)];
  if (intent === 'restock')
    return [
      split('stockH', known('point') ? 'stock' : '', val('stock') <= val('point')),
      split('peakH', 'cover', false),
    ];
  if (intent === 'channels')
    return [
      split('spendH', 'roas', val('roas') < 10000),
      split('linkH', 'sourceLeads', val('sourceLeads') === 0),
    ];
  if (intent === 'receivables')
    return [
      split('termH', 'over90', val('over90') > 0),
      split('paymentH', 'days1to30', val('days1to30') > 0),
    ];
  if (intent === 'repeat')
    return [split('repeatH', 'repeatRate', val('repeatRate') === 0), split('demandH', 'buyerValue', false)];
  return [
    split('demandH', 'priorChats', val('priorChats') > val('chats')),
    split('paymentH', 'paidRatio', val('paidRatio') < 10000),
  ];
}
function questions(intent, ctx, f) {
  const qs = [];
  if (['offer', 'bundle', 'pricing', 'promote', 'restock'].includes(intent) && !ctx) qs.push('qItem');
  if (qs.length) return qs; // identify the item before asking for its costs
  if (intent === 'restock') {
    if (f.cover.value === null) qs.push('qStock');
    if (f.point.value === null) qs.push('qSupplier');
  }
  if (f.price?.value === null) qs.push('qPrice');
  if (f.cost?.value === null) qs.push('qCost');
  if (intent === 'pricing' && f.breakEven?.value === null) qs.push('qFixed');
  if (intent === 'offer' && f.extraUnits?.value === null) qs.push('qOffer');
  if (intent === 'bundle' && f.bundlePrice?.value === null) qs.push('qPair');
  if (intent === 'channels') {
    if (!ctx) qs.push('qSource');
    if (f.spend?.value == null) qs.push('qSpend');
  }
  if (intent === 'receivables') qs.push('qTerms');
  if (!qs.length && ['repeat', 'funnel', 'plan'].includes(intent)) qs.push('qOutside');
  return qs.slice(0, 2);
}
const rankSystem =
  'You assist a business owner. Choose the most useful operator checklist, possible explanations and missing questions from the supplied keys. These are observations, not proof of causation. Return only JSON {"actions":[keys],"hypotheses":[keys],"questions":[keys]}. Reorder only. No free text, numbers, customer actions or tools.';
function exactOrder(a, b) {
  return (
    Array.isArray(a) && a.length === b.length && new Set(a).size === b.length && a.every((k) => b.includes(k))
  );
}
async function rank(menu, facts, intent, now, model) {
  if (!hasLLM()) return { menu, mode: 'no-key' };
  const max = profile().advisor?.dailyCalls ?? 3,
    key = 'advisor.attempts.' + now.toISOString().slice(0, 10);
  if (!Number.isSafeInteger(max) || max <= 0 || Number(db.getSetting(key, 0)) >= Math.min(max, 100))
    return { menu, mode: 'budget' };
  let used = false;
  // Synchronous reservation immediately before transport: failed, concurrent
  // and rotated-key attempts all count, never retry an advisor turn.
  const reserveAttempt = () => {
    const n = Number(db.getSetting(key, 0));
    if (used || !Number.isSafeInteger(n) || n >= Math.min(max, 100)) return false;
    used = true;
    db.setSetting(key, n + 1);
    return true;
  };
  try {
    const input = {
      intent,
      menu,
      metrics: Object.fromEntries(facts.map((f) => [f.key, { value: f.value, unit: f.unit }])),
    };
    const r = await model({
      system: rankSystem,
      messages: [
        {
          role: 'user',
          content: fenceUntrusted(JSON.stringify(input), { label: 'AGGREGATES', maxChars: 2600 }),
        },
      ],
      json: true,
      small: true,
      maxTokens: 160,
      timeoutMs: 8000,
      agent: 'advisor',
      reserveAttempt,
    });
    const chosen = JSON.parse(r.text);
    if (Object.keys(chosen).length !== 3 || !Object.entries(menu).every(([k, v]) => exactOrder(chosen[k], v)))
      throw Error();
    return { menu: chosen, mode: 'model' };
  } catch {
    return { menu, mode: 'fallback' };
  }
}
export async function advise({
  cmd = 'diagnose',
  args = [],
  now = new Date(),
  model = chat,
  persist = true,
} = {}) {
  if (!featureOn('advisor') || !commands.has(cmd)) return null;
  const q = args.join(' ').trim(),
    lang = langFor(q),
    t = (k) => tr(lang, k);
  const stop = (key, reason) => {
    const p = { lang, reason, text: 'UNKNOWN · ' + t(key), actions: [] };
    if (persist) remember(p, { now });
    return p;
  };
  if (q.length > 600 || detectInjection(q).found) return stop('unsafe', 'injection');
  if (scope.test(q)) return stop('scope', 'scope');
  if (deceptive.test(q)) return stop('honest', 'deceptive');
  if (cmd === 'advise' && /^(more|tafseel|تفصیل)$/i.test(q))
    return { text: db.getSetting('advisor.detail') || 'UNKNOWN · ' + t('unsupported'), actions: [] };
  const clean = q.replace(/\s*--more\b/g, '').trim();
  const intent =
    cmd === 'advise' ? topics.find(([, re]) => re.test(clean))?.[0] : cmd === 'diagnose' ? 'funnel' : cmd;
  if (!intent) return stop('unsupported', 'scope');
  const month = /\bmonth\b|mahin|ماہ/i.test(clean),
    itemHint = ['restock', 'pricing', 'promote'].includes(cmd) ? clean : mentionedItem(clean);
  if (cmd === 'channels' && args[0] === 'spend') {
    const [, source, amount, currency, period] = args;
    if (
      !persist ||
      !['week', 'month'].includes(period) ||
      args.length !== 5 ||
      !enterSpend(source, amount, currency, windows(now, period === 'month'))
    )
      return { text: 'UNKNOWN · .channels spend <source> <amount> <currency> week|month', actions: [] };
  }
  const source =
    cmd === 'channels'
      ? args[0] === 'spend'
        ? args[1]
        : clean.replace(/\b(?:week|month)\b/g, '').trim()
      : '';
  const m = metrics({ intent, itemHint, month, source, now }),
    { start, last } = m.window,
    windowLabel = `${start} → ${last}`;
  const book = eligiblePlaybook({ stage: 'advisor', intent: bookIntent[intent], lang, itemHint });
  const citation = book ? `PLAYBOOK ${book.ref} · ${book.guidance}` : null;
  if (m.thin) {
    const text = [
      `DATA · ${t('thin')}: ${m.records} / ${m.min} (${windowLabel}).`,
      citation || `UNKNOWN · ${t('noBook')}`,
    ].join('\n');
    const p = {
      lang,
      intent,
      window: m.window,
      min: m.min,
      thin: true,
      mode: 'thin',
      text,
      book,
      facts: m.facts,
      actions: [],
      questions: [],
    };
    if (persist) remember(p, { now });
    return p;
  }
  const fs = Object.fromEntries(m.facts.map((f) => [f.key, f])),
    hs = hypotheses(intent, fs),
    qs = questions(intent, m.context, fs);
  const second = {
    funnel: 'calendar',
    plan: 'follow',
    pricing: 'offerCheck',
    offer: 'priceCheck',
    promote: 'compare',
    bundle: 'caption',
    channels: 'linkAudit',
    restock: 'supplierCheck',
    receivables: 'termsCheck',
    repeat: 'follow',
  };
  const first = primary[intent],
    actionKeys = qs.some((k) => !['qOutside', 'qTerms', 'qFixed'].includes(k))
      ? ['collect', first]
      : [first, second[intent]];
  const { menu, mode } = await rank(
    { actions: actionKeys, hypotheses: hs.map((h) => h.title), questions: qs },
    m.facts,
    intent,
    now,
    model,
  );
  if (!featureOn('advisor')) return null; // a lease/flag can change while the request is in flight
  const label = (f) => (f.value === null ? 'UNKNOWN' : assumed.has(f.key) ? 'ESTIMATE' : 'DATA');
  const fv = (k) => `${t(k)} ${showValue(fs[k])}`;
  const linesFor = (keys) =>
    ['DATA', 'ESTIMATE', 'UNKNOWN'].flatMap((l) => {
      const a = keys.filter((k) => fs[k] && label(fs[k]) === l);
      return a.length
        ? [`${l} · ${l === 'ESTIMATE' ? t('scenario') + ': ' : ''}${a.map(fv).join(' · ')}`]
        : [];
    });
  const evidence = (k) => (k ? `${label(fs[k])} ${fv(k)}` : `UNKNOWN ${t('noCounter')}`);
  const explanations = menu.hypotheses.map((k) => {
    const h = hs.find((x) => x.title === k);
    return `ESTIMATE · ${t(k)} + ${evidence(h.for)}; − ${evidence(h.against)}`;
  });
  const comparisons = (m.comparisons || []).flatMap((row) =>
    row.facts.map((f) => `${label(f)} · ${row.context}: ${t(f.key)} ${showValue(f)}`),
  );
  const show =
    intent === 'pricing' && /ladder|tiers?/i.test(clean)
      ? ['price', 'good', 'better', 'best']
      : display[intent];
  const factsText = [...linesFor(show), ...comparisons].join('\n');
  const prev = recall(intent, now, { measure: persist });
  const actions = menu.actions.map((key, index) => {
    const metric = tracked[intent],
      effort = ['calendar', 'compare'].includes(key) ? 'medium' : 'low',
      risk = key === 'offerCheck' ? 'medium' : 'low';
    const title = t(key),
      line = `ESTIMATE · ${index + 1}. ${title} (${t('assume')}: ${t('effort')} ${t(effort)}, ${t('risk')} ${t(risk)}; ${t('metric')}: ${t(metric)})`;
    const draft = [
      `ESTIMATE · ${title}`,
      factsText,
      key === 'calendar' ? `ESTIMATE · ${t('seasonNote')}` : null,
      key === 'caption' && m.context && fs.price?.value != null
        ? `DATA · ${catalogCaption({ name: m.context, priceText: showValue(fs.price) })}`
        : null,
      ...menu.questions.slice(0, 1).map((k) => 'UNKNOWN · ' + t(k)),
    ]
      .filter(Boolean)
      .join('\n');
    return { key, title, metric, line, draft, why: [explanations[0], factsText].join('\n') };
  });
  const text = [
    `UNKNOWN · ${t(intent)}${m.context ? ' — ' + m.context : ''}`,
    `DATA · ${windowLabel}`,
    factsText,
    ...explanations,
    ...menu.questions.map((k) => 'UNKNOWN · ' + t(k)),
    ...actions.map((a) => a.line),
    `ESTIMATE · ${t('experiment')} .do 1`,
    citation || (featureOn('playbooks') ? `UNKNOWN · ${t('noApproved')}` : null),
    intent === 'receivables' ? `UNKNOWN · ${t('specialist')}` : null,
    prev ? `DATA · ${t('prior')}: A ${prev.a.join('/')}, B ${prev.b.join('/')}. ${t(prev.verdict)}` : null,
  ]
    .filter(Boolean)
    .join('\n');
  const details = [text, ...m.facts.map((f) => `${label(f)} · ${fv(f.key)} ← ${f.source}`)].join('\n');
  const p = {
    window: m.window,
    comparisons: m.comparisons,
    text: q.includes('--more') ? details : text,
    details,
    mode,
    intent,
    lang,
    thin: false,
    facts: m.facts,
    book,
    questions: menu.questions,
    hypotheses: hs,
    actions,
    prior: prev,
  };
  if (persist) remember(p, { now });
  return p;
}
