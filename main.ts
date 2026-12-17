// Enhanced EMA crossover with RSI filter and volatility-adjusted sizing
// Based on ema-cross baseline, adding RSI mean-reversion entries and Kelly-like sizing

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 8;
const SLOW_BARS = 21;
const RSI_BARS = 14;
const RSI_OVERSOLD = 35;
const RSI_OVERBOUGHT = 65;
const ROI = [3n, 2n] as const;  // 50% profit target
const STOP = [4n, 5n] as const; // -20% stop loss
const MAX_SLIPPAGE_BPS = 100;
const VOL_LOOKBACK = 24;
const TARGET_VOL = 0.02; // 2% daily target

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface RsiState {
  gains: number[];
  losses: number[];
  value: number | null;
}

interface VolState {
  returns: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  rsi: RsiState;
  vol: VolState;
  gap: number | null;
  now: number | null;
  down: boolean;
}

const series = new Map<string, Series>();

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function updateRsi(s: RsiState, close: number, prevClose: number | null): void {
  if (prevClose !== null) {
    const change = close - prevClose;
    s.gains.push(change > 0 ? change : 0);
    s.losses.push(change < 0 ? -change : 0);
    if (s.gains.length > RSI_BARS) {
      s.gains.shift();
      s.losses.shift();
    }
    if (s.gains.length === RSI_BARS) {
      const avgGain = s.gains.reduce((a, b) => a + b, 0) / RSI_BARS;
      const avgLoss = s.losses.reduce((a, b) => a + b, 0) / RSI_BARS;
      s.value = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
}

function updateVol(s: VolState, close: number, prevClose: number | null): void {
  if (prevClose !== null && prevClose > 0) {
    const ret = (close - prevClose) / prevClose;
    s.returns.push(ret);
    if (s.returns.length > VOL_LOOKBACK) s.returns.shift();
    if (s.returns.length === VOL_LOOKBACK) {
      const mean = s.returns.reduce((a, b) => a + b, 0) / VOL_LOOKBACK;
      const variance = s.returns.reduce((a, b) => a + (b - mean) ** 2, 0) / VOL_LOOKBACK;
      s.value = Math.sqrt(variance);
    }
  }
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_BARS, warm: [], value: null },
      slow: { span: SLOW_BARS, warm: [], value: null },
      rsi: { gains: [], losses: [], value: null },
      vol: { returns: [], value: null },
      gap: null,
      now: null,
      down: false,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  const prevFast = s.fast.value;
  step(s.fast, c);
  step(s.slow, c);
  updateRsi(s.rsi, c, prevFast);
  updateVol(s.vol, c, prevFast);
  s.gap = s.now;
  s.now = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;
  if (s.now === null || s.now >= 0) s.down = false;
  return s;
}

function calcVolAdj(base: bigint, vol: number | null): bigint {
  if (vol === null || vol <= 0) return base;
  const adj = TARGET_VOL / (vol * Math.sqrt(24));
  const factor = Math.max(0.3, Math.min(1.5, adj));
  return (base * BigInt(Math.floor(factor * 10000))) / 10000n;
}

function exits(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }, signal: boolean): boolean {
  if (signal) return true;
  const value = state.value(symbol, held.qty);
  return value * ROI[1] >= held.cost * ROI[0] || value * STOP[1] <= held.cost * STOP[0];
}

async function run() {
  await runBars({
    onBatch(state, batch) {
      const crossUp = new Set<string>();
      const crossDown = new Set<string>();
      const rsiOversold = new Set<string>();
      const fresh = new Set<string>();

      for (const bar of batch.bars) {
        const s = push(bar);
        fresh.add(bar.symbol);
        if (s.gap === null || s.now === null) continue;
        if (s.now > 0 && s.gap <= 0) crossUp.add(bar.symbol);
        if (s.now < 0 && s.gap >= 0) {
          crossDown.add(bar.symbol);
          s.down = true;
        }
        if (s.rsi.value !== null && s.rsi.value <= RSI_OVERSOLD) rsiOversold.add(bar.symbol);
      }

      if (state.warmingUp) return [];

      const { caps, fees } = state.hello;
      const sells: SellInput[] = [];
      const entries: string[] = [];

      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol)) continue;
        const s = series.get(symbol)!;
        const held = state.positions.get(symbol);
        
        if (held !== undefined) {
          if (exits(state, symbol, held, s.down)) sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else {
          // Entry: EMA cross up OR RSI oversold with EMA bullish (fast > slow)
          const bullish = s.fast.value !== null && s.slow.value !== null && s.fast.value > s.slow.value;
          if (crossUp.has(symbol) || (rsiOversold.has(symbol) && bullish)) {
            entries.push(symbol);
          }
        }
      }

      const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
      const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
      const stake = state.equity / BigInt(slots);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      let room = slots - state.positions.size;
      let cash = state.cash;

      for (const symbol of entries) {
        if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
        const s = series.get(symbol)!;
        let slice = calcVolAdj(stake < byWeight ? stake : byWeight, s.vol.value);
        if (cash < slice) slice = cash;
        if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= slice;
        room--;
      }

      return orders;
    },
  });
}

run().catch((e) => { console.error(e); process.exit(1); });