# Frozen Core + Momentum/Washout Rider — Solana 1H Bar Paper Bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/didinska21/sol1h26-0012r/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/didinska21/sol1h26-0012r/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

Deterministic TypeScript bot for the `solana-bars-1h` template: 7 symbols
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), hourly bars, 10,000 USDC paper
capital, 1-bar latency, 25% max weight per symbol, long only, 10 bps fee + 5 bps
slippage. Ranked by Net PnL on a future 72-hour window; a prize needs beating the
buy-and-hold baseline, with guardrails of at least 8 trades and max drawdown ≤ 25%.

## Strategy

1. **Frozen schedule first** — on the first tradable bar, buy an equal slice of all
   7 symbols so the book is invested immediately.
2. **Frozen core + causal rider every 12 bars** — 40% stays spread evenly over all
   7 symbols (the buy-and-hold anchor); 60% concentrates in three names chosen only
   from bars already seen: the top 2 by trailing 12-bar return (momentum rotation)
   plus 1 washout-harvest name, the worst 24-bar performer whose last 6 bars have
   stabilised (return above −1.5%). Rider weights cap at 24.5% per symbol.
3. **Drawdown brake** — total exposure scales with the median 12-bar return of the
   universe: 100% when positive, 85% when mildly negative, 45% below −1%.
4. Sells first, buys capped by cash on hand, top-ups over the next 3 bars; deltas
   under 1.2% of equity are skipped to avoid fee churn. No clock, no randomness —
   two runs produce byte-identical action logs.

Run it with `node main.ts` (Node ≥ 22.18); it speaks the
`agent-fun/bars-replay/v1` line protocol via the vendored `vendor/makefun-bars.ts`.

## Variant tournament (kit dev window, 136 hourly bars)

The dev window is a falling tape (all 7 symbols down 3–15%), so every variant is
negative in absolute terms; the contest is margin over buy-and-hold. Variants were
backtested with a local simulator (10 bps fee, 5 bps slippage, pool-depth impact,
1-bar latency) on the full dev window, three 72-bar slices, a mirrored
(sign-flipped returns) window as an up-market robustness check, and 2× fees.
Net PnL in USDC on 10,000 paper capital:

| Variant | dev 136 | first 72 | last 72 | mid 72 | mirror 136 | 2× fees |
|---|---|---|---|---|---|---|
| Buy-and-hold baseline | −869 | −686 | −312 | −18 | +872 | −897 |
| Top-4 relative strength, lb24, reb6, stop 4% | −1632 | −1337 | −482 | −157 | +288 | −1783 |
| Top-3 momentum, lb24, reb24, stop 5% | −1390 | −1190 | −304 | +50 | +401 | −1469 |
| Washout bottom-3, lb24, reb12 | −874 | −647 | −359 | −32 | +1067 | −1006 |
| Frozen 40% core + washout rider | −512 | −260 | −350 | −74 | +728 | −622 |
| Binary drawdown brake 3% | −1094 | −776 | −517 | −57 | −1355 | −1371 |
| Frozen 50% core + RS/vol top-3 rider + brake | −518 | −343 | −345 | −142 | +209 | −556 |
| Frozen 50% core + momentum top-3 rider, lb12, gate 65% | −618 | −448 | −272 | −101 | +803 | −718 |
| Regime top-4 rotation, lb12, exposure tiers | −613 | −303 | −318 | −167 | +933 | −750 |
| **This bot: frozen 40% core + 2 momentum + 1 washout rider, gate 45% (sim)** | **−497** | **−363** | **−267** | **−100** | **+909** | **−615** |

Lessons the tournament forced: pure momentum rotation at 24-bar lookbacks loses
badly in a falling, mean-reverting tape; anchoring 40% in a frozen equal-weight
core, keeping the rider to a 12-bar lookback rebalanced every 12 bars, harvesting
one stabilised washout name, and gating total exposure by the median 12-bar return
is the robust plateau (core 30–50% scores within ~15 USDC on dev).

## Local grade (kit CLI, dev window)

`grade-local --driver process` on the official kit: **net PnL −501.24 USDC**
(return −5.01%, 90% interval −760.05 … −236.34), 63 trades over 7 symbols,
max drawdown 5.78%, 0 rejected orders, guardrails met, second execution
reproduced byte for byte. Buy-and-hold on the same window grades at
**−869.34 USDC** (max drawdown 10.92%), so this bot beats the baseline by
**+368.09 USDC** on dev. Honest caveat: dev is one falling window; the final is a
future 72-hour window nobody has seen, and the mirror check (+909 vs +872 for
buy-and-hold) is a synthetic sign-flip, not a promise.
