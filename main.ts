// Pump.fun Sharpe Sprint — dip-buying mean-reversion scalper.
//
// Idea: on this tape most coins decay after their early spike, so chasing
// strength buys the top. Instead buy a dip — price down over its last 10
// trades, buyers stepping back in, price already bouncing off its recent
// low — stake a small fixed amount, then take the bounce fast on a modest
// take-profit, a tight stop-loss, or a short time-out. Many small, quick
// round trips keep hourly returns smooth instead of betting the book on one
// moonshot.
//
// Deterministic: no clock, no environment, no Math.random. Every decision
// comes from the hello message and the batches the harness sends, in slot order.
//
// Price of a mint = virtual_quote_reserves / virtual_token_reserves, read from
// the curve the shim tracks. Entry/exit levels are measured against the
// position's own cost basis (cost_lamports / token_amount, fees included),
// so the take-profit and stop-loss are net of what was actually paid.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per entry
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL: smallest buy worth the fees
const MAX_SLIPPAGE_BPS = 2000; // 20%: wide enough to survive the 2-slot latency

// Entry: MEAN REVERSION. V1-V4 showed momentum entries lose on this tape no
// matter the window — the longer the run-up, the harder the reversion — so
// buy the dip instead: price down >=8% over the last 10 trades, with buyers
// stepping back in (most of the last 3 trades are buys) and the price already
// bouncing >=1% off its recent low. Take the bounce fast; do not hold the decay.
const DIP_BPS = 1000; // -10% over the lookback
const BOUNCE_BPS = 200; // +2% off the recent low
// ... but not a coin that already ran far away from its creation price.
const MAX_RUNUP_BPS = 15_000; // +150% vs creation price
// ... with at least this share of its recent trades being buys.
const MIN_BUY_SHARE_NUM = 2;
const MIN_BUY_SHARE_DEN = 3; // 2 of the last 3 trades are buys
const HISTORY_TRADES = 12; // trades kept per mint
const MOMENTUM_LOOKBACK = 10; // compare latest price with 10 trades ago

// Exits, measured against the position's cost basis: let the bounce run
// further, keep the stop tight, give it more time to develop.
const TAKE_PROFIT_BPS = 1500; // +15%
const STOP_LOSS_BPS = 400; // -4%
const TRAIL_ARM_BPS = 10_000; // trailing stop effectively off (TP/SL do the work)
const TRAIL_GIVEBACK_BPS = 500;
const MAX_HOLD_SLOTS = 3000; // time-out: bounces get more room to develop

/** Per-mint tape, kept in first-seen order. */
interface Tape {
  /** Latest prices, oldest first, capped at HISTORY_TRADES. */
  prices: number[];
  /** Price at creation (first price ever seen). */
  firstPrice: number;
  /** Recent trade sides, oldest first, capped at HISTORY_TRADES. */
  sides: boolean[];
  /** Slot the coin was first seen. */
  firstSlot: number;
}

/** A live position plus the exit levels derived from its entry. */
interface Held {
  entryPrice: number; // cost basis: SOL per token actually paid
  peakPrice: number; // best mark price seen since entry
  entrySlot: number;
}

const tapes = new Map<string, Tape>();
const entered = new Set<string>(); // mints we already bought once: one entry each
const held = new Map<string, Held>();
const pendingSell = new Set<string>(); // mints with a sell order in flight

function markPrice(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  const q = Number(curve.virtual_quote_reserves);
  const t = Number(curve.virtual_token_reserves);
  if (t <= 0 || q <= 0) return 0;
  return q / t;
}

function noteTrade(mint: string, price: number, isBuy: boolean, slot: number): void {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { prices: [], firstPrice: price, sides: [], firstSlot: slot };
    tapes.set(mint, tape);
  }
  tape.prices.push(price);
  if (tape.prices.length > HISTORY_TRADES) tape.prices.shift();
  tape.sides.push(isBuy);
  if (tape.sides.length > HISTORY_TRADES) tape.sides.shift();
}

/** Basis-point move from `from` to `to`, as an integer. */
function moveBps(from: number, to: number): number {
  if (from <= 0) return 0;
  return Math.round(((to - from) / from) * 10_000);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // --- Fold this batch's tape into memory. ---
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        const curve = state.curves.get(e.mint);
        if (curve !== undefined) noteTrade(e.mint, markPrice(curve), e.is_buy, e.slot);
      } else if (e.event === 'CreateEvent') {
        const curve = state.curves.get(e.mint);
        if (curve !== undefined) {
          const p = markPrice(curve);
          if (p > 0 && !tapes.has(e.mint)) {
            tapes.set(e.mint, { prices: [p], firstPrice: p, sides: [], firstSlot: e.slot });
          }
        }
      } else {
        // CompleteEvent: the curve is done; forget its tape so it is never re-entered.
        tapes.delete(e.mint);
      }
    }
    // Marks refresh the price of every mint we hold or have pending, even on
    // batches with no trade on it.
    for (const m of batch.marks) {
      const curve = state.curves.get(m.mint);
      if (curve !== undefined) {
        const p = markPrice(curve);
        if (p > 0) {
          const tape = tapes.get(m.mint);
          if (tape !== undefined && tape.prices[tape.prices.length - 1] !== p) {
            tape.prices.push(p);
            if (tape.prices.length > HISTORY_TRADES) tape.prices.shift();
          }
        }
      }
    }

    // --- Sync held positions with the account the harness reports. ---
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint); // sold / flattened / completed
    }
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const cost = Number(pos.cost_lamports);
      const tokens = Number(pos.token_amount);
      const entryPrice = tokens > 0 ? cost / tokens : 0;
      const prev = held.get(mint);
      const now = curve !== undefined ? markPrice(curve) : 0;
      if (prev === undefined) {
        held.set(mint, { entryPrice, peakPrice: now > 0 ? now : entryPrice, entrySlot: state.slot });
      } else if (now > prev.peakPrice) {
        prev.peakPrice = now;
      }
    }
    // A sell that resolved frees the mint for a fresh decision.
    for (const f of batch.fills) {
      if (f.side === 'sell') pendingSell.delete(f.mint);
    }

    const orders: OrderInput[] = [];
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // --- Exits first: free slots before deciding new entries. ---
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const info = held.get(mint);
      if (info === undefined || info.entryPrice <= 0) continue;
      const price = markPrice(curve);
      if (price <= 0) continue;
      const ret = moveBps(info.entryPrice, price);
      const fromPeak = moveBps(info.peakPrice, price);
      const tooLong = state.slot - info.entrySlot > MAX_HOLD_SLOTS;
      const trailing = ret >= TRAIL_ARM_BPS && fromPeak <= -TRAIL_GIVEBACK_BPS;
      if (ret >= TAKE_PROFIT_BPS || ret <= -STOP_LOSS_BPS || trailing || tooLong) {
        if (orders.length >= caps.max_orders_per_batch) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        pendingSell.add(mint);
      }
    }

    // --- Entries: fresh momentum coins, in batch event order. ---
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const mint = e.mint;
      if (entered.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const tape = tapes.get(mint);
      if (tape === undefined || tape.prices.length < MOMENTUM_LOOKBACK + 1) continue;
      if (tape.sides.length < 3) continue;
      const latest = tape.prices[tape.prices.length - 1];
      const back = tape.prices[tape.prices.length - 1 - MOMENTUM_LOOKBACK];
      if (latest <= 0 || back <= 0) continue;
      if (moveBps(back, latest) > -DIP_BPS) continue; // not a dip yet
      if (moveBps(tape.firstPrice, latest) > MAX_RUNUP_BPS) continue; // already ran away
      // Bounce: the price already turned up off its recent low.
      let low = latest;
      for (const p of tape.prices) if (p < low) low = p;
      if (moveBps(low, latest) < BOUNCE_BPS) continue;
      // Buyers stepping back in: most of the last 3 trades are buys.
      const recent = tape.sides.slice(-3);
      let buys = 0;
      for (const s of recent) if (s) buys += 1;
      if (buys * MIN_BUY_SHARE_DEN < recent.length * MIN_BUY_SHARE_NUM) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue; // curve too thin for a real round trip
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      entered.add(mint);
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
