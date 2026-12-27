import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  planTickOrders,
  checkStopLoss,
  checkDailyLossHalt,
  computeMppm,
  isInUnwindWindow,
} from '../src/strategy.mjs';
import {
  loadState,
  allocateClientOrderId,
  syncUtcDailyEquity,
} from '../src/state.mjs';
import { selectUniverse, thematicGroup } from '../src/universe.mjs';
import { createApiClient } from '../src/api.mjs';
import { RACE_END_MS, MIN_EXPIRY_MS, ASSET_CLASS } from '../src/config.mjs';

test('order counter persists monotonically across restarts and matches mf1.<commit8>.<n>', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meridian-state-'));
  const statePath = join(dir, 'state.json');
  try {
    const s1 = loadState(statePath);
    const id1 = allocateClientOrderId(statePath, s1, 'a1b2c3d4', true);
    const id2 = allocateClientOrderId(statePath, s1, 'a1b2c3d4', true);
    assert.equal(id1, 'mf1.a1b2c3d4.1');
    assert.equal(id2, 'mf1.a1b2c3d4.2');

    // Simulate process restart by reloading from disk
    const s2 = loadState(statePath);
    assert.equal(s2.orderSeq, 2);
    const id3 = allocateClientOrderId(statePath, s2, 'a1b2c3d4', true);
    assert.equal(id3, 'mf1.a1b2c3d4.3');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('api client rejects non-prediction asset_class and untagged client_order_id', async () => {
  const api = createApiClient({ baseUrl: 'https://example.invalid', apiKey: 'test_key' });
  await assert.rejects(
    () => api.postOrder({ client_order_id: 'mf1.a1b2c3d4.1', asset_class: 'crypto', symbol: 'BTC-USD', side: 'buy', qty: '0.01' }),
    /Refused non-prediction live order/,
  );
  await assert.rejects(
    () => api.postOrder({ client_order_id: 'bad-tag', asset_class: 'prediction', symbol: 'FOO_YES.POLYMARKET', side: 'buy', notional: '100' }),
    /Refused untagged order/,
  );
});

test('stop-loss triggers on -25% cost drop OR -0.12 absolute price drop', () => {
  assert.equal(checkStopLoss({ entryPrice: 0.40, currentPrice: 0.30 }).triggered, true); // -25%
  assert.equal(checkStopLoss({ entryPrice: 0.40, currentPrice: 0.31 }).triggered, false);
  assert.equal(checkStopLoss({ entryPrice: 0.80, currentPrice: 0.67 }).triggered, true); // -0.13 abs
  assert.equal(checkStopLoss({ entryPrice: 0.80, currentPrice: 0.70 }).triggered, false);
});

test('daily loss halt triggers at -1% equity and blocks new buys while still allowing stop-loss sells', () => {
  const now = RACE_END_MS - 48 * 3_600_000;
  const haltCheck = checkDailyLossHalt({ equity: 98_950, dailyStartEquity: 100_000 });
  assert.equal(haltCheck.halted, true);

  const universe = [
    { symbol: 'MKT_A_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g1', book: { mid: 0.30, ask: 0.305, bid: 0.295, spread: 0.01, obi: 0.4, ts: now } },
    { symbol: 'MKT_B_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g2', book: { mid: 0.50, ask: 0.505, bid: 0.495, spread: 0.01, obi: 0.5, ts: now } },
  ];
  const positions = new Map([['MKT_A_YES.POLYMARKET', { qty: 1000, qtyText: '1000', avgEntryPrice: 0.45 }]]);
  const positionsMeta = { 'MKT_A_YES.POLYMARKET': { entryPrice: 0.45, lastOrderAt: 0, tranches: 1 } };

  const res = planTickOrders({
    nowMs: now,
    equity: 98_950,
    dailyStartEquity: 100_000,
    positions,
    positionsMeta,
    universe,
    priceHistories: new Map(),
    totalFills: 2,
  });

  assert.equal(res.dailyHalted, true);
  assert.equal(res.intents.length, 1);
  assert.equal(res.intents[0].side, 'sell');
  assert.equal(res.intents[0].symbol, 'MKT_A_YES.POLYMARKET');
  assert.equal(res.intents[0].asset_class, ASSET_CLASS);
});

test('stale prices (>5m) block buys and exposure caps (<=4% market, <=20% total, <=2% order) hold', () => {
  const now = RACE_END_MS - 48 * 3_600_000;
  const staleBook = { mid: 0.50, ask: 0.505, bid: 0.495, spread: 0.01, obi: 0.5, ts: now - 6 * 60_000 };
  const freshBook = { mid: 0.50, ask: 0.505, bid: 0.495, spread: 0.01, obi: 0.5, ts: now };

  // Stale book produces zero buys
  const rStale = planTickOrders({
    nowMs: now,
    equity: 100_000,
    dailyStartEquity: 100_000,
    positions: new Map(),
    positionsMeta: {},
    universe: [{ symbol: 'STALE_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g1', book: staleBook }],
    priceHistories: new Map(),
    totalFills: 0,
  });
  assert.equal(rStale.intents.length, 0);

  // Market already at 3.9% equity -> remaining room <= 0.1% ($100)
  const rCap = planTickOrders({
    nowMs: now,
    equity: 100_000,
    dailyStartEquity: 100_000,
    positions: new Map([['CAP_YES.POLYMARKET', { qty: 7800, qtyText: '7800', avgEntryPrice: 0.50 }]]),
    positionsMeta: { 'CAP_YES.POLYMARKET': { entryPrice: 0.50, lastOrderAt: 0, tranches: 1 } },
    universe: [{ symbol: 'CAP_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g1', book: freshBook }],
    priceHistories: new Map(),
    totalFills: 0,
  });
  assert.equal(rCap.intents.length, 1);
  assert.ok(Number(rCap.intents[0].notional) <= 100.01);
});

test('final 12h unwind blocks all buys and schedules sells', () => {
  const now = RACE_END_MS - 6 * 3_600_000; // 6h before deadline
  assert.equal(isInUnwindWindow(now), true);
  const res = planTickOrders({
    nowMs: now,
    equity: 100_000,
    dailyStartEquity: 100_000,
    positions: new Map([['HOLD_YES.POLYMARKET', { qty: 500, qtyText: '500', avgEntryPrice: 0.50 }]]),
    positionsMeta: { 'HOLD_YES.POLYMARKET': { entryPrice: 0.50, lastOrderAt: 0, tranches: 1 } },
    universe: [
      { symbol: 'HOLD_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g1', book: { mid: 0.52, ask: 0.525, bid: 0.515, spread: 0.01, obi: 0.5, ts: now } },
      { symbol: 'NEW_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g2', book: { mid: 0.45, ask: 0.455, bid: 0.445, spread: 0.01, obi: 0.5, ts: now } },
    ],
    priceHistories: new Map(),
    totalFills: 12,
  });
  assert.equal(res.unwindMode, true);
  assert.equal(res.intents.length, 1);
  assert.equal(res.intents[0].side, 'sell');
  assert.equal(res.intents[0].symbol, 'HOLD_YES.POLYMARKET');
});

test('selectUniverse enforces expiry >= deadline+3d, spread <= 0.03, and thematic deduplication', () => {
  const mk = (symbol, slug, mid, spread, endsMs, vol24 = 50000) => ({
    symbol,
    slug,
    eventSlug: slug,
    group: thematicGroup(slug, slug),
    endsMs,
    vol24,
    book: { mid, spread, relSpread: spread / mid, bid: mid - spread / 2, ask: mid + spread / 2, obi: 0.1 },
  });
  const candidates = [
    mk('A1_YES.POLYMARKET', 'cuban-regime-falls-1', 0.35, 0.01, MIN_EXPIRY_MS + 1000, 90000),
    mk('A2_YES.POLYMARKET', 'cuba-leader-miguel-diaz-canel', 0.40, 0.01, MIN_EXPIRY_MS + 1000, 80000), // same theme:cuba
    mk('B_WIDE_YES.POLYMARKET', 'wide-spread', 0.50, 0.05, MIN_EXPIRY_MS + 1000, 99000), // spread > 0.03
    mk('C_SOON_YES.POLYMARKET', 'expires-soon', 0.50, 0.01, MIN_EXPIRY_MS - 1000, 99000), // too soon
    mk('D_YES.POLYMARKET', 'next-french-presidential-election', 0.30, 0.002, MIN_EXPIRY_MS + 1000, 70000),
  ];
  const picked = selectUniverse(candidates);
  assert.equal(picked.length, 2);
  // A2 has tighter relative spread (0.01/0.40) than A1 (0.01/0.35), so theme:cuba picks A2
  assert.deepEqual(picked.map((p) => p.symbol), ['D_YES.POLYMARKET', 'A2_YES.POLYMARKET']);
});

test('MPPM(gamma=10) math and UTC daily reset work accurately', () => {
  const mppmFlat = computeMppm([0, 0, 0, 0, 0, 0, 0], 10);
  assert.equal(mppmFlat, 0);
  const mppmPos = computeMppm([0.001, 0.001, 0.001, 0.001, 0.001, 0.001, 0.001], 10);
  assert.ok(mppmPos > 0.30);
  const mppmRuin = computeMppm([0.001, -1.0], 10);
  assert.equal(mppmRuin, -100);

  const st = loadState('/nonexistent-meridian-test-path.json');
  syncUtcDailyEquity(st, 100_000, Date.parse('2026-12-27T02:00:00Z'));
  assert.equal(st.daily.utcDate, '2026-12-27');
  assert.equal(st.daily.startEquity, 100_000);
  syncUtcDailyEquity(st, 100_500, Date.parse('2026-12-28T00:05:00Z'));
  assert.equal(st.daily.utcDate, '2026-12-28');
  assert.equal(st.daily.startEquity, 100_500);
});

test('regression guards: exitOnly blocks buys, no same-tick sell+buy, cash cap, latched daily halt, fallback mark stop-loss, take-profit cooldown', () => {
  const now = RACE_END_MS - 48 * 3_600_000;

  // 1. exitOnly held market is never bought, and stop-loss still fires when CLOB book is null using exchange markPrice
  const rExitOnly = planTickOrders({
    nowMs: now,
    equity: 100_000,
    cash: 100_000,
    dailyStartEquity: 100_000,
    positions: new Map([['HELD_OLD_YES.POLYMARKET', { qty: 1000, qtyText: '1000', avgEntryPrice: 0.60, markPrice: 0.44 }]]),
    positionsMeta: { 'HELD_OLD_YES.POLYMARKET': { entryPrice: 0.99, lastOrderAt: 0, tranches: 1 } },
    universe: [
      { symbol: 'HELD_OLD_YES.POLYMARKET', tier: 3, minQty: 5, group: 'held', book: null, exitOnly: true },
      { symbol: 'OUTSIDE_YES.POLYMARKET', tier: 3, minQty: 5, group: 'g2', book: { mid: 0.50, ask: 0.505, bid: 0.495, spread: 0.01, obi: 0.5, ts: now }, exitOnly: true },
    ],
    priceHistories: new Map(),
    totalFills: 0,
  });
  assert.equal(rExitOnly.intents.length, 1);
  assert.equal(rExitOnly.intents[0].side, 'sell');
  assert.equal(rExitOnly.intents[0].symbol, 'HELD_OLD_YES.POLYMARKET');

  // 2. Same-tick stop-loss sell NEVER triggers same-tick buy on that symbol
  const rNoWash = planTickOrders({
    nowMs: now,
    equity: 100_000,
    cash: 100_000,
    dailyStartEquity: 100_000,
    positions: new Map([['CRASH_YES.POLYMARKET', { qty: 500, qtyText: '500', avgEntryPrice: 0.50, markPrice: 0.35 }]]),
    positionsMeta: { 'CRASH_YES.POLYMARKET': { entryPrice: 0.50, lastOrderAt: 0, tranches: 1 } },
    universe: [{ symbol: 'CRASH_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g1', book: { mid: 0.35, ask: 0.355, bid: 0.345, spread: 0.01, obi: 0.5, ts: now } }],
    priceHistories: new Map(),
    totalFills: 0,
  });
  assert.equal(rNoWash.intents.length, 1);
  assert.equal(rNoWash.intents[0].side, 'sell');

  // 3. Cash-only cap limits buy to available cash
  const rCash = planTickOrders({
    nowMs: now,
    equity: 100_000,
    cash: 120,
    dailyStartEquity: 100_000,
    positions: new Map(),
    positionsMeta: {},
    universe: [{ symbol: 'CASH_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g1', book: { mid: 0.50, ask: 0.505, bid: 0.495, spread: 0.01, obi: 0.3, ts: now } }],
    priceHistories: new Map(),
    totalFills: 0,
  });
  assert.equal(rCash.intents.length, 1);
  assert.equal(Number(rCash.intents[0].notional), 120);

  // 4. Latched dailyAlreadyHalted blocks buys even if equity recovers above -1%
  const rLatch = planTickOrders({
    nowMs: now,
    equity: 99_500,
    cash: 99_500,
    dailyStartEquity: 100_000,
    dailyAlreadyHalted: true,
    positions: new Map(),
    positionsMeta: {},
    universe: [{ symbol: 'LATCH_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g1', book: { mid: 0.50, ask: 0.505, bid: 0.495, spread: 0.01, obi: 0.5, ts: now } }],
    priceHistories: new Map(),
    totalFills: 0,
  });
  assert.equal(rLatch.dailyHalted, true);
  assert.equal(rLatch.intents.length, 0);

  // 5. take_profit_half respects cooldown (no 60s churn)
  const rTpCooldown = planTickOrders({
    nowMs: now,
    equity: 100_000,
    cash: 100_000,
    dailyStartEquity: 100_000,
    positions: new Map([['WIN_YES.POLYMARKET', { qty: 1000, qtyText: '1000', avgEntryPrice: 0.40, markPrice: 0.52 }]]),
    positionsMeta: { 'WIN_YES.POLYMARKET': { entryPrice: 0.40, lastOrderAt: now - 60_000, tranches: 2 } },
    universe: [{ symbol: 'WIN_YES.POLYMARKET', tier: 1, minQty: 5, group: 'g1', book: { mid: 0.52, ask: 0.525, bid: 0.515, spread: 0.01, obi: 0.1, ts: now } }],
    priceHistories: new Map(),
    totalFills: 12,
  });
  assert.equal(rTpCooldown.intents.length, 0);
});
