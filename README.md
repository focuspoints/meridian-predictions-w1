# Meridian Forecast (`predicted-predictions-week-01`)

[![make.fun competition](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/focuspoints/meridian-predictions-w1/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/focuspoints/meridian-predictions-w1/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01)

Risk-controlled, low-turnover binary prediction market trading bot built for [predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01) on `predicted.gg` (`asset_class: "prediction"`, cash-only, zero third-party dependencies, Node.js 22+).

## Architecture

- **`main.ts`**: Offline make.fun sandbox entrypoint (`env_secrets: false`). Validates and copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (`/bot`) to `MAKEFUN_OUTPUT_DIR` (`/output`).
- **`src/universe.mjs`**: Queries `GET /v1/instruments?asset_class=prediction&resolution_status=open`, maps live contracts to Polymarket Gamma metadata and CLOB order books (`POST /books`), filters `spread <= 0.03` and `endDate >= 2027-01-05T23:47:00Z` (deadline + 3 days), deduplicates by thematic event group to guarantee `>= 6` uncorrelated markets, and uses tiered price bands (Tier 1 `[0.25, 0.75]` prioritized first; Tier 2 `[0.15, 0.85]` and Tier 3 `[0.08, 0.94]` only when fewer than 6 uncorrelated Tier-1 markets are listed).
- **`src/strategy.mjs`**: Variance-averse strategy tuned for `MPPM(gamma=10)`:
  - **Day-1 Natural Diversified Bootstrap**: Enters `>= 6` uncorrelated markets in up to 3 small staged tranches (`0.6%` equity per tranche, `>= 3 min` cooldown, spread & order-book imbalance checked) to clear the `>= 10` fills gate without wash trading or self-crossing.
  - **Steady-State Mean-Reversion + Hold**: Low-turnover dip-buying when price pulls back below slow EMA with supportive order-book imbalance (`OBI`) and net edge exceeding round-trip spread drag; avoids chasing short-term noise.
  - **Hard Risk Guardrails**: Per-market cap `<= 4%` equity (`<= 2.5%` for Tier-3), total portfolio cap `<= 20%` equity, single-order cap `<= 2%` equity, stop-loss at `-25%` of entry cost or `-0.12` absolute price drop, UTC daily loss halt at `-1%` equity (blocks new buys while still permitting stop-loss exits), `> 5m` stale-price block, and gradual unwind during the final 12 hours before `2027-01-02T23:47:00Z`.
- **`src/state.mjs` & `src/api.mjs`**: Atomic JSON persistence of monotonically increasing `orderSeq` (`mf1.<commit8>.<n>`) written before every order submission, heartbeat file updated every tick, and transport-level enforcement of `asset_class === "prediction"` and valid `mf1.<commit8>.<n>` tags.

## Real 7-Day Historical Backtest & Stress Tests

Data sources: live open instruments from `api.predicted.gg`, metadata from `gamma-api.polymarket.com`, live bid/ask spreads from `clob.polymarket.com/books`, and 7-day 5-minute price history (aggregated to 169 hourly bars across 8 UTC splits) from `data-api.polymarket.com/v2/prices-history`. Full output in [`results/backtest.json`](results/backtest.json).

Assumptions: half live CLOB bid-ask spread slippage + `10 bps` explicit fee per side, full cash (no leverage), stop-loss `-25%` cost / `-0.12` abs, daily `-1%` halt, final-12h unwind.

| Run / Scenario | Trades | Closed | Win Rate | Total Return | Max DD | MPPM (γ=10) |
|---|---:|---:|---:|---:|---:|---:|
| **Baseline (0.6% slice, 6 uncorrelated markets)** | 20 | 7 | 57.14% | 0.1171% | 0.2107% | 0.0530 |
| Sensitivity: Conservative (`0.4%` slice, `14%` max total) | 20 | 7 | 57.14% | 0.0781% | 0.1406% | 0.0355 |
| Sensitivity: Wider (`1.0%` slice, `20%` max total) | 20 | 7 | 57.14% | 0.1951% | 0.3505% | 0.0879 |
| Stress: 2× Spread Widening (`15 bps` fee) | 20 | 7 | 42.86% | 0.0192% | 0.2171% | 0.0082 |
| Stress: Correlated `-15%` Shock on Day 3 | 37 | 14 | 14.29% | -1.7512% | 2.0171% | -0.8330 |
| Stress: Sudden `-0.15` Gap Drop on Day 3 (Stop-Loss) | 28 | 11 | 18.18% | -1.2775% | 1.6376% | -0.6152 |

*Design takeaway*: Moving from naive momentum chasing (53 trades, `-1.29%` return, `1.29%` max DD) to low-turnover diversified dip-value holding delivered `+0.1171%` (`MPPM γ=10 = +0.0530`, `0.2107%` max DD, remaining positive even under 2× spread widening) while keeping worst-case correlated shock drawdowns around `1.6%–2.0%` (vs. the `-100` liquidation floor).

## Running & Testing

```bash
npm test                                                       # Unit tests (risk caps, counter persistence, stop-loss, unwind, MPPM)
npm run backtest                                               # Re-run 7-day Polymarket backtest -> results/backtest.json
CT_API_KEY=... RACE_COMMIT8=<8hex> DRY_RUN=1 ONCE=1 npm run bot  # Single dry-run evaluation cycle (no orders placed)
```

## License

MIT — see [`LICENSE`](LICENSE).
