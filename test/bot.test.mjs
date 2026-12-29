// Local checks for the Meridian Drift bot (Node 22+, stdlib only).
// Run with: node test/bot.test.mjs
import assert from 'node:assert/strict';
import {
  computeVwap,
  symbolFeatures,
  computeTargets,
  planOrders,
  orderId,
  buildBuy,
  buildSell,
  sessionPhase,
  etParts,
  DEFAULTS,
  COMMIT8_RE,
} from '../bot.mjs';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

function bars(closes, volume = 1000) {
  const start = 1798555800; // 2026-12-29 09:30 ET
  return closes.map((close, i) => ({ ts: start + i * 60, close, volume }));
}

test('order id format and commit8 shape', () => {
  assert.match('deadbeef', COMMIT8_RE);
  assert.equal(COMMIT8_RE.test('DEADBEEF'), false);
  assert.equal(orderId('deadbeef', 7), 'mf1.deadbeef.7');
  assert.match(orderId('deadbeef', 12), /^mf1\.[0-9a-f]{8}\.\d+$/);
});

test('VWAP weights by volume', () => {
  const v = computeVwap([
    { close: 100, volume: 300 },
    { close: 110, volume: 100 },
  ]);
  assert.equal(v, 102.5);
  assert.equal(computeVwap([]), null);
});

test('features: price above VWAP with positive 20-minute return', () => {
  const closes = Array.from({ length: 40 }, (_, i) => 500 + i * 0.05);
  const f = symbolFeatures(bars(closes));
  assert.ok(f);
  assert.ok(f.price > f.vwap);
  assert.ok(f.aboveVwap > DEFAULTS.entryBand);
  assert.ok(f.ret > DEFAULTS.entryRet);
  assert.equal(f.bars, 40);
});

test('features: falling tape has negative return and stays below VWAP', () => {
  const closes = Array.from({ length: 40 }, (_, i) => 500 - i * 0.08);
  const f = symbolFeatures(bars(closes));
  assert.ok(f);
  assert.ok(f.aboveVwap < 0);
  assert.ok(f.ret < 0);
});

test('targets: core sleeve always on during the session, momentum only on strength', () => {
  const strong = { price: 101, vwap: 100, aboveVwap: 0.01, ret: 0.002, bars: 40 };
  const weak = { price: 99, vwap: 100, aboveVwap: -0.01, ret: -0.002, bars: 40 };
  const t = computeTargets({ SPY: strong, DIA: strong, QQQ: weak }, 100000, DEFAULTS, 'entry');
  assert.equal(t.SPY, 7500); // 1.5% core + 6% momentum
  assert.equal(t.DIA, 6000); // momentum only, not a core symbol
  assert.equal(t.QQQ, 1500); // core only
});

test('targets: hold phase keeps a fading position only inside the exit band', () => {
  const fading = { price: 100, vwap: 100, aboveVwap: -0.0001, ret: -0.0005, bars: 40 };
  const broken = { price: 100, vwap: 100, aboveVwap: -0.003, ret: -0.0005, bars: 40 };
  const t = computeTargets({ SPY: fading, DIA: broken }, 100000, DEFAULTS, 'hold');
  assert.equal(t.SPY, 7500);
  assert.equal(t.DIA, 0);
});

test('targets: flatten and closed phases target cash only', () => {
  const strong = { price: 101, vwap: 100, aboveVwap: 0.01, ret: 0.002, bars: 40 };
  assert.deepEqual(Object.values(computeTargets({ SPY: strong }, 100000, DEFAULTS, 'flatten')), [0]);
  assert.deepEqual(Object.values(computeTargets({ SPY: strong }, 100000, DEFAULTS, 'closed')), [0]);
});

test('plan: buy order size and tag', () => {
  const strong = { price: 101, vwap: 100, aboveVwap: 0.01, ret: 0.002, bars: 40 };
  const plan = planOrders({
    positions: {},
    featuresBySymbol: { SPY: strong },
    equity: 100000,
    phase: 'entry',
    commit8: 'deadbeef',
    seq: 4,
  });
  assert.equal(plan.orders.length, 1);
  const r = plan.orders[0].request;
  assert.equal(r.side, 'buy');
  assert.equal(r.symbol, 'SPY');
  assert.equal(r.asset_class, 'stock');
  assert.equal(r.type, 'market');
  assert.equal(r.time_in_force, 'day');
  assert.equal(r.notional, '7500.00');
  assert.equal(r.client_order_id, 'mf1.deadbeef.5');
  assert.equal(plan.seq, 5);
});

test('plan: small drift inside the rebalance band is ignored', () => {
  const strong = { price: 100, vwap: 99, aboveVwap: 0.01, ret: 0.002, bars: 40 };
  const plan = planOrders({
    positions: { SPY: { qty: 73, rawQty: '73', mark: 100 } }, // $7,300 vs $7,500 target: $200 drift
    featuresBySymbol: { SPY: strong },
    equity: 100000,
    phase: 'entry',
    commit8: 'deadbeef',
    seq: 0,
  });
  assert.equal(plan.orders.length, 0);
});

test('plan: flatten sells the exact held quantity', () => {
  const plan = planOrders({
    positions: { IWM: { qty: 12.345678, rawQty: '12.345678', mark: 240 } },
    featuresBySymbol: { IWM: { price: 240, vwap: 239, aboveVwap: 0.004, ret: 0.001, bars: 40 } },
    equity: 100000,
    phase: 'flatten',
    commit8: 'deadbeef',
    seq: 9,
  });
  assert.equal(plan.orders.length, 1);
  const r = plan.orders[0].request;
  assert.equal(r.side, 'sell');
  assert.equal(r.qty, '12.345678');
  assert.equal(r.client_order_id, 'mf1.deadbeef.10');
});

test('plan: partial trim sells just the excess', () => {
  const plan = planOrders({
    positions: { DIA: { qty: 100, rawQty: '100', mark: 400 } }, // $40,000 held, target $6,000
    featuresBySymbol: { DIA: { price: 400, vwap: 399, aboveVwap: 0.002, ret: 0.001, bars: 40 } },
    equity: 100000,
    phase: 'entry',
    commit8: 'deadbeef',
    seq: 0,
  });
  assert.equal(plan.orders.length, 1);
  const r = plan.orders[0].request;
  assert.equal(r.side, 'sell');
  assert.equal(r.qty, '85.000000');
  assert.equal(buildSell('DIA', 3, 'mf1.deadbeef.1').qty, '3.000000');
  assert.equal(buildBuy('DIA', 1234.5, 'mf1.deadbeef.1').notional, '1234.50');
});

test('session clock: New York phases', () => {
  // 2026-12-29 is a Tuesday. 14:30 UTC = 09:30 ET (EST, UTC-5).
  assert.equal(sessionPhase(new Date('2026-12-29T14:20:00Z')).phase, 'closed');
  assert.equal(sessionPhase(new Date('2026-12-29T14:45:00Z')).phase, 'entry');
  assert.equal(sessionPhase(new Date('2026-12-29T20:00:00Z')).phase, 'entry'); // 15:00 ET
  assert.equal(sessionPhase(new Date('2026-12-29T20:45:00Z')).phase, 'hold'); // 15:45 ET
  assert.equal(sessionPhase(new Date('2026-12-29T20:55:00Z')).phase, 'flatten'); // 15:55 ET
  assert.equal(sessionPhase(new Date('2026-12-30T02:00:00Z')).phase, 'closed'); // 21:00 ET
  assert.equal(sessionPhase(new Date('2026-12-26T16:00:00Z')).phase, 'closed'); // Saturday
  const t = etParts(new Date('2026-12-29T14:45:00Z'));
  assert.equal(t.dayKey, '2026-12-29');
  assert.equal(t.minutes, 9 * 60 + 45);
});

console.log(`\n${passed} checks passed`);
