// Configuration and hard risk constants for Meridian Forecast (predicted-predictions-week-01).

export const COMPETITION_SLUG = 'predicted-predictions-week-01';
export const ASSET_CLASS = 'prediction'; // Hard-coded: never trade non-prediction assets live.
export const TIME_IN_FORCE = 'gtc';

// Race window in UTC (from kit RULES.txt)
export const RACE_START_UTC = '2026-12-26T23:47:00Z';
export const RACE_END_UTC = '2027-01-02T23:47:00Z';
export const RACE_END_MS = Date.parse(RACE_END_UTC);

// Contract selection constraints
export const EXPIRY_BUFFER_DAYS = 3;
export const MIN_EXPIRY_MS = RACE_END_MS + EXPIRY_BUFFER_DAYS * 86_400_000; // >= 2027-01-05T23:47:00Z
export const MAX_SPREAD = 0.03;
export const TIER1_MIN_PRICE = 0.25;
export const TIER1_MAX_PRICE = 0.75;
export const TIER2_MIN_PRICE = 0.15;
export const TIER2_MAX_PRICE = 0.85;
export const TIER3_MIN_PRICE = 0.08;
export const TIER3_MAX_PRICE = 0.94;
export const MIN_UNCORRELATED_MARKETS = 6;
export const MAX_UNCORRELATED_MARKETS = 8;

// Portfolio & risk limits (MPPM gamma=10 variance-averse sizing)
export const MAX_MARKET_FRAC = 0.04;       // <= 4% equity per market
export const TIER3_MARKET_FRAC = 0.025;    // tighter <= 2.5% cap for Tier-3 fallback markets
export const MAX_TOTAL_FRAC = 0.20;        // <= 20% equity total across all prediction positions
export const MAX_ORDER_FRAC = 0.02;        // <= 2% equity per single order (platform max is 25%)
export const BOOTSTRAP_TRANCHE_FRAC = 0.006; // 0.6% equity per staged entry tranche
export const MIN_ORDER_USD = 25;           // ensures qty >= min_qty (5) on contracts up to $0.94

// Stop-loss, daily circuit breaker, and unwind
export const STOP_LOSS_COST_FRAC = 0.25;   // exit if mark <= entry * (1 - 0.25)
export const STOP_LOSS_ABS_DROP = 0.12;    // exit if mark <= entry - 0.12
export const TAKE_PROFIT_ABS_GAIN = 0.08;  // partial/full profit lock on +0.08 favorable move
export const DAILY_LOSS_HALT_FRAC = 0.01;  // halt new opens if UTC daily equity drop >= 1%
export const PRICE_STALE_MS = 5 * 60 * 1000; // 5 minutes max price age for opens/adds
export const UNWIND_HOURS_BEFORE_END = 12; // gradually close all positions in final 12h

// Activity & pacing
export const TARGET_MIN_FILLS = 10;
export const BOOTSTRAP_COOLDOWN_MS = 3 * 60 * 1000;  // 3m between staged tranches on same market
export const STEADY_COOLDOWN_MS = 30 * 60 * 1000;    // 30m between steady-state rebalances
export const DEFAULT_POLL_SEC = 60;
export const UNIVERSE_REFRESH_MS = 6 * 3600 * 1000;  // refresh universe every 6h

export const COMMIT8_RE = /^[0-9a-f]{8}$/i;

export function loadRuntimeConfig(env = process.env) {
  const apiUrl = (env.PREDICTED_API_URL || env.CT_API_URL || 'https://api.predicted.gg').trim().replace(/\/+$/, '');
  const apiKey = (env.CT_API_KEY || '').trim();
  const commit8 = (env.RACE_COMMIT8 || '').trim().toLowerCase();
  const dryRun = env.DRY_RUN === '1' || env.DRY_RUN === 'true';
  const runOnce = env.ONCE === '1' || env.ONCE === 'true';
  const pollSec = Math.max(15, Number(env.POLL_INTERVAL_SEC) || DEFAULT_POLL_SEC);
  const statePath = (env.STATE_PATH || './state/bot-state.json').trim();
  const heartbeatPath = (env.HEARTBEAT_PATH || './state/heartbeat.json').trim();

  if (!dryRun && !apiKey) {
    throw new Error('CT_API_KEY is required when DRY_RUN is not set');
  }
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hex characters');
  }

  return {
    apiUrl,
    apiKey,
    commit8,
    dryRun,
    runOnce,
    pollSec,
    statePath,
    heartbeatPath,
  };
}
