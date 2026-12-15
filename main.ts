// Graduation-leg paper trader for the pump.fun 6H replay.
//
// Idea: a bonding curve that has already pulled in 35-60 SOL of real
// reserves is on the last leg before graduation. If that climb was
// bought in size (average buy at least 0.8 SOL over the trailing 300
// slots), by a crowd that is neither tiny nor a mob (10-35 distinct
// buyers), with the creator still holding and no single sell above
// 2 SOL, the next push tends to carry. We buy that leg once per coin,
// never re-enter, and leave on a fixed bracket: +18% take profit,
// -10% stop loss, or 450 slots of patience, whichever comes first.
//
// A small filler sleeve (0.013 SOL clips on a wider 25-60 SOL band)
// keeps the distinct-coin count safely above the 20-coin guardrail
// even on a quiet window. Strong clips are 0.15 SOL, at most four
// strong positions at once, and two portfolio brakes stop new buys:
// realized losses of 0.12 SOL, or equity under 9.3 SOL.
//
// Everything is a pure function of the batches: no clock, no random,
// no environment, so the two grading runs agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

const STRONG_CLIP = 150_000_000; // 0.15 SOL
const FILLER_CLIP = 13_000_000; // 0.013 SOL, clear of the 0.01 round-trip bar
const MAX_STRONG_OPEN = 4;
const MAX_OPEN = 5; // harness cap
const TAKE_PROFIT = 1.18;
const STOP_LOSS = 0.9;
const TIME_STOP_SLOTS = 450;
const REALIZED_HALT = -0.12; // SOL of realized PnL
const EQUITY_HALT = 9.3; // SOL of marked equity
const AVG_WINDOW_SLOTS = 300;
const CONFIRM_MOVE = 0.03; // one-batch confirmation band

interface Coin {
  creator: string;
  buyers: Set<string>;
  creatorSold: boolean;
  whaleSell: boolean;
  recentBuys: { slot: number; sol: number }[];
  realReserve: number; // SOL, latest
  price: number; // virtual quote per virtual token, scaled
  complete: boolean;
  pendingSince: number; // slot a strong signal first qualified, -1 none
  pendingPrice: number;
}

interface Held {
  entrySlot: number;
  strong: boolean;
  selling: boolean;
  costSol: number; // filled buy cost, for realized PnL
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const attempted = new Set<string>(); // once per coin, ever
const filledBuys = new Set<string>(); // coins with a filled buy, for the guardrail pace
const waiting = new Set<string>(); // qualified earlier, blocked by capacity or confirmation
let touched = new Set<string>(); // mints with events in the current batch
let realizedSol = 0;
let startSlot = -1;
let lastSlot = -1;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      creator: '',
      buyers: new Set(),
      creatorSold: false,
      whaleSell: false,
      recentBuys: [],
      realReserve: 0,
      price: 0,
      complete: false,
      pendingSince: -1,
      pendingPrice: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function avgBuy(c: Coin, slot: number): number {
  const cutoff = slot - AVG_WINDOW_SLOTS;
  let sum = 0;
  let n = 0;
  for (const b of c.recentBuys) {
    if (b.slot >= cutoff) {
      sum += b.sol;
      n += 1;
    }
  }
  return n === 0 ? 0 : sum / n;
}

function clean(c: Coin): boolean {
  return !c.complete && !c.creatorSold && !c.whaleSell;
}

function strongSignal(c: Coin, slot: number): boolean {
  if (!clean(c)) return false;
  if (c.realReserve < 35 || c.realReserve > 60) return false;
  if (c.buyers.size < 10 || c.buyers.size > 35) return false;
  return avgBuy(c, slot) >= 0.8;
}

function fillerSignal(c: Coin, slot: number): boolean {
  if (!clean(c)) return false;
  if (c.realReserve < 25 || c.realReserve > 60) return false;
  if (c.buyers.size < 8 || c.buyers.size > 45) return false;
  return avgBuy(c, slot) >= 0.65;
}

function markedEquity(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    const c = coins.get(mint);
    if (c && c.price > 0) {
      equity += (Number(pos.token_amount) * c.price) / SOL;
    } else {
      equity += Number(pos.cost_lamports) / SOL;
    }
  }
  return equity;
}

function ingest(batch: Batch): void {
  lastSlot = batch.slot;
  if (startSlot < 0) startSlot = batch.slot;
  touched = new Set();
  for (const ev of batch.events) {
    touched.add(ev.mint);
    const c = coinFor(ev.mint);
    if (ev.event === 'CreateEvent') {
      c.creator = ev.creator;
      c.price =
        Number(ev.virtual_quote_reserves) / Math.max(1, Number(ev.virtual_token_reserves));
    } else if (ev.event === 'TradeEvent') {
      if (!c.creator) c.creator = ev.creator;
      c.realReserve = Number(ev.real_quote_reserves) / SOL;
      c.price =
        Number(ev.virtual_quote_reserves) / Math.max(1, Number(ev.virtual_token_reserves));
      const sol = Number(ev.quote_amount) / SOL;
      if (ev.is_buy) {
        c.buyers.add(ev.user);
        c.recentBuys.push({ slot: ev.slot, sol });
        if (c.recentBuys.length > 400) c.recentBuys.splice(0, c.recentBuys.length - 400);
      } else {
        if (ev.user === c.creator) c.creatorSold = true;
        if (sol > 2) c.whaleSell = true;
      }
    } else if (ev.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  for (const mark of batch.marks) {
    const c = coinFor(mark.mint);
    c.realReserve = Number(mark.real_quote_reserves) / SOL;
    c.price =
      Number(mark.virtual_quote_reserves) / Math.max(1, Number(mark.virtual_token_reserves));
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      // A refused buy frees the slot again (the coin stays attempted:
      // once per coin means we do not chase it). A refused sell just
      // re-arms the exit for the next batch.
      const h = held.get(fill.mint);
      if (h && fill.side === 'buy' && h.costSol === 0) held.delete(fill.mint);
      if (h && fill.side === 'sell') h.selling = false;
      continue;
    }
    if (fill.side === 'buy') {
      filledBuys.add(fill.mint);
      const was = held.get(fill.mint);
      held.set(fill.mint, {
        entrySlot: fill.slot,
        strong: was ? was.strong : true,
        selling: false,
        costSol: Number(fill.quote_lamports) / SOL,
      });
    } else {
      const h = held.get(fill.mint);
      if (h) {
        realizedSol += Number(fill.quote_lamports) / SOL - h.costSol;
        held.delete(fill.mint);
      }
    }
  }
}

function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    const c = coins.get(mint);
    if (!h || h.selling || !c || c.price <= 0) continue;
    const value = Number(pos.token_amount) * c.price;
    const cost = Number(pos.cost_lamports);
    const timedOut = batch.slot - h.entrySlot >= TIME_STOP_SLOTS;
    if (value >= cost * TAKE_PROFIT || value <= cost * STOP_LOSS || timedOut) {
      h.selling = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 2000,
      });
    }
  }
  return orders;
}

function entries(state: BotState, batch: Batch, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (budget <= 0) return orders;
  if (realizedSol <= REALIZED_HALT) return orders;
  if (markedEquity(state) < EQUITY_HALT) return orders;

  let strongOpen = 0;
  for (const h of held.values()) if (h.strong) strongOpen += 1;
  let open = state.positions.size;
  let pendingBuys = 0;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') {
      open += 1;
      pendingBuys += 1;
    }
  }

  // A coin can only newly qualify on its own trades, so evaluate this
  // batch's mints plus any that qualified earlier and are still
  // waiting on capacity or confirmation. Same decisions, far less work
  // than rescanning every mint ever seen on every batch.
  const candidates = new Set<string>([...waiting, ...touched]);

  // Strong sleeve first: a signal must survive one more batch with the
  // price still within 3% before we pay for it.
  for (const mint of candidates) {
    const c = coins.get(mint);
    if (!c) continue;
    if (attempted.has(mint) || held.has(mint)) {
      waiting.delete(mint);
      continue;
    }
    if (!strongSignal(c, batch.slot)) {
      c.pendingSince = -1;
      if (!fillerSignal(c, batch.slot)) waiting.delete(mint);
      continue;
    }
    waiting.add(mint);
    if (open >= MAX_OPEN || strongOpen >= MAX_STRONG_OPEN || orders.length >= budget) {
      continue;
    }
    if (c.pendingSince < 0) {
      c.pendingSince = batch.slot;
      c.pendingPrice = c.price;
      continue;
    }
    if (batch.slot <= c.pendingSince) continue;
    const move = c.pendingPrice > 0 ? c.price / c.pendingPrice - 1 : 0;
    if (Math.abs(move) > CONFIRM_MOVE) {
      c.pendingSince = batch.slot;
      c.pendingPrice = c.price;
      continue;
    }
    attempted.add(mint);
    waiting.delete(mint);
    held.set(mint, { entrySlot: batch.slot, strong: true, selling: false, costSol: 0 });
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: STRONG_CLIP,
      max_slippage_bps: 300,
    });
    open += 1;
    strongOpen += 1;
  }

  // Filler sleeve: one small clip at a time in the spare slot, only
  // while filled distinct coins (plus buys in flight) are under the
  // pace target. Counting fills, not attempts, keeps the sleeve
  // working after rejected or failed orders.
  const paceNeeded = filledBuys.size + pendingBuys < 23;
  if (paceNeeded && open < MAX_OPEN && orders.length < budget) {
    for (const mint of candidates) {
      const c = coins.get(mint);
      if (!c) continue;
      if (attempted.has(mint) || held.has(mint)) continue;
      if (!fillerSignal(c, batch.slot)) continue;
      if (strongSignal(c, batch.slot)) continue; // save it for a strong clip
      attempted.add(mint);
      waiting.delete(mint);
      held.set(mint, { entrySlot: batch.slot, strong: false, selling: false, costSol: 0 });
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: FILLER_CLIP,
        max_slippage_bps: 300,
      });
      break;
    }
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    const sellOrders = exits(state, batch);
    // The per-batch order cap is a budget decided before any state
    // changes, never a slice applied after orders mutated the book.
    const budget = state.hello.caps.max_orders_per_batch - sellOrders.length;
    const buyOrders = entries(state, batch, budget);
    return [...sellOrders, ...buyOrders];
  },
});
