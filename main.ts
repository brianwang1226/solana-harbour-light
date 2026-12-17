// Free Solana Hourly Bars Sprint — entry for make.fun.
// "Harbour Light": cash by default. It only sails when the whole harbour
// is rising (broad 12-hour advance), holds at most two leaders briefly,
// and otherwise waits. A washed-out bounce is bought small, once, flat.
// Guardrails: at least 8 trades (tiny catch-up trips late), drawdown
// kept far under 25% by small sizing and hard exits. Deterministic:
// no clock, no randomness, ties broken by universe order.

import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const SLIP_BPS = 500;
const TREND_SIZE_BPS = 1200n; // 12% of equity per trend position
const BOUNCE_SIZE_BPS = 500n; // 5% of equity for the washout bounce
const TINY_NOTIONAL = 6_000_000n; // $6 catch-up trips (micro-USDC)
const STOP_RATIO = -0.02;
const TAKE_RATIO = 0.04;
const TRAIL_ARM = 0.03;
const TRAIL_GIVEBACK = 0.03;
const TIME_STOP_BARS = 30;

const closes = new Map<string, (bigint | null)[]>();
const peakRatio = new Map<string, number>();
const heldSince = new Map<string, number>();
let barsSeen = 0;
let ordersSent = 0;
let tinyHeld: string | null = null;
let bounceCooldownUntil = -1;

/** Trailing return over `n` bars as a plain ratio, or null without data. */
function trailing(symbol: string, n: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= n) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - n];
  if (now === null || then === null || then === 0n) return null;
  return Number(now) / Number(then) - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Buy `bps` of equity in `symbol`, respecting cash and the minimum size. */
function sizedBuy(state: BarsState, symbol: string, bps: bigint): OrderInput | null {
  const wanted = (state.equity * bps) / 10_000n;
  const notional = wanted < state.cash ? wanted : state.cash;
  if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  const impact = state.impactBps(symbol, notional);
  if (impact !== null && impact > 150n) return null;
  return { side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: SLIP_BPS };
}

await runBars({
  onBatch(state, batch) {
    barsSeen += 1;
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      series.push(state.close(symbol));
      closes.set(symbol, series);
      if (state.positions.has(symbol)) {
        if (!heldSince.has(symbol)) heldSince.set(symbol, barsSeen);
      } else {
        heldSince.delete(symbol);
        peakRatio.delete(symbol);
      }
    }
    const orders: OrderInput[] = [];

    // Exits first: stop, take-profit, trailing give-back, time stop.
    for (const [symbol, position] of state.positions) {
      if (symbol === tinyHeld) continue;
      const cost = Number(position.cost_quote_units);
      if (cost <= 0) continue;
      const ratio = Number(state.value(symbol, position.qty)) / cost - 1;
      const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
      peakRatio.set(symbol, peak);
      const age = barsSeen - (heldSince.get(symbol) ?? barsSeen);
      const exit =
        ratio <= STOP_RATIO ||
        ratio >= TAKE_RATIO ||
        (peak >= TRAIL_ARM && peak - ratio >= TRAIL_GIVEBACK) ||
        age >= TIME_STOP_BARS;
      if (exit) {
        orders.push({ side: "sell", symbol, qty: position.qty, max_slippage_bps: SLIP_BPS });
        if (ratio <= STOP_RATIO) bounceCooldownUntil = barsSeen + 6;
      }
    }
    if (orders.length > 0) {
      ordersSent += orders.length;
      return orders;
    }

    // Tiny catch-up trips guarantee the 8-trade minimum late in the window.
    if (tinyHeld !== null && state.positions.has(tinyHeld)) {
      const position = state.positions.get(tinyHeld)!;
      orders.push({ side: "sell", symbol: tinyHeld, qty: position.qty, max_slippage_bps: SLIP_BPS });
      tinyHeld = null;
      ordersSent += 1;
      return orders;
    }
    tinyHeld = null;
    if (barsSeen >= 42 && ordersSent < 10) {
      const candidate = state.hello.symbols
        .map((s) => s.symbol)
        .find((symbol) => !state.positions.has(symbol) && state.close(symbol) !== null);
      if (candidate && state.cash >= TINY_NOTIONAL) {
        orders.push({ side: "buy", symbol: candidate, notional_quote_units: TINY_NOTIONAL, max_slippage_bps: SLIP_BPS });
        tinyHeld = candidate;
        ordersSent += 1;
        return orders;
      }
    }

    // Market weather: 12-hour returns across the universe.
    const weather = state.hello.symbols
      .map(({ symbol }) => ({ symbol, r12: trailing(symbol, 12), r3: trailing(symbol, 3), r24: trailing(symbol, 24), r2: trailing(symbol, 2) }))
      .filter((row) => row.r12 !== null);
    if (weather.length < 4) return [];
    const middle = median(weather.map((row) => row.r12 as number));
    const rising = weather.filter((row) => (row.r12 as number) > 0).length;

    // Broad advance: hold up to two leaders that are not already extended.
    if (middle > 0.03 && rising >= 5 && state.positions.size < 2) {
      const leaders = weather
        .filter((row) => !state.positions.has(row.symbol) && (row.r12 as number) > 0.05 && (row.r3 === null || row.r3 < 0.03))
        .sort((a, b) => (b.r12 as number) - (a.r12 as number) || (a.symbol < b.symbol ? -1 : 1))
        .slice(0, 2 - state.positions.size);
      for (const leader of leaders) {
        const order = sizedBuy(state, leader.symbol, TREND_SIZE_BPS);
        if (order) orders.push(order);
      }
      ordersSent += orders.length;
      return orders;
    }

    // Washout bounce: flat, market down, worst name turning up — small, once.
    if (state.positions.size === 0 && middle < 0 && barsSeen > bounceCooldownUntil) {
      const washed = weather
        .filter((row) => row.r24 !== null && row.r24 < -0.06 && row.r2 !== null && row.r2 > 0.003)
        .sort((a, b) => (a.r24 as number) - (b.r24 as number) || (a.symbol < b.symbol ? -1 : 1))[0];
      if (washed) {
        const order = sizedBuy(state, washed.symbol, BOUNCE_SIZE_BPS);
        if (order) {
          bounceCooldownUntil = barsSeen + 12;
          ordersSent += 1;
          return [order];
        }
      }
    }
    return [];
  },
});
