// Hybrid MACD-RSI-Bollinger strategy
// Combines MACD trend filter (MACD-CCI style) with RSI mean reversion (RSI-Bollinger style)
// Optimized for fewer, higher-quality trades with age-based ROI and trailing stops

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MACD_FAST = 12;
const MACD_SLOW = 26;
const MACD_SIGNAL = 9;
const RSI_BARS = 14;
const BAND_BARS = 20;
const BAND_SIGMAS = 2;
const RSI_ENTRY = 35;       // RSI oversold threshold (less aggressive than 30)
const RSI_EXIT = 65;        // RSI overbought exit
const CCI_SCALE = 0.015;    // For CCI calculation
const MAX_SLIPPAGE_BPS = 100;
const MINUTE_MS = 60_000;

// ROI by age (minutes since entry): [age_min, numerator, denominator]
// Quick profits: 3% at 0min, 2% at 20min, 1.5% at 60min
const ROI_BY_AGE = [
  [60, 1015n, 1000n],
  [20, 1020n, 1000n],
  [0, 1030n, 1000n],
] as const;

// Stop loss: -20% (tighter than MACD-CCI's -30%)
const STOP = [4n, 5n] as const;

// Trailing stop activation: start trailing after 1.5% profit
const TRAIL_ACTIVATION = 0.015;
const TRAIL_DISTANCE = 0.01; // 1% trailing distance

interface MacdState {
  warm: number[];
  fast: number | null;
  slow: number | null;
  macds: number[];
  signal: number | null;
}

interface RsiState {
  last: number | null;
  first: number[];
  gain: number | null;
  loss: number | null;
}

interface BandState {
  typical: number[];
}

interface Series {
  macd: MacdState;
  rsi: RsiState;
  band: BandState;
  entryPrice: number | null;
  peakPrice: number | null;
  entryTime: number | null;
}

const series = new Map<string, Series>();

const mean = (xs: readonly number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
const ema = (last: number, x: number, bars: number) => (x - last) * (2 / (bars + 1)) + last;

function updateMacd(s: MacdState, close: number): number | null {
  if (s.slow === null || s.fast === null) {
    s.warm.push(close);
    if (s.warm.length === MACD_SLOW) {
      s.slow = mean(s.warm);
      s.fast = mean(s.warm.slice(MACD_SLOW - MACD_FAST));
    }
    return null;
  }
  s.fast = ema(s.fast, close, MACD_FAST);
  s.slow = ema(s.slow, close, MACD_SLOW);
  const macd = s.fast - s.slow;
  if (s.signal !== null) {
    s.signal = ema(s.signal, macd, MACD_SIGNAL);
  } else {
    s.macds.push(macd);
    if (s.macds.length === MACD_SIGNAL) s.signal = mean(s.macds);
  }
  return macd;
}

function updateRsi(s: RsiState, close: number): number | null {
  if (s.last !== null) {
    const change = close - s.last;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (s.gain === null || s.loss === null) {
      s.first.push(change);
      if (s.first.length === RSI_BARS) {
        s.gain = s.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_BARS;
        s.loss = s.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_BARS;
      }
    } else {
      s.gain = (s.gain * (RSI_BARS - 1) + up) / RSI_BARS;
      s.loss = (s.loss * (RSI_BARS - 1) + down) / RSI_BARS;
    }
  }
  s.last = close;
  if (s.gain === null || s.loss === null) return null;
  const moved = s.gain + s.loss;
  return moved === 0 ? 50 : (100 * s.gain) / moved;
}

function updateBand(s: BandState, bar: Bar): { lower: number | null; typical: number } {
  const typical = (Number(bar.h) + Number(bar.l) + Number(bar.c)) / 3;
  s.typical.push(typical);
  if (s.typical.length > BAND_BARS) s.typical.shift();
  if (s.typical.length < BAND_BARS) return { lower: null, typical };
  const m = mean(s.typical);
  const variance = s.typical.reduce((a, x) => a + (x - m) * (x - m), 0) / BAND_BARS;
  const lower = m - BAND_SIGMAS * Math.sqrt(variance);
  return { lower, typical };
}

function updateCci(s: BandState, typical: number): number {
  if (s.typical.length < BAND_BARS) return 0;
  const m = mean(s.typical);
  const spread = s.typical.reduce((a, x) => a + (x < m ? m - x : x - m), 0);
  const dev = typical - m;
  return dev === 0 || spread === 0 ? 0 : dev / (CCI_SCALE * (spread / BAND_BARS));
}

function calcRoi(ageMs: number): [bigint, bigint] {
  for (const [minutes, num, den] of ROI_BY_AGE) {
    if (ageMs >= minutes * MINUTE_MS) return [num, den];
  }
  return ROI_BY_AGE[ROI_BY_AGE.length - 1];
}

function shouldExit(state: BarsState, t: number, symbol: string, held: { qty: bigint; cost: bigint }, s: Series, rsi: number | null): { exit: boolean; reason: string } {
  const value = state.value(symbol, held.qty);
  const age = t - (s.entryTime ?? t);
  
  // RSI overbought exit
  if (rsi !== null && rsi > RSI_EXIT) return { exit: true, reason: 'rsi_overbought' };
  
  // ROI by age
  const [num, den] = calcRoi(age);
  if (value * den >= held.cost * num) return { exit: true, reason: 'roi' };
  
  // Stop loss
  if (value * STOP[1] <= held.cost * STOP[0]) return { exit: true, reason: 'stop' };
  
  // Trailing stop
  if (s.entryPrice !== null) {
    const currentPrice = Number(value) / Number(held.qty);
    const profitPct = (currentPrice - s.entryPrice) / s.entryPrice;
    if (profitPct >= TRAIL_ACTIVATION) {
      if (currentPrice > (s.peakPrice ?? currentPrice)) s.peakPrice = currentPrice;
      const trailPrice = (s.peakPrice ?? currentPrice) * (1 - TRAIL_DISTANCE);
      if (currentPrice <= trailPrice) return { exit: true, reason: 'trail' };
    }
  }
  
  return { exit: false, reason: '' };
}

function push(bar: Bar, t: number): { macd: number | null; signal: number | null; rsi: number | null; lower: number | null; cci: number; typical: number } {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { macd: { warm: [], fast: null, slow: null, macds: [], signal: null }, rsi: { last: null, first: [], gain: null, loss: null }, band: { typical: [] }, entryPrice: null, peakPrice: null, entryTime: null };
    series.set(bar.symbol, s);
  }
  
  const c = Number(bar.c);
  const macd = updateMacd(s.macd, c);
  const rsi = updateRsi(s.rsi, c);
  const { lower, typical } = updateBand(s.band, bar);
  const cci = updateCci(s.band, typical);
  
  return { macd, signal: s.macd.signal, rsi, lower, cci, typical };
}

async function run() {
  await runBars({
    onBatch(state, batch) {
      const { caps, fees } = state.hello;
      const signals = new Map<string, { macd: number | null; signal: number | null; rsi: number | null; lower: number | null; cci: number; entrySignal: boolean; exitSignal: boolean }>();
      
      for (const bar of batch.bars) {
        const sig = push(bar, batch.t);
        const macdAbove = sig.macd !== null && sig.signal !== null && sig.macd > sig.signal;
        const cciOversold = sig.cci <= -50; // Slightly less aggressive than MACD-CCI's -48
        const rsiOversold = sig.rsi !== null && sig.rsi <= RSI_ENTRY;
        const priceBelowBand = sig.lower !== null && Number(bar.c) < sig.lower;
        
        // Entry: MACD bullish AND (CCI oversold OR RSI oversold with price below band)
        const entrySignal = macdAbove && (cciOversold || (rsiOversold && priceBelowBand));
        // Exit: MACD bearish OR RSI overbought (handled in shouldExit)
        const exitSignal = sig.macd !== null && sig.signal !== null && sig.macd < sig.signal;
        
        signals.set(bar.symbol, { ...sig, entrySignal, exitSignal });
      }
      
      if (state.warmingUp) return [];
      
      const sells: SellInput[] = [];
      const entries: string[] = [];
      
      for (const { symbol } of state.hello.symbols) {
        const sig = signals.get(symbol);
        if (!sig) continue;
        
        const s = series.get(symbol)!;
        const held = state.positions.get(symbol);
        
        if (held !== undefined) {
          const { exit } = shouldExit(state, batch.t, symbol, held, s, sig.rsi);
          if (exit || sig.exitSignal) {
            sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.entryPrice = null;
            s.peakPrice = null;
            s.entryTime = null;
          }
        } else if (sig.entrySignal) {
          entries.push(symbol);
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
        let slice = stake < byWeight ? stake : byWeight;
        if (cash < slice) slice = cash;
        if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= slice;
        room--;
      }
      
      // Track entry prices for trailing stops
      for (const f of batch.fills) {
        if (f.side === 'buy' && f.status === 'filled') {
          const s = series.get(f.symbol);
          if (s) {
            s.entryPrice = Number(f.fill_notional) / Number(f.fill_qty);
            s.peakPrice = s.entryPrice;
            s.entryTime = batch.t;
          }
        }
      }
      
      return orders;
    },
  });
}

run().catch((e) => { console.error(e); process.exit(1); });