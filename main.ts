// Flow-rider: a deterministic pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea: most new curves die, a few catch a wave of fresh buyers and run toward
// completion (real reserves ~85 SOL). We cannot tell in advance which, so we
// probe only curves that already show broad, buy-dominated flow, then
// accumulate over the next 150 seconds (the per-batch cap is 1% of real
// reserves, so repeated small buys are the only way to build size near the
// entry price; chasing later adds at +40% tested far worse on the dev
// window), and we leave fast when flow flips or price falls from its peak. Paper money only; the
// harness owns execution, fees and flattening.
//
// The final window is six hours, so the bot paces itself against elapsed
// block time: it guarantees the 20-coin round-trip guardrail by relaxing
// entry filters if it is behind schedule, and it stops opening (then closes)
// near the end instead of being flattened at a bad mark.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry filters (normal regime) ----
const MIN_REAL = 7 * SOL;          // curve has attracted real money
const MAX_REAL = 38 * SOL;         // still room to completion (~85)
const MIN_TRADES = 20;
const MIN_BUYERS = 18;
const MAX_AGE_SEC = 1_800;         // 45 min: fresh waves only
const FLOW_WINDOW = 90;            // seconds of flow we judge
const MIN_BUY_VOL = 0.8 * SOL;     // buy volume inside the window
const MIN_FLOW_RATIO = 1.8;        // buy vol / (sell vol + epsilon)
const MIN_MOMENTUM = 0.04;         // price up at least 6% over the window
const MAX_MOMENTUM = 1.6;          // not already vertical in 90s

// ---- sizing ----
const PROBE_MAX = 0.40 * SOL;      // first buy (also capped by 1% of real)
const ADD_MAX = 0.40 * SOL;        // each pyramid add
const POSITION_MAX_COST = 0.9 * SOL;
const ADD_PRICE_STEP = -0.05;       // accumulate unless price slipped 5% since last buy
const ADD_COOLDOWN_SEC = 6;
const MAX_ADDS = 6;

// ---- exits ----
const TRAIL_DROP = 0.15;           // sell if price falls 15% from peak
const TRAIL_ARM = 0.10;            // trailing only once up 10% from entry
const HARD_STOP = 0.18;            // sell if down 18% from entry price
const TAKE_PROFIT = 2.20;          // sell if up 220% (past completion math)
const TIME_STOP_SEC = 1_500;       // 40 min without progress -> leave
const FLOW_FLIP_RATIO = 0.32;      // 45s buy/sell below this -> leave

// ---- pacing for a 6h window ----
const WINDOW_SEC = 6 * 3_600;
const NO_NEW_AFTER = WINDOW_SEC - 1_500;   // last 25 min: no new probes
const CLOSE_ALL_AFTER = WINDOW_SEC - 420;  // last 7 min: close everything
const GUARDRAIL_COINS = 20;

interface Tick { bt: number; price: number; buy: number; sell: number }
interface Track {
  createdBt: number;
  creator: string;
  trades: number;
  buyers: Set<string>;
  creatorSold: boolean;
  ticks: Tick[];
  head: number; // first live tick index (older pruned)
  lastPrice: number;
  lastReal: number;
  lastBt: number;
}
interface Held {
  entryPrice: number;
  peakPrice: number;
  entryBt: number;
  adds: number;
  lastBuyPrice: number;
  lastBuyBt: number;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const exitedAt = new Map<string, number>();
const boughtFilled = new Set<string>();
const roundTripped = new Set<string>();
let firstBt = 0;
let nowBt = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

function trackFor(mint: string, bt: number): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      createdBt: bt, creator: '', trades: 0, buyers: new Set(),
      creatorSold: false, ticks: [], head: 0, lastPrice: 0, lastReal: 0, lastBt: bt,
    };
    tracks.set(mint, t);
  }
  return t;
}

/** Buy/sell volume and the price at the start of the last `window` seconds. */
function flow(t: Track, window: number): { buy: number; sell: number; startPrice: number; trades: number } {
  let buy = 0, sell = 0, startPrice = t.lastPrice, n = 0;
  for (let i = t.ticks.length - 1; i >= t.head; i--) {
    const tick = t.ticks[i];
    if (tick.bt < nowBt - window) break;
    buy += tick.buy; sell += tick.sell; startPrice = tick.price; n++;
  }
  return { buy, sell, startPrice, trades: n };
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    const bt = e.block_time ?? nowBt;
    if (bt > nowBt) nowBt = bt;
    if (!firstBt && bt) firstBt = bt;
    const t = trackFor(e.mint, bt);
    if (e.event === 'CreateEvent') {
      t.createdBt = bt;
      t.creator = e.creator;
      t.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.lastReal = 0;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(BigInt(e.sol_amount));
      const isBuy = e.is_buy;
      t.trades++;
      if (isBuy) t.buyers.add(e.user);
      if (!isBuy && t.creator && e.user === t.creator) t.creatorSold = true;
      t.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.lastReal = Number(BigInt(e.real_quote_reserves));
      t.lastBt = bt;
      t.ticks.push({ bt, price: t.lastPrice, buy: isBuy ? sol : 0, sell: isBuy ? 0 : sol });
      // Prune ticks older than 10 minutes (amortised).
      while (t.head < t.ticks.length && t.ticks[t.head].bt < bt - 600) t.head++;
      if (t.head > 512) { t.ticks.splice(0, t.head); t.head = 0; }
      touched.add(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') boughtFilled.add(f.mint);
    else if (boughtFilled.has(f.mint)) roundTripped.add(f.mint);
  }
  return touched;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const touched = ingest(batch);
  const orders: OrderInput[] = [];
  const elapsed = firstBt ? nowBt - firstBt : 0;
  const pendingBuy = new Set<string>();
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    (p.order.side === 'buy' ? pendingBuy : pendingSell).add(p.order.mint);
  }

  // Sync held metadata with the account; drop coins we no longer hold.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
      held.delete(mint);
      exitedAt.set(mint, nowBt);
    }
  }

  // ---- exits first: freeing a slot matters more than a new probe ----
  for (const [mint, pos] of state.positions) {
    const t = tracks.get(mint);
    if (!t || pendingSell.has(mint)) continue;
    const meta = held.get(mint);
    const price = t.lastPrice;
    if (!meta || price <= 0) continue;
    if (price > meta.peakPrice) meta.peakPrice = price;
    const curve = state.curves.get(mint);
    const real = curve ? Number(curve.real_quote_reserves) : t.lastReal;
    const f45 = flow(t, 45);
    const flip = f45.sell > 0.35 * SOL && f45.buy < FLOW_FLIP_RATIO * f45.sell
      && price < meta.peakPrice * 0.92;
    const reason =
      elapsed >= CLOSE_ALL_AFTER ? 'close-all'
      : real >= 78 * SOL ? 'near-complete'
      : price >= meta.entryPrice * (1 + TAKE_PROFIT) ? 'take-profit'
      : price <= meta.entryPrice * (1 - HARD_STOP) ? 'hard-stop'
      : meta.peakPrice >= meta.entryPrice * (1 + TRAIL_ARM)
          && price <= meta.peakPrice * (1 - TRAIL_DROP) ? 'trailing'
      : flip && price < meta.entryPrice * 1.25 ? 'flow-flip'
      : (nowBt - meta.entryBt >= 720 && price < meta.entryPrice * 1.08) || (nowBt - meta.entryBt >= TIME_STOP_SEC && price < meta.entryPrice * 1.30) ? 'time-stop'
      : null;
    if (reason) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3_500 });
      exitedAt.set(mint, nowBt);
    }
  }

  // ---- pyramid adds into positions that keep working ----
  const txFee = Number(state.txFeeLamports());
  let free = Number(state.freeCashLamports());
  for (const [mint, pos] of state.positions) {
    if (orders.length >= 14) break;
    const meta = held.get(mint);
    const t = tracks.get(mint);
    if (!meta || !t || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    if (orders.some((o) => o.mint === mint)) continue;
    if (nowBt - meta.entryBt > 150) continue; // accumulate only in the first 150s
    if (meta.adds >= MAX_ADDS || Number(pos.cost_lamports) >= POSITION_MAX_COST) continue;
    if (elapsed >= NO_NEW_AFTER) continue;
    if (nowBt - meta.lastBuyBt < ADD_COOLDOWN_SEC) continue;
    if (t.lastPrice < meta.entryPrice * 0.85) continue;
    if (t.lastPrice < meta.lastBuyPrice * (1 + ADD_PRICE_STEP)) continue;
    const f = flow(t, 60);
    if (f.buy < 1.3 * f.sell) continue;
    const cap = Number(state.maxBuyLamports(mint));
    const amount = Math.min(cap, ADD_MAX, POSITION_MAX_COST - Number(pos.cost_lamports));
    if (amount < 0.02 * SOL || free < amount + txFee) continue;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 4_000 });
    meta.adds++;
    meta.lastBuyPrice = t.lastPrice;
    meta.lastBuyBt = nowBt;
    free -= amount + txFee;
  }

  // ---- new probes ----
  if (elapsed < NO_NEW_AFTER) {
    const committed = state.committedPositionCount()
      - orders.filter((o) => o.side === 'sell').length;
    let slots = state.hello.caps.max_open_positions - committed;
    // Guardrail pacing: behind schedule on distinct round trips -> relax.
    const doneCoins = roundTripped.size + state.positions.size;
    const behind = elapsed > 2.5 * 3_600 && doneCoins < GUARDRAIL_COINS + 4;
    const desperate = elapsed > 4.5 * 3_600 && doneCoins < GUARDRAIL_COINS + 2;
    const minReal = desperate ? 1.5 * SOL : behind ? 2.5 * SOL : MIN_REAL;
    const minBuyers = desperate ? 8 : behind ? 11 : MIN_BUYERS;
    const minRatio = desperate ? 1.25 : behind ? 1.5 : MIN_FLOW_RATIO;
    const minBuyVol = desperate ? 0.35 * SOL : behind ? 0.55 * SOL : MIN_BUY_VOL;

    interface Cand { mint: string; score: number; price: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (slots <= 0) break;
      if (state.positions.has(mint) || pendingBuy.has(mint) || held.has(mint)) continue;
      const lastExit = exitedAt.get(mint);
      if (lastExit !== undefined && nowBt - lastExit < 900) continue;
      const t = tracks.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || t.creatorSold) continue;
      const real = Number(curve.real_quote_reserves);
      if (real < minReal || real > MAX_REAL) continue;
      if (t.trades < MIN_TRADES || t.buyers.size < minBuyers) continue;
      if (nowBt - t.createdBt > MAX_AGE_SEC) continue;
      const f = flow(t, FLOW_WINDOW);
      if (f.buy < minBuyVol) continue;
      const ratio = f.buy / (f.sell + 0.02 * SOL);
      if (ratio < minRatio) continue;
      const momentum = f.startPrice > 0 ? t.lastPrice / f.startPrice - 1 : 0;
      if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) continue;
      // Score: broad fresh demand, scaled by size of the wave, young preferred.
      const ageMin = Math.max(1, (nowBt - t.createdBt) / 60);
      const score = Math.log1p(f.buy / SOL) * Math.min(ratio, 6)
        * Math.log1p(t.buyers.size) * (1 + Math.min(momentum, 1))
        / Math.sqrt(ageMin);
      cands.push({ mint, score, price: t.lastPrice });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const c of cands) {
      if (slots <= 0 || orders.length >= 14) break;
      const cap = Number(state.maxBuyLamports(c.mint));
      const amount = Math.min(cap, PROBE_MAX);
      if (amount < 0.015 * SOL || free < amount + txFee) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 4_000 });
      held.set(c.mint, {
        entryPrice: c.price, peakPrice: c.price, entryBt: nowBt,
        adds: 0, lastBuyPrice: c.price, lastBuyBt: nowBt,
      });
      free -= amount + txFee;
      slots--;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
void LAMPORTS_PER_SOL;
