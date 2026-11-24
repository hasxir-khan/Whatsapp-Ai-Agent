import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as m from '../src/advisor/math.js';

test('decimal boundary uses accounting precision, not binary multiplication or locale cash digits', () => {
  for (const [s, c, n] of [
    ['1.01', 'PKR', 101],
    [19.99, 'USD', 1999],
    ['12.305', 'KWD', 12305],
    ['12', 'JPY', 12],
    ['0.00', 'PKR', 0],
    ['1.005', 'PKR', null],
    ['10.5', 'JPY', null],
    ['1e3', 'USD', null],
    ['1,0', 'USD', null],
    ['', 'USD', null],
    [null, 'USD', null],
    [1, 'UNKNOWN', null],
    ['-1', 'USD', null],
  ])
    assert.equal(m.minor(s, c), n);
  assert.equal(m.formatMinor(12305, 'KWD'), 'KWD 12.305');
});
test('profit on selling price vs cost, losses, real zero cost, unknowns and break-even ceiling', () => {
  assert.deepEqual(m.unitEconomics(20000, 15000), { contribution: 5000, marginBps: 2500, markupBps: 3333 });
  assert.deepEqual(m.unitEconomics(100, 125), { contribution: -25, marginBps: -2500, markupBps: -2000 });
  assert.deepEqual(m.unitEconomics(100, 0), { contribution: 100, marginBps: 10000, markupBps: null });
  assert.deepEqual(m.unitEconomics(100, null), { contribution: null, marginBps: null, markupBps: null });
  assert.equal(m.breakEven(10001, 500, 250), 41);
  assert.equal(m.breakEven(0, 500, 250), 0);
  assert.equal(m.breakEven(100, 250, 250), null);
});
test('discount rounded once per unit, quantity rounded up; no finite answer when contribution is gone', () => {
  assert.deepEqual(m.discountVolume(10000, 6000, 1000, 10), {
    net: 9000,
    contribution: 3000,
    units: 14,
    extraUnits: 4,
  });
  assert.deepEqual(m.discountVolume(101, 0, 5000, 10), {
    net: 50,
    contribution: 50,
    units: 21,
    extraUnits: 11,
  });
  assert.equal(m.discountVolume(10000, 6000, 4000, 10).extraUnits, null);
  assert.equal(m.discountVolume(100, null, 1000, 1), null);
  assert.equal(m.discountVolume(1, 0, 0, 0), null);
  assert.equal(m.discountVolume(1, 0, 10001, 1), null);
});
test('ladders use distinct existing prices; bundle never treats missing cost as free or adds across currencies', () => {
  const a = [200, 100, 150, 150].map((price) => ({ price, currency: 'USD', cost: 50 }));
  assert.deepEqual(
    m.ladder(a).map((x) => x.price),
    [100, 150, 200],
  );
  assert.equal(m.ladder(a.slice(0, 2)), null);
  assert.deepEqual(m.bundle([{ ...a[0], qty: 2 }, a[1]]), {
    price: 500,
    cost: 150,
    currency: 'USD',
    contribution: 350,
    marginBps: 7000,
    markupBps: 23333,
  });
  assert.equal(m.bundle([{ ...a[0], cost: null }]).cost, null);
  assert.equal(m.bundle([...a, { ...a[0], currency: 'PKR' }]), null);
  assert.equal(m.bundle([{ price: Number.MAX_SAFE_INTEGER, qty: 2, currency: 'USD' }]).price, null);
});
test('source ratios, repeat value and time-window deltas: no denominator means unknown', () => {
  assert.deepEqual(m.channelReturn(10001, 3, 22502), { cpl: 3334, roasBps: 22500 });
  assert.deepEqual(m.channelReturn(0, 4, 50), { cpl: 0, roasBps: null });
  assert.deepEqual(m.channelReturn(null, 2, 50), { cpl: null, roasBps: null });
  assert.deepEqual(m.repeatValue(3, 1, 2000), { repeatBps: 3333, value: 667 });
  assert.equal(m.repeatValue(0, 0, 0).value, null);
  assert.deepEqual(m.trend(9, 6), { change: 3, changeBps: 5000 });
  assert.equal(m.trend(0, 0).changeBps, null);
});
test('reorder and cover have different denominators; receivables apply confirmed partial payments by age', () => {
  assert.deepEqual(m.reorder({ units: 5, days: 3, leadDays: 4, safety: 2, stock: 8 }), {
    point: 9,
    coverHundredths: 480,
  });
  assert.deepEqual(m.reorder({ units: 0, days: 7, leadDays: 3, safety: 0, stock: 20 }), {
    point: 0,
    coverHundredths: null,
  });
  assert.equal(m.reorder({ units: 5, days: 0 }).point, null);
  const asOf = '2026-11-17',
    row = (age, total, paid) => ({
      since: new Date(Date.parse(asOf) - age * 86400000).toISOString(),
      total,
      paid,
    });
  assert.deepEqual(
    m.ageing(
      [
        row(0, 10, 0),
        row(30, 100, 65),
        row(31, 310, 10),
        row(60, 60, 0),
        row(90, 100, 110),
        row(91, 215, 15),
        row(2, null, 0),
      ],
      asOf,
    ),
    { buckets: { current: 10, days1to30: 35, days31to60: 360, days61to90: 0, over90: 200 }, unknown: 1 },
  );
});
