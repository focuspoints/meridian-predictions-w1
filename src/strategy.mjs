// Pure strategy, risk controls, stop-loss, daily loss halt, final-12h unwind,
// and MPPM(gamma=10) scoring helpers for Meridian Forecast.

import {
  ASSET_CLASS,
  MAX_MARKET_FRAC,
  TIER3_MARKET_FRAC,
  MAX_TOTAL_FRAC,
  MAX_ORDER_FRAC,
  BOOTSTRAP_TRANCHE_FRAC,
  MIN_ORDER_USD,
  STOP_LOSS_COST_FRAC,
  STOP_LOSS_ABS_DROP,
  TAKE_PROFIT_ABS_GAIN,
  DAILY_LOSS_HALT_FRAC,
  PRICE_STALE_MS,
  UNWIND_HOURS_BEFORE_END,
  RACE_END_MS,
  TARGET_MIN_FILLS,
  BOOTSTRAP_COOLDOWN_MS,
  STEADY_COOLDOWN_MS,
  MAX_SPREAD,
} from './config.mjs';

export function computeEma(series, period) {
  if (!series || series.length === 0) return null;
  const k = 2 / (period + 1);
  let ema = series[0];
  for (let i = 1; i < series.length; i += 1) {
    ema = series[i] * k + ema * (1 - k);
  }
  return ema;
}

/**
 * Evaluate directional + microstructure edge for a single prediction market contract.
 * Returns { score, momentum, obi, reason, action }.
 */
export function evaluateSignal({ prices, book }) {
  if (!book || !Number.isFinite(book.mid) || book.mid <= 0 || book.mid >= 1) {
    return { score: 0, momentum: 0, obi: 0, action: 'hold', reason: 'invalid_book' };
  }
  if (book.spread > MAX_SPREAD) {
    return { score: 0, momentum: 0, obi: book.obi ?? 0, action: 'hold', reason: `spread_too_wide(${book.spread.toFixed(4)})` };
  }

  const obi = Number.isFinite(book.obi) ? book.obi : 0;
  const hasHistory = Array.isArray(prices) && prices.length >= 12;
  let momentum = 0;
  if (hasHistory) {
    const fast = computeEma(prices.slice(-12), 4);
    const slow = computeEma(prices.slice(-24), 12);
    if (slow && slow > 0) {
      momentum = (fast - slow) / slow;
    }
  }

  // Spread drag penalty: require edge strictly above round-trip spread cost.
  const relSpread = book.spread / book.mid;
  const meanRevGap = hasHistory && momentum < 0 ? -momentum : 0; // positive when price dipped below slow EMA
  const score = obi * 0.25 + meanRevGap * 2.5 - relSpread * 2.0;

  let action = 'hold';
  let reason = `neutral(obi=${obi.toFixed(2)},mom=${(momentum * 100).toFixed(2)}%,spr=${book.spread.toFixed(3)})`;

  // Buy into modest liquidity dips (mean-reversion) or strong OBI support; avoid chasing spikes.
  if (score >= 0.045 && obi >= -0.05 && momentum <= -Math.max(0.012, relSpread * 1.5) && momentum >= -0.08) {
    action = 'buy';
    reason = `dip_value_buy(score=${score.toFixed(3)},obi=${obi.toFixed(2)},mom=${(momentum * 100).toFixed(2)}%,spr=${book.spread.toFixed(3)})`;
  } else if (obi <= -0.45 && momentum <= -0.045) {
    action = 'trim';
    reason = `adverse_flow_trim(score=${score.toFixed(3)},obi=${obi.toFixed(2)},mom=${(momentum * 100).toFixed(2)}%)`;
  }

  return { score, momentum, obi, action, reason };
}

export function isInUnwindWindow(nowMs, raceEndMs = RACE_END_MS) {
  return raceEndMs - nowMs <= UNWIND_HOURS_BEFORE_END * 3600 * 1000;
}

export function checkStopLoss({ currentPrice, entryPrice }) {
  if (!Number.isFinite(currentPrice) || !Number.isFinite(entryPrice) || entryPrice <= 0) {
    return { triggered: false, reason: null };
  }
  const costDropFrac = (entryPrice - currentPrice) / entryPrice;
  const absDrop = entryPrice - currentPrice;
  if (costDropFrac >= STOP_LOSS_COST_FRAC) {
    return { triggered: true, reason: `stop_loss_cost(-${(costDropFrac * 100).toFixed(1)}%)` };
  }
  if (absDrop >= STOP_LOSS_ABS_DROP) {
    return { triggered: true, reason: `stop_loss_abs(-${absDrop.toFixed(3)})` };
  }
  return { triggered: false, reason: null };
}

export function checkDailyLossHalt({ equity, dailyStartEquity }) {
  if (!Number.isFinite(equity) || !Number.isFinite(dailyStartEquity) || dailyStartEquity <= 0) {
    return { halted: false, dailyReturnPct: 0 };
  }
  const dailyReturn = (equity - dailyStartEquity) / dailyStartEquity;
  return {
    halted: dailyReturn <= -DAILY_LOSS_HALT_FRAC,
    dailyReturnPct: dailyReturn * 100,
  };
}

export function floorQty(qty, decimals = 2) {
  const scale = 10 ** decimals;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(decimals);
}

/**
 * Generate validated, risk-checked order intents for one strategy tick.
 * Pure function: no I/O, deterministic given inputs.
 */
export function planTickOrders({
  nowMs,
  equity,
  cash = equity,
  dailyStartEquity,
  dailyAlreadyHalted = false,
  positions,       // Map<symbol, { qty, qtyText, avgEntryPrice, markPrice }>
  positionsMeta,   // Record<symbol, { entryPrice, lastOrderAt, tranches }>
  universe,        // Array<{ symbol, tier, book, minQty, group, exitOnly? }>
  priceHistories,  // Map<symbol, number[]>
  totalFills,
  raceEndMs = RACE_END_MS,
}) {
  const intents = [];
  if (!Number.isFinite(equity) || equity <= 0) {
    return { intents, dailyHalted: Boolean(dailyAlreadyHalted), dailyReturnPct: 0, unwindMode: false };
  }

  const haltCheck = checkDailyLossHalt({ equity, dailyStartEquity });
  // Latch daily halt for the rest of the UTC day once triggered (I5)
  const dailyHalted = Boolean(dailyAlreadyHalted) || haltCheck.halted;
  const dailyReturnPct = haltCheck.dailyReturnPct;
  const unwindMode = isInUnwindWindow(nowMs, raceEndMs);

  const bookBySymbol = new Map(universe.map((u) => [u.symbol, u.book]));
  const metaBySymbol = new Map(universe.map((u) => [u.symbol, u]));

  // Compute current total exposure across all open prediction positions (M2: avoid 0 ?? 0.5 bug)
  let totalExposure = 0;
  for (const [symbol, pos] of positions.entries()) {
    if (pos.qty <= 0) continue;
    const book = bookBySymbol.get(symbol);
    const mark = (book?.mid > 0 ? book.mid : (pos.markPrice > 0 ? pos.markPrice : (pos.avgEntryPrice > 0 ? pos.avgEntryPrice : 0.5)));
    totalExposure += pos.qty * mark;
  }

  // Track symbols sold this tick so Phase 2 NEVER buys a symbol sold in Phase 1 (C3)
  const soldSymbols = new Set();

  // 1. PRIORITY: Stop-loss & take-profit / unwind checks on ALL open positions (even if dailyHalted!)
  for (const [symbol, pos] of positions.entries()) {
    if (pos.qty <= 0) continue;
    const book = bookBySymbol.get(symbol);
    const currentPrice = book?.mid > 0 ? book.mid : (pos.markPrice > 0 ? pos.markPrice : null);
    if (!Number.isFinite(currentPrice) || currentPrice <= 0) continue;

    const meta = positionsMeta[symbol] || {};
    // Prefer authoritative exchange avgEntryPrice over local meta.entryPrice (C5)
    const entryPrice = Number.isFinite(pos.avgEntryPrice) && pos.avgEntryPrice > 0
      ? pos.avgEntryPrice
      : (Number.isFinite(meta.entryPrice) && meta.entryPrice > 0 ? meta.entryPrice : currentPrice);

    const sl = checkStopLoss({ currentPrice, entryPrice });
    if (sl.triggered) {
      intents.push({
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        qty: pos.qtyText,
        fullClose: true,
        reason: `${sl.reason} entry=${entryPrice.toFixed(3)} mark=${currentPrice.toFixed(3)}`,
      });
      soldSymbols.add(symbol);
      continue;
    }

    // Final-12h gradual unwind: works even if CLOB book is missing using exchange markPrice (C5)
    if (unwindMode) {
      const hoursLeft = (raceEndMs - nowMs) / 3_600_000;
      const lastOrderAt = meta.lastOrderAt || 0;
      if (hoursLeft <= 2 || nowMs - lastOrderAt >= 30 * 60 * 1000) {
        intents.push({
          symbol,
          asset_class: ASSET_CLASS,
          side: 'sell',
          qty: pos.qtyText,
          fullClose: true,
          reason: `pre_deadline_unwind(hours_left=${hoursLeft.toFixed(1)},mark=${currentPrice.toFixed(3)})`,
        });
        soldSymbols.add(symbol);
      }
      continue;
    }

    // Profit lock requires fresh book + cooldown to prevent 60s churn loop (I2)
    const lastOrderAt = meta.lastOrderAt || 0;
    if (book && nowMs - lastOrderAt >= STEADY_COOLDOWN_MS && currentPrice - entryPrice >= TAKE_PROFIT_ABS_GAIN) {
      const sellQty = floorQty(pos.qty * 0.5, 2);
      if (Number(sellQty) >= (metaBySymbol.get(symbol)?.minQty ?? 5)) {
        intents.push({
          symbol,
          asset_class: ASSET_CLASS,
          side: 'sell',
          qty: sellQty,
          fullClose: false,
          reason: `take_profit_half(entry=${entryPrice.toFixed(3)},mark=${currentPrice.toFixed(3)})`,
        });
        soldSymbols.add(symbol);
        continue;
      }
    }

    // Steady-state negative signal trim (only after bootstrap target met, requires fresh book)
    if (book && totalFills >= TARGET_MIN_FILLS && nowMs - lastOrderAt >= STEADY_COOLDOWN_MS) {
      const sig = evaluateSignal({ prices: priceHistories.get(symbol) || [], book });
      if (sig.action === 'trim') {
        intents.push({
          symbol,
          asset_class: ASSET_CLASS,
          side: 'sell',
          qty: pos.qtyText,
          fullClose: true,
          reason: sig.reason,
        });
        soldSymbols.add(symbol);
      }
    }
  }

  // 2. NEW OPENS / ADDS: strictly blocked when dailyHalted or in unwindMode
  if (dailyHalted || unwindMode) {
    return { intents, dailyHalted, dailyReturnPct, unwindMode };
  }

  const maxTotalUsd = equity * MAX_TOTAL_FRAC;
  const maxOrderUsd = equity * MAX_ORDER_FRAC;
  // Do NOT credit unconfirmed Phase-1 sells toward buy capacity (C3)
  let buyExposure = totalExposure;
  // Enforce cash-only constraint (I1)
  let remainingCash = Number.isFinite(cash) && cash >= 0 ? cash : equity;
  const bootstrapMode = totalFills < TARGET_MIN_FILLS;

  for (const item of universe) {
    if (item.exitOnly) continue; // Never buy held-only symbols outside selected universe (C2)
    if (buyExposure >= maxTotalUsd - MIN_ORDER_USD) break;
    if (remainingCash < MIN_ORDER_USD) break;

    const { symbol, book, tier, minQty = 5 } = item;
    if (soldSymbols.has(symbol)) continue; // Never sell & buy same symbol in one tick (C3)
    if (!book || nowMs - book.ts > PRICE_STALE_MS) continue;
    if (book.spread > MAX_SPREAD) continue;

    const pos = positions.get(symbol) || { qty: 0, qtyText: '0', avgEntryPrice: 0 };
    const meta = positionsMeta[symbol] || {};
    const currentUsd = pos.qty * book.mid;
    const marketCapFrac = tier === 3 ? TIER3_MARKET_FRAC : MAX_MARKET_FRAC;
    const maxMarketUsd = equity * marketCapFrac;
    const roomMarket = maxMarketUsd - currentUsd;
    const roomTotal = maxTotalUsd - buyExposure;
    const allowedUsd = Math.min(roomMarket, roomTotal, maxOrderUsd, remainingCash);

    if (allowedUsd < Math.max(MIN_ORDER_USD, minQty * book.ask * 1.05)) continue;

    const sig = evaluateSignal({ prices: priceHistories.get(symbol) || [], book });
    const lastOrderAt = meta.lastOrderAt || 0;

    if (bootstrapMode) {
      // Up to 3 small tranches per uncorrelated market (max ~1.8% equity, < Tier-3 2.5% cap)
      // and relaxed OBI floor (-0.65 on tight books <=0.01) so Day-1 >= 10 fills never stalls (I3).
      const tranches = meta.tranches || 0;
      if (tranches >= 3) continue;
      if (nowMs - lastOrderAt < BOOTSTRAP_COOLDOWN_MS) continue;
      const obiFloor = book.spread <= 0.01 ? -0.65 : -0.45;
      if (sig.obi < obiFloor || sig.momentum < -0.05) continue;

      const targetSlice = Math.min(allowedUsd, equity * BOOTSTRAP_TRANCHE_FRAC);
      if (targetSlice < Math.max(MIN_ORDER_USD, minQty * book.ask * 1.05)) continue;

      intents.push({
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        notional: targetSlice.toFixed(2),
        expectedPrice: book.mid,
        isBootstrap: true,
        reason: `bootstrap_t${tranches + 1}_tier${tier}(mid=${book.mid.toFixed(3)},spr=${book.spread.toFixed(3)},obi=${sig.obi.toFixed(2)},mom=${(sig.momentum * 100).toFixed(2)}%)`,
      });
      buyExposure += targetSlice;
      remainingCash -= targetSlice;
      if (intents.filter((x) => x.side === 'buy').length >= 2) break;
    } else {
      if (nowMs - lastOrderAt < STEADY_COOLDOWN_MS) continue;
      if (sig.action !== 'buy') continue;

      const targetSlice = Math.min(allowedUsd, equity * 0.01);
      if (targetSlice < Math.max(MIN_ORDER_USD, minQty * book.ask * 1.05)) continue;

      intents.push({
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        notional: targetSlice.toFixed(2),
        expectedPrice: book.mid,
        isBootstrap: false,
        reason: `${sig.reason}_tier${tier}`,
      });
      buyExposure += targetSlice;
      remainingCash -= targetSlice;
    }
  }

  return { intents, dailyHalted, dailyReturnPct, unwindMode };
}

/**
 * Exact annualized MPPM(gamma=10) formula from RULES.txt:
 * MPPM(gamma) = (365 / (1 - gamma)) * ln((1 / T) * sum_{t=1..T} ((1 + r_t) / (1 + rf_t))^(1 - gamma))
 */
export function computeMppm(dailyReturns, gamma = 10, rfDaily = 0) {
  if (!dailyReturns || dailyReturns.length === 0) return 0;
  let sumG = 0;
  for (const r of dailyReturns) {
    if (1 + r <= 0) return -100;
    sumG += ((1 + r) / (1 + rfDaily)) ** (1 - gamma);
  }
  const val = (365 / (1 - gamma)) * Math.log(sumG / dailyReturns.length);
  return Math.max(-100, val) || 0;
}
