// All public amount inputs/outputs are integer ISO minor units, rates are basis
// points (100 = 1%). null means unknown/undefined, never a manufactured zero.
import { exponents, formatMinor } from '../../platform/public/billing-money.js';
export { formatMinor, exponents };
const nat = (n) => Number.isSafeInteger(n) && n >= 0;
const safe = (n) => (Number.isSafeInteger(Number(n)) ? Number(n) : null);
export const minor = (value, currency) => fixedPoint(value, exponents[currency]);
export const basisPoints = (value) => fixedPoint(value, 2);
function fixedPoint(value, places) {
  if (!Number.isInteger(places) || !['number', 'string'].includes(typeof value)) return null;
  const m = /^(\d{1,13})(?:\.(\d+))?$/.exec(String(value).trim());
  if (!m || (m[2]?.length || 0) > places) return null;
  return safe(BigInt(m[1] + (m[2] || '').padEnd(places, '0')));
}
// Round ties away from zero. Intermediate products never use floating point.
function divide(a, b, up = false) {
  if (b <= 0n) return null;
  const abs = a < 0n ? -a : a;
  return safe((a < 0n ? -1n : 1n) * ((abs + (up ? b - 1n : b / 2n)) / b));
}
export const rate = (n, d) =>
  Number.isSafeInteger(n) && nat(d) ? divide(BigInt(n) * 10000n, BigInt(d)) : null;
export function unitEconomics(price, cost) {
  const contribution = nat(price) && nat(cost) ? price - cost : null;
  return { contribution, marginBps: rate(contribution, price), markupBps: rate(contribution, cost) };
}
export function breakEven(fixed, price, cost) {
  const { contribution } = unitEconomics(price, cost);
  return nat(fixed) && contribution > 0 ? divide(BigInt(fixed), BigInt(contribution), true) : null;
}
// Marketing allows 66% of contribution as discount headroom, retaining the rest.
export function marginRoom(price, cost, capBps) {
  if (!nat(price) || !nat(cost) || !nat(capBps) || price === 0) return null;
  return Math.min(10000, capBps, Number((BigInt(Math.max(0, price - cost)) * 6600n) / BigInt(price)));
}
export function discountVolume(price, cost, discountBps, baseUnits) {
  if (![price, cost, discountBps, baseUnits].every(nat) || discountBps > 10000 || baseUnits === 0)
    return null;
  const net = price - divide(BigInt(price) * BigInt(discountBps), 10000n);
  const after = net - cost,
    before = price - cost;
  const units =
    before > 0 && after > 0 ? divide(BigInt(baseUnits) * BigInt(before), BigInt(after), true) : null;
  return { net, contribution: after, units, extraUnits: units === null ? null : units - baseUnits };
}
// A ladder orders configured alternatives. It is not a price generator.
export function ladder(items) {
  if (
    items.length < 3 ||
    !Object.hasOwn(exponents, items[0].currency) ||
    items.some((i) => !nat(i.price) || i.currency !== items[0].currency)
  )
    return null;
  const sorted = [...items].sort((a, b) => a.price - b.price),
    unique = sorted.filter((x, i) => !i || x.price !== sorted[i - 1].price);
  return unique.length < 3 ? null : [unique[0], unique[Math.floor((unique.length - 1) / 2)], unique.at(-1)];
}
export function bundle(items) {
  if (
    !items.length ||
    !Object.hasOwn(exponents, items[0].currency) ||
    items.some((i) => !nat(i.price) || i.currency !== items[0].currency || !nat(i.qty ?? 1) || i.qty === 0)
  )
    return null;
  const sum = (k) => safe(items.reduce((n, i) => n + BigInt(i[k]) * BigInt(i.qty ?? 1), 0n));
  const price = sum('price'),
    cost = items.every((i) => nat(i.cost)) ? sum('cost') : null;
  return { price, cost, currency: items[0].currency, ...unitEconomics(price, cost) };
}
export function channelReturn(spend, leads, revenue) {
  return {
    cpl: nat(spend) && nat(leads) ? divide(BigInt(spend), BigInt(leads)) : null,
    roasBps: nat(revenue) ? rate(revenue, spend) : null,
  };
}
export function repeatValue(buyers, repeatBuyers, revenue) {
  return {
    repeatBps: nat(repeatBuyers) && repeatBuyers <= buyers ? rate(repeatBuyers, buyers) : null,
    value: nat(revenue) && nat(buyers) ? divide(BigInt(revenue), BigInt(buyers)) : null,
  };
}
export function reorder({ units, days, leadDays, safety, stock }) {
  const valid = nat(units) && nat(days) && days > 0;
  const demand = valid && nat(leadDays) ? divide(BigInt(units) * BigInt(leadDays), BigInt(days), true) : null;
  return {
    point: demand !== null && nat(safety) ? safe(BigInt(demand) + BigInt(safety)) : null,
    coverHundredths: valid && nat(stock) ? divide(BigInt(stock) * BigInt(days) * 100n, BigInt(units)) : null,
  };
}
// Age of open balances since order (or since due date where supplied). Do not
// treat a screenshot, or a due date guessed from chat text, as a payment fact.
export function ageing(rows, asOf) {
  const buckets = { current: 0, days1to30: 0, days31to60: 0, days61to90: 0, over90: 0 };
  let unknown = 0;
  for (const r of rows) {
    const days = Math.floor((Date.parse(asOf) - Date.parse(r.since)) / 86400000);
    if (!nat(r.total) || !nat(r.paid) || !Number.isFinite(days)) {
      unknown++;
      continue;
    }
    const key =
      days <= 0
        ? 'current'
        : days <= 30
          ? 'days1to30'
          : days <= 60
            ? 'days31to60'
            : days <= 90
              ? 'days61to90'
              : 'over90';
    if (buckets[key] !== null)
      buckets[key] = safe(BigInt(buckets[key]) + BigInt(Math.max(0, r.total - r.paid)));
  }
  return { buckets, unknown };
}
export function trend(current, previous) {
  const change = nat(current) && nat(previous) ? current - previous : null;
  return { change, changeBps: rate(change, previous) };
}
