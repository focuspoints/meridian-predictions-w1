// Live prediction market trading bot for Meridian Forecast (predicted-predictions-week-01).
// Runs outside the make.fun sandbox on Node 22+ with zero third-party dependencies.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ASSET_CLASS,
  TIME_IN_FORCE,
  UNIVERSE_REFRESH_MS,
  loadRuntimeConfig,
} from './config.mjs';
import { createApiClient } from './api.mjs';
import {
  loadState,
  saveState,
  allocateClientOrderId,
  syncUtcDailyEquity,
  writeHeartbeat,
} from './state.mjs';
import {
  fetchOpenPredictionInstruments,
  matchPolymarketContracts,
  fetchOrderBooks,
  fetchPriceHistory,
  selectUniverse,
} from './universe.mjs';
import { planTickOrders } from './strategy.mjs';

function log(level, msg, meta = null) {
  const ts = new Date().toISOString();
  const suffix = meta ? ` ${JSON.stringify(meta)}` : '';
  console.log(`[${ts}] [${level}] ${msg}${suffix}`);
}

async function refreshUniverse(runtime) {
  const listed = await fetchOpenPredictionInstruments(runtime.api);
  const matched = await matchPolymarketContracts([...listed.keys()]);
  const books = await fetchOrderBooks([...matched.values()].map((c) => c.tokenId));
  const enriched = [...matched.values()].map((c) => ({
    ...c,
    book: books.get(c.tokenId) || null,
    minQty: listed.get(c.symbol)?.minQty ?? 5,
  }));
  const selected = selectUniverse(enriched);

  // Store tokenId map for both selected and any already-held symbols
  for (const c of matched.values()) {
    runtime.tokenBySymbol.set(c.symbol, c.tokenId);
  }
  runtime.universe = selected;
  runtime.nextUniverseRefresh = Date.now() + UNIVERSE_REFRESH_MS;

  // Seed historical mid-prices once per newly selected symbol
  for (const item of selected) {
    if (!runtime.priceHistories.has(item.symbol)) {
      try {
        const hist = await fetchPriceHistory(item.tokenId, '1w');
        runtime.priceHistories.set(item.symbol, hist.slice(-48).map((pt) => pt.price));
      } catch (err) {
        log('WARN', `history seed failed for ${item.symbol}: ${err.message}`);
        runtime.priceHistories.set(item.symbol, item.book ? [item.book.mid] : []);
      }
    }
  }

  log('INFO', `universe refreshed (${selected.length} uncorrelated markets)`, {
    markets: selected.map((s) => ({ sym: s.symbol, tier: s.tier, mid: Number(s.book.mid.toFixed(3)), spr: Number(s.book.spread.toFixed(3)) })),
  });
}

async function fetchVerifiedFillCount(api) {
  try {
    const doc = await api.get('/v1/orders?limit=200');
    const items = doc.items || doc.orders || [];
    let filled = 0;
    for (const o of items) {
      if (o.asset_class !== ASSET_CLASS) continue;
      const st = String(o.status || '').toLowerCase();
      const fq = Number(o.filled_qty ?? 0);
      if (st === 'filled' || fq > 0) filled += 1;
    }
    return filled;
  } catch {
    return null;
  }
}

async function runTick(runtime) {
  runtime.tick += 1;
  const nowMs = Date.now();

  let account;
  let posDoc;
  if (runtime.cfg.dryRun && !runtime.cfg.apiKey) {
    // Offline dry-run fallback when CT_API_KEY is omitted (I7)
    account = { equity: '100000', cash: '100000' };
    posDoc = { items: [] };
  } else {
    [account, posDoc] = await Promise.all([
      runtime.api.get('/v1/account'),
      runtime.api.get('/v1/positions'),
    ]);
  }

  const equity = Number(account.equity ?? 0);
  const cash = Number(account.cash ?? equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }

  syncUtcDailyEquity(runtime.state, equity, nowMs);

  const positions = new Map();
  for (const p of posDoc.items || []) {
    // Filter strictly to asset_class === "prediction" (I4)
    if (p.asset_class && p.asset_class !== ASSET_CLASS) continue;
    const qty = Number(p.qty ?? 0);
    if (qty > 0) {
      const mv = Number(p.market_value ?? 0);
      const markPrice = Number(p.current_price ?? p.mark_price ?? (mv > 0 ? mv / qty : 0));
      positions.set(String(p.symbol), {
        qty,
        qtyText: String(p.qty),
        avgEntryPrice: Number(p.avg_entry_price ?? p.average_price ?? 0),
        markPrice: Number.isFinite(markPrice) && markPrice > 0 ? markPrice : 0,
      });
    }
  }

  // Clear stale entryPrice for any closed positions (C5)
  for (const sym of Object.keys(runtime.state.positionsMeta)) {
    if (!positions.has(sym) && runtime.state.positionsMeta[sym]?.entryPrice) {
      runtime.state.positionsMeta[sym] = {
        ...runtime.state.positionsMeta[sym],
        entryPrice: 0,
      };
    }
  }

  // Reconcile verified fills from exchange so bootstrapMode never shuts off prematurely (C4)
  if (!runtime.cfg.dryRun) {
    const verified = await fetchVerifiedFillCount(runtime.api);
    if (verified !== null) {
      runtime.state.totalFills = verified;
    }
  }

  if (runtime.universe.length === 0 || nowMs >= runtime.nextUniverseRefresh) {
    await refreshUniverse(runtime);
  }

  // Fetch fresh books for all universe symbols AND any currently held symbols
  const neededSymbols = [...new Set([...runtime.universe.map((u) => u.symbol), ...positions.keys()])];
  const tokenIds = neededSymbols.map((s) => runtime.tokenBySymbol.get(s)).filter(Boolean);
  const freshBooks = await fetchOrderBooks(tokenIds);

  // NEVER fall back to stale u.book when fresh book is missing (C1)
  const liveUniverse = runtime.universe.map((u) => {
    const fresh = freshBooks.get(u.tokenId) || null;
    if (fresh) {
      const hist = runtime.priceHistories.get(u.symbol) || [];
      hist.push(fresh.mid);
      if (hist.length > 64) hist.shift();
      runtime.priceHistories.set(u.symbol, hist);
    }
    return { ...u, book: fresh };
  });

  // Include held symbols outside selected universe as exitOnly: true (C2)
  const inUniverse = new Set(liveUniverse.map((u) => u.symbol));
  for (const sym of positions.keys()) {
    if (!inUniverse.has(sym)) {
      const tid = runtime.tokenBySymbol.get(sym);
      const book = tid ? (freshBooks.get(tid) || null) : null;
      liveUniverse.push({ symbol: sym, tier: 3, book, minQty: 5, group: `held:${sym}`, exitOnly: true });
    }
  }

  const plan = planTickOrders({
    nowMs,
    equity,
    cash,
    dailyStartEquity: runtime.state.daily.startEquity,
    dailyAlreadyHalted: Boolean(runtime.state.daily.halted),
    positions,
    positionsMeta: runtime.state.positionsMeta,
    universe: liveUniverse,
    priceHistories: runtime.priceHistories,
    totalFills: runtime.state.totalFills,
  });

  runtime.state.daily.halted = plan.dailyHalted;

  let dryIdx = 0;
  for (const intent of plan.intents) {
    if (runtime.cfg.dryRun) {
      dryIdx += 1;
      const previewId = `mf1.${runtime.cfg.commit8}.${runtime.state.orderSeq + dryIdx}`;
      log('DRY_RUN', `would submit ${intent.side} ${intent.symbol}`, {
        client_order_id: previewId,
        asset_class: intent.asset_class,
        notional: intent.notional,
        qty: intent.qty,
        reason: intent.reason,
      });
      continue;
    }

    const clientOrderId = allocateClientOrderId(runtime.cfg.statePath, runtime.state, runtime.cfg.commit8, true);
    const orderRequest = {
      client_order_id: clientOrderId,
      symbol: intent.symbol,
      asset_class: ASSET_CLASS,
      side: intent.side,
      type: 'market',
      time_in_force: TIME_IN_FORCE,
      ...(intent.side === 'buy' ? { notional: intent.notional } : { qty: intent.qty }),
    };

    try {
      const accepted = await runtime.api.postOrder(orderRequest);
      const status = String(accepted.order?.status ?? 'accepted');
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      const rawFillPrice = Number(accepted.order?.filled_avg_price ?? 0);
      const fillPrice = Number.isFinite(rawFillPrice) && rawFillPrice > 0 ? rawFillPrice : (intent.expectedPrice || 0);
      const filledQty = Number(accepted.order?.filled_qty ?? 0);
      const isFilled = status.toLowerCase() === 'filled' || filledQty > 0;

      const prevMeta = runtime.state.positionsMeta[intent.symbol] || { entryPrice: 0, tranches: 0, lastOrderAt: 0 };
      if (intent.side === 'buy') {
        const nextTranches = prevMeta.tranches + (isFilled ? 1 : 0);
        const pos = positions.get(intent.symbol);
        const nextEntry = pos?.avgEntryPrice > 0 ? pos.avgEntryPrice : (fillPrice || prevMeta.entryPrice);
        runtime.state.positionsMeta[intent.symbol] = {
          entryPrice: nextEntry,
          tranches: nextTranches,
          lastOrderAt: nowMs,
          lastReason: intent.reason,
        };
      } else {
        runtime.state.positionsMeta[intent.symbol] = {
          ...prevMeta,
          entryPrice: intent.fullClose ? 0 : prevMeta.entryPrice,
          lastOrderAt: nowMs,
          lastReason: intent.reason,
        };
      }

      if (isFilled) {
        runtime.state.totalFills += 1;
      }
      runtime.state.fillsLedger.push({
        ts: new Date(nowMs).toISOString(),
        client_order_id: clientOrderId,
        order_id: orderId,
        symbol: intent.symbol,
        side: intent.side,
        notional: intent.notional || null,
        qty: intent.qty || null,
        status,
        filled_qty: filledQty,
        reason: intent.reason,
      });
      saveState(runtime.cfg.statePath, runtime.state);

      log('ORDER', `${intent.side.toUpperCase()} ${intent.symbol}`, {
        client_order_id: clientOrderId,
        order_id: orderId,
        notional: intent.notional || null,
        qty: intent.qty || null,
        status,
        total_fills: runtime.state.totalFills,
        reason: intent.reason,
      });
    } catch (err) {
      log('ERROR', `order refused for ${intent.symbol}: ${err.message}`, {
        client_order_id: clientOrderId,
        reason: intent.reason,
      });
    }
  }

  // Compute exposure for heartbeat (M2: avoid 0 ?? 0.5 bug)
  let totalExposure = 0;
  for (const [sym, p] of positions.entries()) {
    const tid = runtime.tokenBySymbol.get(sym);
    const liveMid = tid ? freshBooks.get(tid)?.mid : 0;
    const mid = liveMid > 0 ? liveMid : (p.markPrice > 0 ? p.markPrice : (p.avgEntryPrice > 0 ? p.avgEntryPrice : 0.5));
    totalExposure += p.qty * mid;
  }

  writeHeartbeat(runtime.cfg.heartbeatPath, {
    tick: runtime.tick,
    mode: runtime.cfg.dryRun ? 'dry_run' : 'live',
    commit8: runtime.cfg.commit8,
    equity: Number(equity.toFixed(2)),
    cash: Number(cash.toFixed(2)),
    dailyStartEquity: Number((runtime.state.daily.startEquity ?? equity).toFixed(2)),
    dailyReturnPct: Number((plan.dailyReturnPct ?? 0).toFixed(4)),
    dailyHalted: plan.dailyHalted,
    unwindMode: plan.unwindMode,
    openPositions: positions.size,
    totalExposureFrac: Number((totalExposure / equity).toFixed(4)),
    orderSeq: runtime.state.orderSeq,
    totalFills: runtime.state.totalFills,
    universeSize: liveUniverse.length,
    lastError: null,
  });

  if (!runtime.cfg.dryRun) {
    saveState(runtime.cfg.statePath, runtime.state);
  }
}

export async function main() {
  const cfg = loadRuntimeConfig(process.env);
  const state = loadState(cfg.statePath);
  const api = createApiClient({ baseUrl: cfg.apiUrl, apiKey: cfg.apiKey });

  const runtime = {
    cfg,
    state,
    api,
    tick: 0,
    universe: [],
    nextUniverseRefresh: 0,
    tokenBySymbol: new Map(),
    priceHistories: new Map(),
  };

  log('INFO', 'Meridian Forecast bot starting', {
    mode: cfg.dryRun ? 'dry_run' : 'live',
    commit8: cfg.commit8,
    pollSec: cfg.pollSec,
    orderSeq: state.orderSeq,
    totalFills: state.totalFills,
    assetClass: ASSET_CLASS,
  });

  while (true) {
    try {
      await runTick(runtime);
    } catch (err) {
      log('ERROR', `tick ${runtime.tick} failed: ${err.message}`);
      try {
        writeHeartbeat(cfg.heartbeatPath, {
          tick: runtime.tick,
          mode: cfg.dryRun ? 'dry_run' : 'live',
          commit8: cfg.commit8,
          orderSeq: runtime.state.orderSeq,
          totalFills: runtime.state.totalFills,
          lastError: err.message,
        });
      } catch {
        // Ignore secondary heartbeat write errors
      }
    }
    if (cfg.runOnce) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
