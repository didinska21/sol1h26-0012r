// Frozen-core + causal-rider bot for the solana-bars-1h template (7 symbols, hourly
// bars, 10,000 USDC paper capital, 1-bar latency, 25% max weight, long only).
//
// Design (chosen by a variant tournament on the kit dev window, see README):
//   1. Frozen schedule first: on the first tradable bar buy an equal slice of every
//      symbol, so the book is invested from bar one instead of waiting for a signal.
//   2. From bar 12, every 12 bars the book splits into a frozen core (40% spread
//      evenly over all 7 symbols, the buy-and-hold anchor) and a causal rider (60%)
//      concentrated in three names chosen only from bars already seen:
//        - the top 2 by trailing 12-bar return (momentum rotation), and
//        - 1 washout-harvest name: the worst 24-bar performer whose last 6 bars have
//          stabilised (return above -1.5%), bought for the bounce; before bar 24, or
//          when no washout has stabilised, the third slot goes to momentum #3.
//      Rider weights are capped at 24.5% per symbol; leftover rider capital is
//      redistributed to rider names with room, then to the core.
//   3. Drawdown brake via a regime gate: total exposure scales with the median
//      12-bar return across the universe — 100% when positive, 85% when mildly
//      negative, 45% when below -1%. In a falling tape the bot holds less than
//      buy-and-hold; in a rising tape the rider concentrates in the leaders, which
//      is how it aims to beat buy-and-hold.
//   4. Orders move the book toward the target weights; sells go first and buys are
//      capped by cash on hand, with top-ups over the next 3 bars as sell proceeds
//      land. Deltas under 1.2% of equity are skipped to avoid fee churn.
//
// Everything is a pure function of bars seen so far: no clock, no randomness, no
// network, so two runs produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_FRAC = 0.4;
const MOM_LOOKBACK = 12;
const WASH_LOOKBACK = 24;
const WASH_STABILISE_BARS = 6;
const WASH_STABILISE_MIN = -0.015;
const REBALANCE_EVERY = 12;
const MAX_WEIGHT = 0.245; // stay just under the 25% harness cap
const MIN_DELTA_FRAC = 0.012; // skip rebalances smaller than 1.2% of equity
const MAX_SLIPPAGE_BPS = 10_000; // fills matter more than price protection here

/** Close history per symbol, oldest first, one entry per batch that priced it. */
const closes = new Map<string, number[]>();
/** Current target weights (fraction of equity); null until the first decision. */
let target: Map<string, number> | null = null;
/** Bars since the target was set; top-ups stop after 3 bars. */
let targetAge = 99;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const c = state.close(symbol);
    if (c === null) continue;
    const arr = closes.get(symbol) ?? [];
    arr.push(Number(c));
    closes.set(symbol, arr);
  }
}

function trailingReturn(symbol: string, bars: number): number | null {
  const arr = closes.get(symbol);
  if (!arr || arr.length <= bars) return null;
  return arr[arr.length - 1] / arr[arr.length - 1 - bars] - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Regime gate: how much of the book stays invested given the median 12-bar return. */
function exposure(state: BarsState): number {
  const rets: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = trailingReturn(symbol, MOM_LOOKBACK);
    if (r !== null) rets.push(r);
  }
  if (rets.length === 0) return 1;
  const m = median(rets);
  if (m > 0) return 1;
  if (m > -0.01) return 0.85;
  return 0.45;
}

function rankedByReturn(state: BarsState, bars: number, ascending: boolean): string[] {
  return state.hello.symbols
    .map((s) => s.symbol)
    .map((symbol) => ({ symbol, ret: trailingReturn(symbol, bars) }))
    .filter((x): x is { symbol: string; ret: number } => x.ret !== null)
    .sort((a, b) => (ascending ? a.ret - b.ret : b.ret - a.ret) || (a.symbol < b.symbol ? -1 : 1))
    .map((x) => x.symbol);
}

function computeTarget(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const expo = exposure(state);
  const momentum = rankedByReturn(state, MOM_LOOKBACK, false);
  const picks = momentum.slice(0, 2);
  // Washout harvest: worst 24-bar name that has stopped falling over the last 6 bars.
  const washout = rankedByReturn(state, WASH_LOOKBACK, true).find(
    (symbol) =>
      !picks.includes(symbol) &&
      (trailingReturn(symbol, WASH_STABILISE_BARS) ?? -Infinity) > WASH_STABILISE_MIN,
  );
  if (washout !== undefined) picks.push(washout);
  else if (momentum.length > 2) picks.push(momentum[2]);

  const next = new Map<string, number>();
  for (const symbol of symbols) next.set(symbol, (CORE_FRAC * expo) / symbols.length);
  let riderLeft = (1 - CORE_FRAC) * expo;
  for (const symbol of picks) {
    const add = Math.min(MAX_WEIGHT - (next.get(symbol) ?? 0), riderLeft / picks.length);
    next.set(symbol, (next.get(symbol) ?? 0) + add);
    riderLeft -= add;
  }
  for (const symbol of [...picks, ...symbols]) {
    if (riderLeft <= 0.0001) break;
    const add = Math.min(MAX_WEIGHT - (next.get(symbol) ?? 0), riderLeft);
    next.set(symbol, (next.get(symbol) ?? 0) + add);
    riderLeft -= add;
  }
  return next;
}

/** Orders that move current holdings toward `target`, sells first, buys capped by cash. */
function ordersTowardTarget(state: BarsState): OrderInput[] {
  if (target === null) return [];
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const minDelta = MIN_DELTA_FRAC * equity;
  const orders: OrderInput[] = [];
  let cashLeft = Number(state.cash) * 0.998; // small buffer for fees/rounding

  for (const { symbol } of state.hello.symbols) {
    const pos = state.positions.get(symbol);
    const curValue = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const tgtValue = (target.get(symbol) ?? 0) * equity;
    if (pos && curValue - tgtValue > minDelta) {
      const frac = Math.min(1, (curValue - tgtValue) / curValue);
      const qty = (pos.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  for (const { symbol } of state.hello.symbols) {
    const pos = state.positions.get(symbol);
    const curValue = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const tgtValue = (target.get(symbol) ?? 0) * equity;
    const room = Number(state.weightRoom(symbol));
    const want = Math.min(tgtValue - curValue, room, cashLeft);
    if (want > minDelta && want >= 1) {
      const notional = BigInt(Math.floor(want));
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= want;
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state) {
    recordCloses(state);
    if (state.warmingUp) return [];
    const t = state.seq - state.warmupBars;
    if (t === 0) {
      // Frozen schedule: equal slice of the whole universe from the first bar.
      const symbols = state.hello.symbols.map((s) => s.symbol);
      target = new Map(symbols.map((s) => [s, Math.min(MAX_WEIGHT, 1 / symbols.length)]));
      targetAge = 0;
    } else if (t >= MOM_LOOKBACK && t % REBALANCE_EVERY === 0) {
      target = computeTarget(state);
      targetAge = 0;
    } else {
      targetAge += 1;
    }
    if (targetAge > 3) return [];
    return ordersTowardTarget(state);
  },
});
