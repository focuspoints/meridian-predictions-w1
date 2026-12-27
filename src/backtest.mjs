// Real historical backtest & scenario stress test for Meridian Forecast.
// Pulls live open prediction markets from Polymarket Gamma/CLOB + historical 5-min prices
// from data-api.polymarket.com/v2/prices-history (zero fabricated numbers).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import {
  fetchOpenPredictionInstruments,
  matchPolymarketContracts,
  fetchOrderBooks,
  fetchPriceHistory,
  selectUniverse,
} from './universe.mjs';
import { computeMppm, checkStopLoss, computeEma } from './strategy.mjs';
import {
  MAX_MARKET_FRAC,
  TIER3_MARKET_FRAC,
  MAX_TOTAL_FRAC,
  STOP_LOSS_COST_FRAC,
  STOP_LOSS_ABS_DROP,
  TAKE_PROFIT_ABS_GAIN,
  DAILY_LOSS_HALT_FRAC,
  BOOTSTRAP_TRANCHE_FRAC,
  TARGET_MIN_FILLS,
} from './config.mjs';

function loadSecretsOptional() {
  const p = process.env.SECRETS_ENV_PATH || resolve(homedir(), 'predicted-race/predicted-predictions-week-01/secrets.env');
  const env = {};
  try {
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) env[m[1]] = m[2];
    }
  } catch {
    // Public fallback if secrets.env not present
  }
  return env;
}

function simulatePortfolio(selected, historiesBySymbol, params = {}) {
  const {
    startEquity = 100_000,
    feeBps = 10, // 0.10% explicit fee + half-spread slippage per side
    dipEntry = -0.018, // buy only on genuine dip below slow EMA
    takeProfitAbs = TAKE_PROFIT_ABS_GAIN,
    maxTotalFrac = MAX_TOTAL_FRAC,
    sliceFrac = BOOTSTRAP_TRANCHE_FRAC,
    spreadMult = 1.0,
    shockDay = null, // optional stress shock: { dayIdx, relDrop, absDrop }
  } = params;

  // Build unified hourly timestamp grid across all histories
  const allTs = new Set();
  const seriesMap = new Map();
  for (const m of selected) {
    const raw = historiesBySymbol.get(m.symbol) || [];
    const byHour = new Map();
    for (const pt of raw) {
      const hr = Math.floor(pt.ts / 3_600_000) * 3_600_000;
      byHour.set(hr, pt.price);
      allTs.add(hr);
    }
    seriesMap.set(m.symbol, byHour);
  }
  const timeline = [...allTs].sort((a, b) => a - b);
  if (timeline.length < 24) {
    return { error: 'insufficient_history_points', points: timeline.length };
  }

  let cash = startEquity;
  const pos = new Map(); // symbol -> { qty, entryPrice, tranches, lastIdx }
  const priceBuf = new Map(selected.map((m) => [m.symbol, []]));
  const lastPrice = new Map(selected.map((m) => [m.symbol, m.book.mid]));
  let trades = 0;
  let wins = 0;
  let closedTrades = 0;
  let peakEquity = startEquity;
  let maxDd = 0;
  let currentDay = new Date(timeline[0]).toISOString().slice(0, 10);
  let dayStartEquity = startEquity;
  const dailyReturns = [];
  const startDayMs = timeline[0];

  for (let i = 0; i < timeline.length; i += 1) {
    const ts = timeline[i];
    const dayStr = new Date(ts).toISOString().slice(0, 10);
    const dayIdx = Math.floor((ts - startDayMs) / 86_400_000);
    const unwindMode = i >= timeline.length - 12;

    for (const m of selected) {
      const p0 = seriesMap.get(m.symbol).get(ts);
      let p = p0 ?? lastPrice.get(m.symbol);
      if (shockDay && dayIdx >= shockDay.dayIdx) {
        if (shockDay.relDrop) p = Math.max(0.01, p * (1 - shockDay.relDrop));
        if (shockDay.absDrop) p = Math.max(0.01, p - shockDay.absDrop);
      }
      lastPrice.set(m.symbol, p);
      const buf = priceBuf.get(m.symbol);
      buf.push(p);
      if (buf.length > 48) buf.shift();
    }

    let exposure = 0;
    for (const [sym, pObj] of pos.entries()) {
      exposure += pObj.qty * lastPrice.get(sym);
    }
    const equity = cash + exposure;
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
    if (dd > maxDd) maxDd = dd;

    if (dayStr !== currentDay) {
      dailyReturns.push((equity - dayStartEquity) / dayStartEquity);
      currentDay = dayStr;
      dayStartEquity = equity;
    }

    const dailyHalted = (equity - dayStartEquity) / dayStartEquity <= -DAILY_LOSS_HALT_FRAC;

    // 1. Exits: stop-loss, take-profit, or final-12h unwind (no churn on noise!)
    for (const m of selected) {
      const pObj = pos.get(m.symbol);
      if (!pObj || pObj.qty <= 0) continue;
      const mark = lastPrice.get(m.symbol);
      const halfSpr = (m.book.spread * spreadMult) / 2;
      const sl = checkStopLoss({ currentPrice: mark, entryPrice: pObj.entryPrice });
      const tp = mark - pObj.entryPrice >= takeProfitAbs;

      if (sl.triggered || tp || unwindMode) {
        const fillPrice = Math.max(0.005, mark - halfSpr);
        const proceeds = pObj.qty * fillPrice * (1 - feeBps / 10_000);
        const pnl = proceeds - pObj.qty * pObj.entryPrice;
        cash += proceeds;
        exposure -= pObj.qty * mark;
        pos.delete(m.symbol);
        trades += 1;
        closedTrades += 1;
        if (pnl > 0) wins += 1;
      }
    }

    if (dailyHalted || unwindMode) continue;

    // 2. Entries: staged Day-1 diversified bootstrap (2 tranches x 6 markets = 12 fills),
    // then low-frequency dip-value adds only (cooldown >= 12h).
    const maxTotalUsd = equity * maxTotalFrac;
    for (const m of selected) {
      if (exposure >= maxTotalUsd - 25) break;
      const mark = lastPrice.get(m.symbol);
      const halfSpr = (m.book.spread * spreadMult) / 2;
      const pObj = pos.get(m.symbol) || { qty: 0, entryPrice: 0, tranches: 0, lastIdx: -999 };
      const capFrac = m.tier === 3 ? TIER3_MARKET_FRAC : MAX_MARKET_FRAC;
      const curUsd = pObj.qty * mark;
      const room = Math.min(equity * capFrac - curUsd, maxTotalUsd - exposure, equity * 0.02);
      if (room < 25) continue;

      const buf = priceBuf.get(m.symbol);
      const fast = computeEma(buf.slice(-12), 4);
      const slow = computeEma(buf.slice(-24), 12);
      const mom = slow > 0 ? (fast - slow) / slow : 0;

      const inBootstrap = trades < TARGET_MIN_FILLS && pObj.tranches < 2 && i - pObj.lastIdx >= 1;
      const inSteadyDip = trades >= TARGET_MIN_FILLS && i - pObj.lastIdx >= 12 && mom <= dipEntry && mom >= -0.08;
      if (!inBootstrap && !inSteadyDip) continue;

      const notional = Math.min(room, equity * sliceFrac);
      if (notional < 25 || cash < notional) continue;
      const fillPrice = Math.min(0.99, mark + halfSpr);
      const cost = notional * (1 + feeBps / 10_000);
      if (cash < cost) continue;
      const qty = notional / fillPrice;
      const newQty = pObj.qty + qty;
      const newEntry = (pObj.qty * pObj.entryPrice + qty * fillPrice) / newQty;
      cash -= cost;
      exposure += qty * mark;
      pos.set(m.symbol, { qty: newQty, entryPrice: newEntry, tranches: pObj.tranches + 1, lastIdx: i });
      trades += 1;
    }
  }

  // Final partial day return
  let endExposure = 0;
  for (const [sym, pObj] of pos.entries()) {
    endExposure += pObj.qty * lastPrice.get(sym);
  }
  const endEquity = cash + endExposure;
  dailyReturns.push((endEquity - dayStartEquity) / dayStartEquity);

  const totalReturnPct = ((endEquity - startEquity) / startEquity) * 100;
  const mppmGamma10 = computeMppm(dailyReturns, 10);
  const mppmGamma3 = computeMppm(dailyReturns, 3);

  return {
    bars_hourly: timeline.length,
    days: dailyReturns.length,
    trades,
    closed_trades: closedTrades,
    win_rate_pct: closedTrades > 0 ? Number(((wins / closedTrades) * 100).toFixed(2)) : 0,
    start_equity: startEquity,
    end_equity: Number(endEquity.toFixed(2)),
    total_return_pct: Number(totalReturnPct.toFixed(4)),
    max_drawdown_pct: Number((maxDd * 100).toFixed(4)),
    mppm_gamma10: Number(mppmGamma10.toFixed(4)),
    mppm_gamma3: Number(mppmGamma3.toFixed(4)),
    daily_returns_pct: dailyReturns.map((r) => Number((r * 100).toFixed(4))),
  };
}

async function main() {
  const env = loadSecretsOptional();
  const baseUrl = env.PREDICTED_API_URL || 'https://api.predicted.gg';
  const apiKey = env.CT_API_KEY || process.env.CT_API_KEY || '';
  if (!apiKey) throw new Error('CT_API_KEY required to list predicted.gg instruments for backtest');

  const apiClient = {
    async get(p) {
      const r = await fetch(`${baseUrl}${p}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status} ${p}`);
      return r.json();
    },
  };

  const listed = await fetchOpenPredictionInstruments(apiClient);
  const matched = await matchPolymarketContracts([...listed.keys()]);
  const books = await fetchOrderBooks([...matched.values()].map((c) => c.tokenId));
  const enriched = [...matched.values()].map((c) => ({
    ...c,
    book: books.get(c.tokenId) || null,
    minQty: listed.get(c.symbol)?.minQty ?? 5,
  }));

  const selected = selectUniverse(enriched);
  const historiesBySymbol = new Map();
  const dataCoverage = [];

  for (const m of selected) {
    try {
      const pts = await fetchPriceHistory(m.tokenId, '1w');
      historiesBySymbol.set(m.symbol, pts);
      dataCoverage.push({
        symbol: m.symbol,
        group: m.group,
        tier: m.tier,
        live_mid: Number(m.book.mid.toFixed(4)),
        live_spread: Number(m.book.spread.toFixed(4)),
        vol24: Math.round(m.vol24),
        ends_at: m.endsAt,
        history_points: pts.length,
      });
    } catch (err) {
      historiesBySymbol.set(m.symbol, []);
      dataCoverage.push({ symbol: m.symbol, error: err.message, history_points: 0 });
    }
  }

  const baseline = simulatePortfolio(selected, historiesBySymbol, { feeBps: 10, spreadMult: 1.0 });

  // Parameter sensitivity grid
  const sensitivity = [
    { label: 'conservative_slice_0.4pct', ...simulatePortfolio(selected, historiesBySymbol, { sliceFrac: 0.004, maxTotalFrac: 0.14 }) },
    { label: 'baseline_slice_0.6pct', ...baseline },
    { label: 'wider_cap_1.0pct', ...simulatePortfolio(selected, historiesBySymbol, { sliceFrac: 0.01, maxTotalFrac: 0.20 }) },
  ];

  // Explicit scenario stress tests
  const stressTests = {
    spread_2x_widening: simulatePortfolio(selected, historiesBySymbol, { spreadMult: 2.0, feeBps: 15 }),
    correlated_15pct_drop_day3: simulatePortfolio(selected, historiesBySymbol, { shockDay: { dayIdx: 3, relDrop: 0.15 } }),
    sudden_015_gap_stop_loss_day3: simulatePortfolio(selected, historiesBySymbol, { shockDay: { dayIdx: 3, absDrop: 0.15 } }),
  };

  const report = {
    generated_at_utc: new Date().toISOString(),
    data_sources: {
      instruments: 'GET https://api.predicted.gg/v1/instruments?asset_class=prediction&resolution_status=open',
      metadata: 'GET https://gamma-api.polymarket.com/markets',
      order_books: 'POST https://clob.polymarket.com/books',
      price_history: 'GET https://data-api.polymarket.com/v2/prices-history?token_id=<id>&interval=1w',
    },
    assumptions: {
      slippage_model: 'half live CLOB bid-ask spread per side',
      fee_bps_per_side: 10,
      cash_only_no_leverage: true,
      stop_loss: `-${STOP_LOSS_COST_FRAC * 100}% cost or -${STOP_LOSS_ABS_DROP} abs price`,
      daily_loss_halt: `-${DAILY_LOSS_HALT_FRAC * 100}% UTC daily equity`,
    },
    universe_summary: {
      listed_open_tradable: listed.size,
      matched_polymarket: matched.size,
      selected_uncorrelated: selected.length,
      tier_breakdown: {
        tier1_025_075: selected.filter((s) => s.tier === 1).length,
        tier2_015_085: selected.filter((s) => s.tier === 2).length,
        tier3_008_094: selected.filter((s) => s.tier === 3).length,
      },
      markets: dataCoverage,
    },
    baseline_7d_backtest: baseline,
    sensitivity,
    stress_tests: stressTests,
  };

  const outPath = resolve('results/backtest.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    saved: outPath,
    selected: report.universe_summary.selected_uncorrelated,
    tier_breakdown: report.universe_summary.tier_breakdown,
    baseline: report.baseline_7d_backtest,
    stress_summary: {
      spread_2x_mppm10: stressTests.spread_2x_widening.mppm_gamma10,
      drop_15pct_dd: stressTests.correlated_15pct_drop_day3.max_drawdown_pct,
      gap_015_dd: stressTests.sudden_015_gap_stop_loss_day3.max_drawdown_pct,
    },
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
