// Atomic persistent state & heartbeat storage for Meridian Forecast.
// Guarantees monotonically increasing orderSeq across restarts so client_order_id
// is never reused or rolled back.

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

export function defaultState() {
  return {
    version: 1,
    orderSeq: 0,
    totalFills: 0,
    daily: {
      utcDate: null,
      startEquity: null,
      halted: false,
    },
    positionsMeta: {},
    fillsLedger: [],
    updatedAt: null,
  };
}

export function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
}

export function loadState(statePath) {
  if (!existsSync(statePath)) return defaultState();
  const raw = readFileSync(statePath, 'utf8');
  const parsed = JSON.parse(raw);
  return {
    ...defaultState(),
    ...parsed,
    orderSeq: Number.isInteger(parsed.orderSeq) && parsed.orderSeq >= 0 ? parsed.orderSeq : 0,
    totalFills: Number.isInteger(parsed.totalFills) && parsed.totalFills >= 0 ? parsed.totalFills : 0,
    daily: { ...defaultState().daily, ...(parsed.daily || {}) },
    positionsMeta: parsed.positionsMeta || {},
    fillsLedger: Array.isArray(parsed.fillsLedger) ? parsed.fillsLedger : [],
  };
}

export function saveState(statePath, state) {
  state.updatedAt = new Date().toISOString();
  if (state.fillsLedger.length > 200) {
    state.fillsLedger = state.fillsLedger.slice(-200);
  }
  atomicWriteJson(statePath, state);
}

/**
 * Allocate the next client_order_id ("mf1.<commit8>.<n>") and immediately persist
 * orderSeq to disk BEFORE the order HTTP request is sent.
 */
export function allocateClientOrderId(statePath, state, commit8, persist = true) {
  state.orderSeq += 1;
  if (persist) {
    saveState(statePath, state);
  }
  return `mf1.${commit8}.${state.orderSeq}`;
}

export function syncUtcDailyEquity(state, equity, nowMs = Date.now()) {
  const utcDate = new Date(nowMs).toISOString().slice(0, 10);
  if (state.daily.utcDate !== utcDate || !Number.isFinite(state.daily.startEquity) || state.daily.startEquity <= 0) {
    state.daily = {
      utcDate,
      startEquity: equity,
      halted: false,
    };
  }
}

export function writeHeartbeat(heartbeatPath, payload) {
  atomicWriteJson(heartbeatPath, {
    ...payload,
    updatedAt: new Date().toISOString(),
  });
}
