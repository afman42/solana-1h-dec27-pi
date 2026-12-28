import { runBars } from './vendor/makefun-bars.ts';
import type { Bar, BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// Donchian distance measures a range break, not a plain return ranking.
// All observations come from batches; account snapshots alone confirm fills.
type History = { close: number[]; high: number[]; low: number[] };
type Signal = {
  symbol: string;
  close: number;
  ema16: number;
  vol: number;
  location: number;
  strength: number;
  return3: number;
  score: number;
  candidate: boolean;
};

const histories = new Map<string, History>();
const peaks = new Map<string, number>();
const EPS = 1e-12;
const TRAILING_STOP = 0.97;
const EMA_BREAKDOWN_DISCOUNT = 0.99; // close must fall 1% under EMA16
const EMA_BREAKDOWN_RETURN3 = -0.012; // and 3-bar momentum confirms
const REBALANCE_BARS = 5;
const MIN_HISTORY = 20;
const HISTORY_LIMIT = 96;
let pendingBuys = false;

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
}

function ema(values: number[], period: number): number {
  const alpha = 2 / (period + 1);
  let value = values[0];
  for (let i = 1; i < values.length; i++) {
    value += alpha * (values[i] - value);
  }
  return value;
}

function logReturn(values: number[], lag: number): number {
  const end = values.length - 1;
  return Math.log(values[end] / values[Math.max(0, end - lag)]);
}

function volatility(values: number[]): number {
  const returns: number[] = [];
  for (let i = Math.max(1, values.length - 12); i < values.length; i++) {
    returns.push(Math.log(values[i] / values[i - 1]));
  }
  const average = mean(returns);
  const variance = mean(returns.map(value => (value - average) ** 2));
  return Math.max(0.002, Math.sqrt(variance));
}

function updateHistory(state: BarsState, batch: Batch): Set<string> {
  const fresh = new Set<string>();
  const bars = new Map<string, Bar>(batch.bars.map(bar => [bar.symbol, bar]));
  for (const meta of state.hello.symbols) {
    const symbol = meta.symbol;
    const bar = bars.get(symbol);
    let history = histories.get(symbol);
    const scale = 10 ** meta.price_scale;
    const observed = bar ? Number(bar.c) / scale : NaN;
    const valid = Number.isFinite(observed) && observed > 0;
    // Missing symbols stay aligned after their first usable observation.
    // A missing bar has zero range, rather than repeating an old wick.
    if (!history && !valid) continue;
    if (!history) {
      history = { close: [], high: [], low: [] };
      histories.set(symbol, history);
    }
    const close = valid ? observed : history.close[history.close.length - 1];
    const rawHigh = valid && bar?.h ? Number(bar.h) / scale : close;
    const rawLow = valid && bar?.l ? Number(bar.l) / scale : close;
    const high = Number.isFinite(rawHigh) && rawHigh > 0 ? Math.max(close, rawHigh) : close;
    const low = Number.isFinite(rawLow) && rawLow > 0 ? Math.min(close, rawLow) : close;
    history.close.push(close);
    history.high.push(high);
    history.low.push(low);
    if (history.close.length > HISTORY_LIMIT) {
      history.close.shift();
      history.high.shift();
      history.low.shift();
    }
    if (valid) fresh.add(symbol);
  }
  return fresh;
}

function signal(symbol: string, history: History): Signal | null {
  const { close: closes, high, low } = history;
  const n = closes.length;
  if (n < MIN_HISTORY) return null;
  const close = closes[n - 1];
  // Excluding current bar prevents its own high from hiding a breakout.
  const priorHigh = Math.max(...high.slice(Math.max(0, n - 25), n - 1));
  const high24 = Math.max(...high.slice(-24));
  const low24 = Math.min(...low.slice(-24));
  const ranges: number[] = [];
  for (let i = Math.max(1, n - 14); i < n; i++) {
    ranges.push(Math.max(high[i] - low[i], Math.abs(high[i] - closes[i - 1]), Math.abs(low[i] - closes[i - 1])));
  }
  const atr = mean(ranges);
  const strength = (close - priorHigh) / (atr + EPS);
  const location = (close - low24) / (high24 - low24 + EPS);
  const ema16 = ema(closes, 16);
  const return6 = logReturn(closes, 6);
  const vol = volatility(closes);
  // Cap the dimensionless return term so a tiny denominator cannot dominate.
  const normalized = Math.max(-4, Math.min(4, return6 / (vol + EPS)));
  const score = strength * 1.6 + location * 0.9 + 2 * normalized;
  if (!Number.isFinite(score)) return null;
  return {
    symbol, close, ema16, vol, location, strength,
    return3: logReturn(closes, 3), score,
    candidate: strength > -0.10 && close > ema16 && return6 > 0,
  };
}

function rank(a: Signal, b: Signal): number {
  if (a.score !== b.score) return b.score - a.score;
  return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
}

function belowMarketEMA(symbol: string): boolean {
  const h = histories.get(symbol);
  if (!h || h.close.length < 24) return false;
  return h.close[h.close.length - 1] < ema(h.close, 24);
}

function targets(state: BarsState, ranked: Signal[]): Map<string, bigint> {
  const candidates = ranked.filter(s => s.candidate);
  const result = new Map<string, bigint>();
  const slots = Math.min(2, state.hello.caps.max_open_positions);
  if (!candidates.length || slots <= 0 || state.equity <= 0n) return result;

  // Retain an incumbent near the leaders to avoid paying to swap every rank.
  // No candidates still means no exposure: hysteresis cannot defeat defense.
  const retained = ranked.slice(0, 4).filter(s =>
    (state.positions.get(s.symbol)?.qty ?? 0n) > 0n && s.location > 0.45,
  );
  const selected = retained.slice(0, Math.min(slots, candidates.length));
  for (const candidate of candidates) {
    if (selected.length >= slots || selected.length >= candidates.length) break;
    if (!selected.some(s => s.symbol === candidate.symbol)) selected.push(candidate);
  }
  selected.sort(rank);
  let budgetBps = selected.length === 2 ? 4600 : 3000;
  const weakSOL = belowMarketEMA('SOL');
  if (weakSOL) budgetBps *= 0.5;
  if (weakSOL && belowMarketEMA('WETH')) budgetBps *= 0.6;
  const inverseTotal = selected.reduce((sum, s) => sum + 1 / s.vol, 0);
  const cap = Math.max(0, Math.min(10000, state.hello.caps.max_weight_bps));
  for (const s of selected) {
    const bps = Math.floor(Math.min(cap, budgetBps / s.vol / inverseTotal));
    result.set(s.symbol, state.equity * BigInt(bps) / 10000n);
  }
  return result;
}

function emergencySells(state: BarsState, signals: Map<string, Signal>, fresh: Set<string>): OrderInput[] {
  const result: OrderInput[] = [];
  const held = [...state.positions.keys()].sort();
  for (const symbol of [...peaks.keys()]) {
    if ((state.positions.get(symbol)?.qty ?? 0n) === 0n) peaks.delete(symbol);
  }
  for (const symbol of held) {
    const position = state.positions.get(symbol)!;
    if (position.qty <= 0n) continue;
    const history = histories.get(symbol);
    if (!history) continue;
    const close = history.close[history.close.length - 1];
    // Initialize only after the authoritative account reports an actual holding.
    const peak = Math.max(peaks.get(symbol) ?? close, close);
    peaks.set(symbol, peak);
    if (!fresh.has(symbol)) continue;
    const s = signals.get(symbol);
    const brokenTrend = !!s && close < s.ema16 * EMA_BREAKDOWN_DISCOUNT && s.return3 < EMA_BREAKDOWN_RETURN3;
    if (close < peak * TRAILING_STOP || brokenTrend) {
      result.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 700 });
    }
  }
  return result.slice(0, state.hello.caps.max_orders_per_bar);
}

function rebalanceSells(state: BarsState, desired: Map<string, bigint>, fresh: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const minimum = BigInt(state.hello.fees.min_notional_quote_units);
  for (const symbol of [...state.positions.keys()].sort()) {
    const position = state.positions.get(symbol)!;
    if (position.qty <= 0n || !fresh.has(symbol)) continue;
    const current = state.value(symbol, position.qty);
    const target = desired.get(symbol) ?? 0n;
    const excess = current - target;
    if (excess <= 0n || (target > 0n && excess < minimum)) continue;
    // Full exits also clean dust; target reductions use integer asset units.
    const qty = target === 0n ? position.qty : position.qty * excess / (current || 1n);
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 500 });
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function safeImpactSize(state: BarsState, symbol: string, requested: bigint, minimum: bigint): bigint {
  // Empty/zero pool depths are not executable liquidity. Avoid division by zero.
  const depth = state.depthAt(symbol);
  if (!depth?.length || depth.some(d => d <= 0n)) return 0n;
  let amount = requested;
  while (amount >= minimum && amount > 0n) {
    const impact = state.impactBps(symbol, amount);
    if (impact === null) return 0n;
    if (impact <= 190n) return amount;
    // Linear bps approximation lets us cut directly, then recheck rounding.
    const reduced = amount * 189n / impact;
    amount = reduced < amount ? reduced : amount - 1n;
  }
  return 0n;
}

function buys(state: BarsState, desired: Map<string, bigint>, fresh: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const minimum = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = state.cash;
  let heldCount = [...state.positions.values()].filter(p => p.qty > 0n).length;
  const slots = Math.min(2, state.hello.caps.max_open_positions);
  for (const [symbol, target] of desired) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    if (!fresh.has(symbol)) continue;
    const qty = state.positions.get(symbol)?.qty ?? 0n;
    if (qty === 0n && heldCount >= slots) continue;
    const current = state.value(symbol, qty);
    let amount = target - current;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cash) amount = cash;
    // Below min notional or thin weightRoom/cash: skip, no order is better than dust.
    // Never spend > 90% of cash, leaving fee/slippage buffer.
    const maxCashSpend = cash * 90n / 100n;
    if (amount > maxCashSpend) amount = maxCashSpend;
    if (amount < minimum) continue;
    amount = safeImpactSize(state, symbol, amount, minimum);
    if (amount < minimum || amount <= 0n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: 500 });
    // Buy notional includes fees; reserve once, never anticipate sell proceeds.
    cash -= amount;
    if (qty === 0n) heldCount++;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const fresh = updateHistory(state, batch);
    // Warm-up updates indicators only, and cannot create order intentions.
    if (state.warmingUp) return [];
    const ranked: Signal[] = [];
    for (const [symbol, history] of histories) {
      const s = signal(symbol, history);
      if (s) ranked.push(s);
    }
    ranked.sort(rank);
    const signals = new Map(ranked.map(s => [s.symbol, s]));
    const emergency = emergencySells(state, signals, fresh);
    if (emergency.length) {
      pendingBuys = true;
      return emergency;
    }
    const tradableBar = state.seq - state.warmupBars;
    const scheduled = tradableBar % REBALANCE_BARS === 0;
    if (!scheduled && !pendingBuys) return [];
    const desired = targets(state, ranked);
    // Pending buys use THIS account and THESE prices, never stale cash/weights.
    // If sales are incomplete/rejected, keep selling before adding exposure.
    const sells = rebalanceSells(state, desired, fresh);
    if (sells.length) {
      pendingBuys = true;
      return sells;
    }
    pendingBuys = false;
    return buys(state, desired, fresh);
  },
});
