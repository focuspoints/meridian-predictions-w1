// Prediction market universe discovery, Polymarket CLOB order-book parsing,
// thematic deduplication, and tiered contract selection.

import { createHash } from 'node:crypto';
import {
  ASSET_CLASS,
  MIN_EXPIRY_MS,
  MAX_SPREAD,
  TIER1_MIN_PRICE,
  TIER1_MAX_PRICE,
  TIER2_MIN_PRICE,
  TIER2_MAX_PRICE,
  TIER3_MIN_PRICE,
  TIER3_MAX_PRICE,
  MIN_UNCORRELATED_MARKETS,
  MAX_UNCORRELATED_MARKETS,
} from './config.mjs';

/**
 * Derive predicted.gg's canonical Polymarket contract symbol from market slug, side, and token id.
 */
export function buildContractSymbol(slug, side, tokenId) {
  const suffix = `_${side}.POLYMARKET`;
  let base = String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const maxBase = 64 - suffix.length;
  if (base.length > maxBase) {
    const hash = createHash('sha256').update(`${base}:${tokenId}`).digest('hex').slice(0, 8).toUpperCase();
    base = `${base.slice(0, maxBase - 9).replace(/_$/, '')}_${hash}`;
  }
  return base + suffix;
}

/**
 * Coarse thematic bucket so correlated markets (e.g. two Cuba regime markets or
 * multiple candidates in the same election) are not double-counted as uncorrelated.
 */
export function thematicGroup(eventSlug, slug) {
  const s = `${eventSlug || ''} ${slug || ''}`.toLowerCase();
  if (/cuba|diaz-canel|miguel-d/.test(s)) return 'theme:cuba';
  if (/french-presidential|france/.test(s)) return 'theme:france-2027';
  if (/israel.*iran|iran.*israel|strait-of-hormuz|iranian-regime/.test(s)) return 'theme:middle-east-iran';
  if (/fed-decision|interest-rate/.test(s)) return 'theme:us-fed-jan-2027';
  if (/satoshi|bitcoin|btc/.test(s)) return 'theme:crypto-btc';
  if (/republican-presidential-nominee/.test(s)) return 'theme:us-gop-2028';
  if (/democratic-presidential-nominee/.test(s)) return 'theme:us-dem-2028';
  if (/presidential-election-winner-2028/.test(s)) return 'theme:us-pres-2028';
  if (/epl-2027|english-premier/.test(s)) return 'theme:epl-2027';
  if (/highest-grossing-movie/.test(s)) return 'theme:box-office-2026';
  if (/russia.*ukraine|putin/.test(s)) return 'theme:russia-ukraine';
  return `event:${eventSlug || slug}`;
}

export function parseOrderBook(rawBook, nowMs = Date.now()) {
  const bids = (rawBook.bids || [])
    .map((l) => ({ price: Number(l.price), size: Number(l.size) }))
    .filter((l) => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0)
    .sort((a, b) => b.price - a.price);
  const asks = (rawBook.asks || [])
    .map((l) => ({ price: Number(l.price), size: Number(l.size) }))
    .filter((l) => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0)
    .sort((a, b) => a.price - b.price);

  if (bids.length === 0 || asks.length === 0) return null;
  const bid = bids[0].price;
  const ask = asks[0].price;
  if (bid >= ask || bid <= 0 || ask >= 1) return null;

  const mid = (bid + ask) / 2;
  const spread = ask - bid;
  const bidDepth3 = bids.slice(0, 3).reduce((acc, l) => acc + l.size * l.price, 0);
  const askDepth3 = asks.slice(0, 3).reduce((acc, l) => acc + l.size * l.price, 0);
  const totalDepth = bidDepth3 + askDepth3;
  const obi = totalDepth > 0 ? (bidDepth3 - askDepth3) / totalDepth : 0;

  return {
    tokenId: rawBook.asset_id,
    bid,
    ask,
    mid,
    spread,
    relSpread: spread / mid,
    bidDepth3,
    askDepth3,
    obi,
    ts: nowMs,
  };
}

/**
 * Pure selector: given enriched candidates (already matched to predicted.gg tradable
 * asset_class="prediction" instruments with live books), pick 6..8 uncorrelated markets.
 * Always prioritizes Tier 1 ([0.25, 0.75]), stepping down to Tier 2/3 only when the
 * exchange lists fewer than 6 uncorrelated Tier-1 markets.
 */
export function selectUniverse(candidates, opts = {}) {
  const minExpiryMs = opts.minExpiryMs ?? MIN_EXPIRY_MS;
  const maxSpread = opts.maxSpread ?? MAX_SPREAD;
  const minCount = opts.minCount ?? MIN_UNCORRELATED_MARKETS;
  const maxCount = opts.maxCount ?? MAX_UNCORRELATED_MARKETS;

  const baseValid = candidates.filter((c) => {
    if (!c.book) return false;
    if (!Number.isFinite(c.endsMs) || c.endsMs < minExpiryMs) return false;
    if (c.book.spread > maxSpread) return false;
    if (c.book.mid <= 0.05 || c.book.mid >= 0.96) return false;
    return true;
  });

  const tiers = [
    { tier: 1, minP: TIER1_MIN_PRICE, maxP: TIER1_MAX_PRICE, preferHigh: false },
    { tier: 2, minP: TIER2_MIN_PRICE, maxP: TIER2_MAX_PRICE, preferHigh: true },
    { tier: 3, minP: TIER3_MIN_PRICE, maxP: TIER3_MAX_PRICE, preferHigh: true },
  ];

  const chosen = [];
  const usedGroups = new Set();
  const usedSlugs = new Set();

  for (const t of tiers) {
    if (chosen.length >= maxCount) break;
    if (t.tier > 1 && chosen.length >= minCount) break;

    const pool = baseValid
      .filter((c) => c.book.mid >= t.minP && c.book.mid <= t.maxP)
      .filter((c) => !usedGroups.has(c.group) && !usedSlugs.has(c.slug))
      .sort((a, b) => {
        // For Tier 2/3, prefer higher-priced side (>= 0.50) to minimize relative spread & variance.
        if (t.preferHigh) {
          const aHigh = a.book.mid >= 0.5 ? 1 : 0;
          const bHigh = b.book.mid >= 0.5 ? 1 : 0;
          if (aHigh !== bHigh) return bHigh - aHigh;
        }
        // Rank by liquidity-adjusted score: high 24h volume, tight relative spread.
        const scoreA = Math.log10(Math.max(10, a.vol24)) - a.book.relSpread * 40;
        const scoreB = Math.log10(Math.max(10, b.vol24)) - b.book.relSpread * 40;
        return scoreB - scoreA;
      });

    for (const c of pool) {
      if (chosen.length >= maxCount) break;
      if (t.tier > 1 && chosen.length >= minCount) break;
      if (usedGroups.has(c.group) || usedSlugs.has(c.slug)) continue;
      usedGroups.add(c.group);
      usedSlugs.add(c.slug);
      chosen.push({ ...c, tier: t.tier });
    }
  }

  return chosen;
}

async function fetchJson(url, init = {}, maxRetries = 3) {
  let lastErr;
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(20_000),
        headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers || {}) },
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} from ${new URL(url).host}${new URL(url).pathname}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      const retryable = !err.status || err.status === 429 || err.status >= 500;
      if (!retryable || attempt === maxRetries - 1) throw err;
      await new Promise((r) => setTimeout(r, 400 * (2 ** attempt)));
    }
  }
  throw lastErr;
}

export async function fetchOpenPredictionInstruments(apiClient) {
  const items = new Map();
  let cursor = '';
  let pages = 0;
  do {
    const qs = `/v1/instruments?asset_class=${ASSET_CLASS}&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await apiClient.get(qs);
    for (const it of page.items || []) {
      if (it.asset_class === ASSET_CLASS && it.tradable && !it.close_only) {
        items.set(it.symbol, {
          symbol: it.symbol,
          name: it.name || it.symbol,
          minQty: Number(it.min_qty) || 5,
          qtyIncrement: Number(it.qty_increment) || 0.01,
          outcomeSide: String(it.outcome_side || '').toUpperCase(),
        });
      }
    }
    cursor = page.has_more ? page.next_cursor : '';
    pages += 1;
  } while (cursor && pages < 12);
  return items;
}

export async function matchPolymarketContracts(listedSymbols, maxScan = 2000) {
  const wanted = new Set(listedSymbols);
  const matched = new Map();
  const parseList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

  for (let offset = 0; offset < maxScan && matched.size < wanted.size; offset += 100) {
    const mkts = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    for (const m of mkts) {
      const tokens = parseList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const eventSlug = m.events?.[0]?.slug || m.slug;
      const endsMs = Date.parse(m.endDate);
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = buildContractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol) && !matched.has(symbol)) {
          matched.set(symbol, {
            symbol,
            slug: m.slug,
            eventSlug,
            group: thematicGroup(eventSlug, m.slug),
            side,
            tokenId: tokens[i],
            vol24: Number(m.volume24hr) || 0,
            liquidity: Number(m.liquidityNum ?? m.liquidity) || 0,
            endsAt: m.endDate,
            endsMs,
          });
        }
      }
    }
    if (mkts.length < 100) break;
  }
  return matched;
}

export async function fetchOrderBooks(tokenIds) {
  const map = new Map();
  if (tokenIds.length === 0) return map;
  const nowMs = Date.now();
  // Batch in chunks of 50 to avoid payload limits
  for (let i = 0; i < tokenIds.length; i += 50) {
    const chunk = tokenIds.slice(i, i + 50);
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const parsed = parseOrderBook(doc, nowMs);
      if (parsed) map.set(parsed.tokenId, parsed);
    }
  }
  return map;
}

export async function fetchPriceHistory(tokenId, interval = '1w') {
  const url = `https://data-api.polymarket.com/v2/prices-history?token_id=${encodeURIComponent(tokenId)}&interval=${encodeURIComponent(interval)}`;
  const doc = await fetchJson(url);
  return (doc.data || [])
    .map((pt) => ({ ts: Number(pt.timestamp) * 1000, price: Number(pt.price) }))
    .filter((pt) => Number.isFinite(pt.ts) && Number.isFinite(pt.price) && pt.price > 0 && pt.price < 1)
    .sort((a, b) => a.ts - b.ts);
}
