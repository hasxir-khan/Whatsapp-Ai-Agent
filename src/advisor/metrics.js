// Source ledger for the advisor. No message text, contact lists, receipts or
// attribution headlines cross this boundary. A missing input has a named source
// and a null value, exactly like a zero denominator (not a zero percent rate).
import * as db from '../utils/db.js';
import { profile, business } from '../services/profile.js';
import { funnel } from '../services/growthDashboard.js';
import { accuracyReport } from '../services/accuracy.js';
import { avgFirstResponseMinutes } from '../services/analystAgent.js';
import { listGoals, goalProgress } from '../services/goals.js';
import { configuredDiscountCap, marginCeiling } from '../services/marketing.js';
import { localDateString, midnight, shiftDay } from '../services/reportCalendar.js';
import { baseCurrency, findItem, ownerCatalog, safeName } from './catalog.js';
import * as m from './math.js';

export function windows(now, month = false) {
  const tz = business().timezone || 'UTC',
    today = localDateString(now, tz);
  const until = month ? today.slice(0, 7) + '-01' : shiftDay(today, -((new Date(today).getUTCDay() + 6) % 7));
  const before = (d) => (month ? shiftDay(d, -1).slice(0, 7) + '-01' : shiftDay(d, -7));
  const start = before(until),
    previous = before(start);
  return {
    start,
    last: shiftDay(until, -1),
    from: midnight(start, tz),
    to: midnight(until, tz),
    prevFrom: midnight(previous, tz),
  };
}
const counts = (window) => Object.fromEntries(funnel(window).map((s) => [s.key, s.value]));
const threshold = () =>
  Number.isSafeInteger(profile().advisor?.minRecords)
    ? Math.max(1, Math.min(10000, profile().advisor.minRecords))
    : 5;
const fact = (key, value, source, unit = 'count', currency = null) => ({
  key,
  // A hand-edited profile is untrusted. No raw string can reach a model ledger.
  value:
    Number.isSafeInteger(value) && (unit !== 'money' || Object.hasOwn(m.exponents, currency)) ? value : null,
  source,
  unit,
  currency,
});
// Format hundredths without a floating point conversion back into money.
export function showValue(f) {
  if (f.value === null) return '—';
  if (f.unit === 'money') return (f.value < 0 ? '−' : '') + m.formatMinor(Math.abs(f.value), f.currency);
  if (['bps', 'ratio', 'hundredths'].includes(f.unit)) {
    const n = f.unit === 'ratio' ? 10000 : 100,
      places = n === 100 ? 2 : 4;
    const s = String(Math.abs(f.value)).padStart(places + 1, '0');
    return (
      (f.value < 0 ? '−' : '') +
      s.slice(0, -places) +
      (Number(s.slice(-places)) ? '.' + s.slice(-places).replace(/0+$/, '') : '') +
      { bps: '%', ratio: '×', hundredths: '' }[f.unit]
    );
  }
  return String(f.value);
}
function sumMoney(rows, currency) {
  let total = 0n;
  for (const row of rows) {
    const n = m.minor(row.total, row.currency);
    if (row.currency !== currency || n === null) return null;
    total += BigInt(n);
  }
  return Number.isSafeInteger(Number(total)) ? Number(total) : null;
}
const sourceKey = (s, w) => `advisor.spend.${s}.${w.start}.${w.last}`;
// Spend is entered for one tracked source and the displayed completed week or
// month. A later period cannot silently inherit it. No platform ad APIs.
export function enterSpend(source, amount, currency, w) {
  if (
    !safeName(source) ||
    !/^[-a-z0-9]{1,32}$/.test(source) ||
    !db.get('SELECT 1 FROM tracked_sources WHERE source=?', [source])
  )
    return false;
  const spend = m.minor(amount, currency);
  if (spend === null) return false;
  db.setSetting(sourceKey(source, w), { spend, currency });
  return true;
}
function sourceNames() {
  return db
    .all('SELECT DISTINCT source FROM tracked_sources ORDER BY source')
    .map((x) => x.source)
    .filter((s) => safeName(s) && /^[a-z][a-z0-9-]{0,31}$/.test(s));
}
function channelFacts(w, requested, sources) {
  const selected = requested
    ? sources.find((s) => s === requested)
    : sources.find((s) => db.getSetting(sourceKey(s, w))) || sources[0];
  if (!selected)
    return {
      context: null,
      facts: [
        fact('cpl', null, 'tracked_sources + entered spend', 'money'),
        fact('roas', null, 'contact_sources + orders + entered spend', 'ratio'),
      ],
    };
  const entry = db.getSetting(sourceKey(selected, w)),
    cur = entry?.currency || baseCurrency();
  const leads = db.get(
    `SELECT COUNT(DISTINCT l.number) n FROM leads l JOIN contact_sources c ON c.number=l.number
    WHERE c.source=? AND c.created_at<=l.created_at AND l.created_at>=? AND l.created_at<?`,
    [selected, w.from, w.to],
  ).n;
  const orders = db.all(
    `SELECT o.total,o.currency FROM orders o WHERE o.status IN ('paid','delivered') AND o.created_at>=? AND o.created_at<?
    AND EXISTS (SELECT 1 FROM contact_sources c WHERE c.source=? AND (o.chat=c.number OR o.chat=c.number||'@s.whatsapp.net') AND c.created_at<=o.created_at)`,
    [w.from, w.to, selected],
  );
  const revenue = sumMoney(orders, cur),
    r = m.channelReturn(entry?.spend, leads, revenue);
  return {
    context: selected,
    facts: [
      fact('spend', entry?.spend, 'owner: source spend', 'money', cur),
      fact('sourceLeads', leads, 'contact_sources × leads'),
      fact('cpl', r.cpl, 'spend / attributed leads', 'money', cur),
      fact('roas', r.roasBps, 'attributed paid order value / spend', 'ratio'),
      fact('attributed', revenue, 'contact_sources × orders', 'money', cur),
    ],
  };
}
function customerValue(w, cur) {
  const rows = db.all(
    `SELECT total,currency FROM orders WHERE created_at>=? AND created_at<? AND status IN ('paid','delivered')`,
    [w.from, w.to],
  );
  const buyers = db.get(
    `SELECT COUNT(*) n, COALESCE(SUM(sales>1),0) repeaters FROM
    (SELECT COUNT(*) sales FROM orders WHERE created_at>=? AND created_at<? AND status IN ('paid','delivered')
    AND COALESCE(chat,'')!='' GROUP BY substr(chat,1,instr(chat||'@','@')-1))`,
    [w.from, w.to],
  );
  const missing = db.get(
    "SELECT 1 FROM orders WHERE created_at>=? AND created_at<? AND status IN ('paid','delivered') AND COALESCE(chat,'')='' LIMIT 1",
    [w.from, w.to],
  );
  const r = m.repeatValue(missing ? null : buyers.n, buyers.repeaters, sumMoney(rows, cur));
  return [
    fact('repeatRate', r.repeatBps, 'repeat buyers / buyers in window', 'bps'),
    fact('buyerValue', r.value, 'paid order value / buyers in window', 'money', cur),
  ];
}
function receivables(now, cur) {
  const rows = db.all(
    `SELECT total,paid_amount,currency,created_at FROM orders WHERE status='awaiting_payment' AND created_at<=?`,
    [now.toISOString()],
  );
  const tz = business().timezone || 'UTC';
  const { buckets, unknown } = m.ageing(
    rows.map((o) => ({
      since: Number.isFinite(Date.parse(o.created_at)) ? localDateString(new Date(o.created_at), tz) : null,
      total: o.currency === cur ? m.minor(o.total, cur) : null,
      paid: m.minor(o.paid_amount, o.currency),
    })),
    localDateString(now, tz),
  );
  return Object.entries(buckets).map(([k, v]) =>
    fact(k, unknown ? null : v, 'awaiting_payment: total − paid_amount, age since order', 'money', cur),
  );
}
export function metrics({ intent, itemHint = '', month = false, source = '', now = new Date() }) {
  const w = windows(now, month),
    f = counts(w),
    min = threshold(),
    records = f.conversations;
  const data = [fact('chats', records, 'messages: distinct inbound contacts')];
  const out = { window: w, min, records, thin: records < min, facts: data, context: null };
  if (out.thin) return out;
  const prev = counts({ from: w.prevFrom, to: w.from }),
    cfg = profile().advisor || {},
    cur = baseCurrency();
  const more = (...args) => data.push(fact(...args));
  const money = (k, v, s, c) => more(k, v, s, 'money', c);
  if (['pricing', 'offer', 'promote', 'bundle', 'restock'].includes(intent)) {
    const items = ownerCatalog();
    let i = findItem(itemHint, items);
    if (intent === 'restock' && !itemHint && !i) {
      // Only compare items with both stock and a computable reorder point.
      i =
        items
          .map((item) => ({ item, point: m.reorder({ ...item.stockInputs, stock: item.stock }).point }))
          .filter((x) => x.point !== null && Number.isSafeInteger(x.item.stock))
          .sort((a, b) => a.item.stock - a.point - (b.item.stock - b.point))[0]?.item || null;
    }
    const c = i?.currency || cur;
    out.context = i?.name || null;
    const u = m.unitEconomics(i?.price, i?.cost);
    if (intent === 'restock') {
      const r = m.reorder({ ...i?.stockInputs, stock: i?.stock });
      more('stock', i?.stock, 'catalog.stock');
      more('point', r.point, 'ceil(units × leadDays / days) + safety');
      more('cover', r.coverHundredths, 'stock × observed days / units', 'hundredths');
    } else {
      money('price', i?.price, 'catalog: fixed item price', c);
      money('cost', i?.cost, 'catalog: unit cost', c);
      more('margin', u.marginBps, '(price − cost) / price', 'bps');
      if (intent === 'offer') {
        const cap = m.basisPoints(configuredDiscountCap()),
          capMargin = marginCeiling(items),
          requested = m.basisPoints(cfg.testDiscountPercent);
        const room = m.marginRoom(i?.price, i?.cost, cap);
        const allowed = room === null ? null : Math.min(room, capMargin === null ? 10000 : capMargin * 100);
        const r =
          requested > 0 && allowed !== null && requested <= allowed
            ? m.discountVolume(i.price, i.cost, requested, cfg.baseUnits)
            : null;
        more('cap', allowed, 'lower of owner limit and margin headroom', 'bps');
        more('testDiscount', r ? requested : null, 'owner scenario: testDiscountPercent', 'bps');
        more('baseUnits', cfg.baseUnits, 'owner scenario: baseUnits');
        more(
          'extraUnits',
          r?.extraUnits,
          'ceil(old contribution × base units / new contribution) − base units',
        );
      } else if (intent === 'bundle') {
        const other = findItem(cfg.bundleWith, items),
          b = i && other && other !== i ? m.bundle([i, other]) : null;
        money('bundlePrice', b?.price, 'sum of two configured catalog prices', c);
        money('bundleCost', b?.cost, 'sum of two configured unit costs', c);
      } else if (intent === 'pricing') {
        more('markup', u.markupBps, '(price − cost) / cost', 'bps');
        more(
          'breakEven',
          m.breakEven(
            m.minor(cfg.fixedCost, (cfg.fixedCostCurrency || cur) === c ? c : null),
            i?.price,
            i?.cost,
          ),
          'ceil(fixedCost / unit contribution)',
        );
        const ladder = i?.group ? m.ladder(items.filter((x) => x.group === i.group)) : null;
        for (const [n, key] of ['good', 'better', 'best'].entries())
          money(key, ladder?.[n].price, 'same pricingGroup: ordered catalog prices', c);
      }
    }
  } else if (intent === 'channels') {
    const names = sourceNames(),
      rows = source ? [] : names.map((s) => channelFacts(w, s, names));
    const roas = (r) => r.facts.find((f) => f.key === 'roas')?.value ?? -1;
    rows.sort((a, b) => roas(b) - roas(a));
    const r = rows[0] || channelFacts(w, source, names);
    out.context = r.context;
    data.push(...r.facts);
    out.comparisons = rows
      .slice(1, 3)
      .map((x) => ({ context: x.context, facts: x.facts.filter((f) => ['cpl', 'roas'].includes(f.key)) }));
  } else if (intent === 'receivables') data.push(...receivables(now, cur));
  else if (intent === 'repeat') data.push(...customerValue(w, cur));
  else {
    more('priorChats', prev.conversations, 'prior period inbound contacts');
    more('leads', f.leads, 'leads.created_at');
    more('orders', f.orders, 'orders: not cancelled');
    more('previous', prev.orders, 'prior period orders');
    more('delta', m.trend(f.orders, prev.orders).changeBps, 'orders change / prior orders', 'bps');
    more('quotes', f.quotes, 'events: quote_sent or quote_built');
    more('paid', f.paid, 'orders: paid or delivered');
    more('leadRatio', m.rate(f.leads, records), 'period leads / conversations (not cohort)', 'bps');
    more('paidRatio', m.rate(f.paid, f.orders), 'period paid / orders', 'bps');
    more('quoteRatio', m.rate(f.quotes, f.leads), 'period quote events / leads', 'bps');
    more('orderRatio', m.rate(f.orders, f.quotes), 'period orders / quote events', 'bps');
    more('reviewRatio', m.rate(f.reviewed, f.paid), 'period rated reviews / paid orders', 'bps');
    more('response', avgFirstResponseMinutes(w.from, w.to), 'analyst: first assistant reply, minutes');
    const h = accuracyReport({ from: w.from, to: w.to, now, trend: false }).metrics.find(
      (x) => x.key === 'handoffs',
    );
    more('handoffs', h?.count, 'accuracy: handoff events');
    const goal = listGoals({ status: 'active' }).find((g) => g.metric === 'orders');
    if (goal)
      more('goal', goalProgress(goal, { now }).percent, 'orders goal: current / target × 100', 'percent');
  }
  return out;
}
