// Strategy: Multi-timeframe EMA + RSI with volatility-adjusted position sizing
// Combines trend following (EMA crossover) with mean reversion (RSI extremes)
// Dynamic position sizing based on volatility and Kelly-like fraction

import { BPS, USDC_RAW, runBars, type Bar, type BarsState, type BuyInput, type SellInput, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_EMA = 8;
const SLOW_EMA = 21;
const RSI_PERIOD = 14;
const RSI_OVERSOLD = 30;
const RSI_OVERBOUGHT = 70;
const LOOKBACK_BARS = 24;
const REBALANCE_BARS = 24;
const MAX_SLIPPAGE_BPS = 100;
const MIN_TRADE_NOTIONAL = 1_000_000n;
const MAX_POSITION_RISK_BPS = 500; // 5% max risk per position
const VOL_LOOKBACK = 24;

interface EmaState {
  span: number;
  value: number | null;
  warm: number[];
}

interface SymbolState {
  fastEma: EmaState;
  slowEma: EmaState;
  rsi: RsiState;
  vol: VolState;
  lastGap: number | null;
  lastCross: number | null;
  downSignal: boolean;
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

const symbolStates = new Map<string, SymbolState>();
let nextRebalance = REBALANCE_BARS;
let entering: string[] | null = null;
let initialized = false;

function updateEma(state: EmaState, close: number): void {
  if (state.value !== null) {
    const alpha = 2 / (state.span + 1);
    state.value += alpha * (close - state.value);
  } else {
    state.warm.push(close);
    if (state.warm.length === state.span) {
      state.value = state.warm.reduce((a, b) => a + b, 0) / state.span;
    }
  }
}

function updateRsi(state: RsiState, close: number, prevClose: number | null): void {
  if (prevClose !== null) {
    const change = close - prevClose;
    state.gains.push(change > 0 ? change : 0);
    state.losses.push(change < 0 ? -change : 0);
    if (state.gains.length > RSI_PERIOD) {
      state.gains.shift();
      state.losses.shift();
    }
    if (state.gains.length === RSI_PERIOD) {
      const avgGain = state.gains.reduce((a, b) => a + b, 0) / RSI_PERIOD;
      const avgLoss = state.losses.reduce((a, b) => a + b, 0) / RSI_PERIOD;
      state.value = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
}

function updateVol(state: VolState, close: number, prevClose: number | null): void {
  if (prevClose !== null && prevClose > 0) {
    const ret = (close - prevClose) / prevClose;
    state.returns.push(ret);
    if (state.returns.length > VOL_LOOKBACK) state.returns.shift();
    if (state.returns.length === VOL_LOOKBACK) {
      const mean = state.returns.reduce((a, b) => a + b, 0) / VOL_LOOKBACK;
      const variance = state.returns.reduce((a, b) => a + (b - mean) ** 2, 0) / VOL_LOOKBACK;
      state.value = Math.sqrt(variance);
    }
  }
}

function getSymbolState(symbol: string): SymbolState {
  let s = symbolStates.get(symbol);
  if (!s) {
    s = {
      fastEma: { span: FAST_EMA, value: null, warm: [] },
      slowEma: { span: SLOW_EMA, value: null, warm: [] },
      rsi: { gains: [], losses: [], value: null },
      vol: { returns: [], value: null },
      lastGap: null,
      lastCross: null,
      downSignal: false,
    };
    symbolStates.set(symbol, s);
  }
  return s;
}

function calcVolAdjustedSize(baseSize: bigint, vol: number | null): bigint {
  if (vol === null || vol <= 0) return baseSize;
  const targetVol = 0.02; // 2% daily target
  const adjustment = targetVol / (vol * Math.sqrt(24)); // scale to hourly
  const factor = Math.max(0.25, Math.min(2.0, adjustment));
  return (baseSize * BigInt(Math.floor(factor * 10000))) / 10000n;
}

function shouldExit(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }, signal: boolean, s: SymbolState): boolean {
  if (signal) return true;
  const currentValue = state.value(symbol, held.qty);
  const pnlPct = (currentValue - held.cost) / held.cost;
  // Take profit at 50%, stop loss at 20%
  if (pnlPct >= 0.5 || pnlPct <= -0.2) return true;
  return false;
}

async function run() {
  await runBars({
    onHello(state) {
      nextRebalance = Math.max(REBALANCE_BARS, state.warmupBars);
      initialized = true;
    },
    onBatch(state, batch) {
      const { caps, fees } = state.hello;
      const crossUp = new Set<string>();
      const crossDown = new Set<string>();
      const rsiOversold = new Set<string>();
      const rsiOverbought = new Set<string>();
      const fresh = new Set<string>();

      // Update indicators for each bar
      for (const bar of batch.bars) {
        fresh.add(bar.symbol);
        const s = getSymbolState(bar.symbol);
        const close = Number(bar.c);
        const prevClose = s.fastEma.value;

        updateEma(s.fastEma, close);
        updateEma(s.slowEma, close);
        updateRsi(s.rsi, close, prevClose);
        updateVol(s.vol, close, prevClose);

        const gap = s.fastEma.value !== null && s.slowEma.value !== null ? s.fastEma.value - s.slowEma.value : null;
        
        if (s.lastGap !== null && s.lastCross !== null && gap !== null && s.lastCross !== null) {
          if (gap > 0 && s.lastGap <= 0) crossUp.add(bar.symbol);
          if (gap < 0 && s.lastGap >= 0) {
            crossDown.add(bar.symbol);
            s.downSignal = true;
          }
        }
        if (gap !== null) s.lastGap = gap;
        if (s.rsi.value !== null) {
          if (s.rsi.value <= RSI_OVERSOLD) rsiOversold.add(bar.symbol);
          if (s.rsi.value >= RSI_OVERBOUGHT) rsiOverbought.add(bar.symbol);
        }
      }

      if (state.warmingUp) return [];

      // Handle pending buys from previous sell
      if (entering !== null) {
        const orders = buildBuys(state, entering);
        entering = null;
        return orders;
      }

      // Rebalance check
      if (batch.seq >= nextRebalance) {
        nextRebalance = batch.seq + REBALANCE_BARS;
      }

      const sells: SellInput[] = [];
      const buyCandidates: string[] = [];

      // Process each symbol
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol)) continue;
        const s = symbolStates.get(symbol)!;
        const held = state.positions.get(symbol);
        const signal = crossDown.has(symbol) || s.downSignal;

        if (held !== undefined) {
          if (shouldExit(state, symbol, held, signal, s)) {
            sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.downSignal = false;
          }
        } else {
          // Entry signals: EMA cross up OR RSI oversold with positive momentum
          const momentum = s.fastEma.value !== null && s.slowEma.value !== null && s.fastEma.value > s.slowEma.value;
          if (crossUp.has(symbol) || (rsiOversold.has(symbol) && momentum)) {
            buyCandidates.push(symbol);
          }
        }
      }

      // Build orders: sells first, then buys
      const orders: OrderInput[] = sells.slice(0, caps.max_orders_per_bar);
      const remainingSlots = caps.max_orders_per_bar - orders.length;
      
      if (remainingSlots > 0 && buyCandidates.length > 0) {
        const buyOrders = buildBuys(state, buyCandidates.slice(0, remainingSlots));
        orders.push(...buyOrders);
      }

      // If we sold, schedule buys for next batch
      if (sells.length > 0 && buyCandidates.length > 0) {
        entering = buyCandidates;
      }

      return orders;
    },
  });
}

function buildBuys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const maxPositions = Math.min(caps.max_open_positions, symbols.length + state.positions.size);
  const availableSlots = maxPositions - state.positions.size;
  if (availableSlots <= 0) return [];

  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, availableSlots);
  if (coming.length === 0) return [];

  // Equal weight with Kelly-like adjustment
  const baseStake = state.equity / BigInt(maxPositions);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  let cash = state.cash;
  const orders: BuyInput[] = [];

  for (const symbol of coming) {
    if (orders.length >= caps.max_orders_per_bar) break;
    
    const s = symbolStates.get(symbol)!;
    const slice = calcVolAdjustedSize(baseStake < byWeight ? baseStake : byWeight, s.vol.value);
    
    if (cash < slice) slice = cash;
    if (slice === 0n || slice < MIN_TRADE_NOTIONAL) break;
    
    orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= slice;
  }

  return orders;
}

run().catch((e) => { console.error(e); process.exit(1); });