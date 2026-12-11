// SPDX-License-Identifier: MIT
// Conservative momentum bot for pumpfun-replay/v2 (6h paper sprint, 10 SOL).
//
// Idea: most pump.fun curves die; curve fees alone cost ~2.5% round trip, so only
// buy curves that already show broad, sustained buying (many distinct buyers,
// buy volume dominating sells, price rising over two horizons, real SOL reserve
// deep enough that the 1%-of-reserve size cap allows a meaningful stake), keep
// at most 3 small positions, and cut losers fast. The 20-distinct-coin minimum
// bar is met by never re-entering a mint and recycling slots via stagnation /
// timeout exits. Fully deterministic: no clock, no randomness, sorted candidates.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// --- risk limits (stricter than the harness caps) ---
const MAX_POSITIONS = 3;
const MAX_STAKE_LAMPORTS = 500_000_000n; // 0.50 SOL per buy
const MIN_STAKE_LAMPORTS = 30_000_000n; // 0.03 SOL
const MAX_EXPOSURE_LAMPORTS = 1_500_000_000n; // 1.5 SOL committed at once
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1000;

// --- entry filters ---
const MIN_AGE_SLOTS = 15;
const MAX_AGE_SLOTS = 9000;
const MIN_REAL_RESERVE_SOL = 5;
const MAX_REAL_RESERVE_SOL = 65;
const MIN_TRADES = 12;
const MIN_BUYERS = 8;
const MOMENTUM_WINDOW = 150; // slots (~1 min)
const FAST_WINDOW = 50; // slots (~20 s)
const MIN_MOMENTUM = 0.04;
const MAX_MOMENTUM = 0.7; // avoid buying a vertical blow-off
const MIN_FAST_MOMENTUM = 0.0;
const MIN_BUY_SELL_RATIO = 1.4;
const MAX_DRAWDOWN_FROM_PEAK = 0.25;
const MAX_STALE_SLOTS = 30;

// --- exits ---
const STOP_LOSS = 0.88; // value/cost
const TAKE_PROFIT = 1.25;
const TRAIL_ARM = 1.15; // peak value/cost that arms the trailing exit
const TRAIL_GIVEBACK = 0.9; // exit at 90% of peak value once armed
const STAGNATION_SLOTS = 450;
const TIMEOUT_SLOTS = 1500; // if not in profit
const HARD_TIMEOUT_SLOTS = 3000;

// --- end of the ~6h window (~54,000 slots at 400ms) ---
const STOP_BUYING_ELAPSED = 52_000;
const FLATTEN_ELAPSED = 53_500;

interface MintStats {
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  peakPrice: number;
  // Sparse price/volume samples: [slot, price, buySol, sellSol] per trade batch touch.
  samples: Array<{ slot: number; price: number; buySol: number; sellSol: number }>;
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
}

const stats = new Map<string, MintStats>();
const entered = new Set<string>(); // mints ever bought (one entry per mint)
const positionMeta = new Map<string, PositionMeta>();
let firstBatchSlot: number | null = null;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale to avoid overflow: price in lamports per 1e6 token units, as float.
  return Number(virtualQuote) / Number(virtualToken);
}

function sampleAt(s: MintStats, targetSlot: number): { price: number } | null {
  // Latest sample at or before targetSlot; samples are appended in slot order.
  let lo = 0;
  let hi = s.samples.length - 1;
  let found: { price: number } | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s.samples[mid].slot <= targetSlot) {
      found = s.samples[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot === null) firstBatchSlot = batch.slot;
    const elapsed = batch.slot - firstBatchSlot;
    const orders: OrderInput[] = [];

    // ---- fold this batch's trades into per-mint stats ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let s = stats.get(e.mint);
      if (s === undefined) {
        s = {
          firstSlot: batch.slot,
          lastTradeSlot: batch.slot,
          trades: 0,
          buyers: new Set(),
          peakPrice: 0,
          samples: [],
        };
        stats.set(e.mint, s);
      }
      s.trades += 1;
      s.lastTradeSlot = batch.slot;
      if (e.is_buy) s.buyers.add(e.user);
      touched.add(e.mint);
    }
    for (const mint of touched) {
      const curve = state.curves.get(mint);
      const s = stats.get(mint);
      if (curve === undefined || s === undefined) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price > s.peakPrice) s.peakPrice = price;
      let buySol = 0;
      let sellSol = 0;
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || e.mint !== mint) continue;
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) buySol += sol;
        else sellSol += sol;
      }
      s.samples.push({ slot: batch.slot, price, buySol, sellSol });
      // Keep ~2x the momentum window of history.
      while (s.samples.length > 2 && s.samples[0].slot < batch.slot - MOMENTUM_WINDOW * 2) {
        s.samples.shift();
      }
    }

    // ---- track position entries from fills ----
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && !positionMeta.has(f.mint)) {
        positionMeta.set(f.mint, { entrySlot: batch.slot, peakRatio: 1 });
      }
      if (f.side === 'sell' && f.status === 'filled') positionMeta.delete(f.mint);
    }
    for (const mint of [...positionMeta.keys()]) {
      if (!state.positions.has(mint)) positionMeta.delete(mint);
    }

    const pendingSells = new Set<string>();
    const pendingBuys = new Set<string>();
    let pendingBuyLamports = 0n;
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
      else {
        pendingBuys.add(p.order.mint);
        pendingBuyLamports += BigInt(p.order.quote_lamports);
      }
    }

    // ---- exits first: they free slots and recycle capital ----
    for (const [mint, holding] of state.positions) {
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const meta = positionMeta.get(mint) ?? { entrySlot: batch.slot, peakRatio: 1 };
      positionMeta.set(mint, meta);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const valueLamports = price * Number(holding.token_amount);
      const ratio = holding.cost_lamports > 0n ? valueLamports / Number(holding.cost_lamports) : 1;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const heldSlots = batch.slot - meta.entrySlot;

      const shouldSell =
        elapsed > FLATTEN_ELAPSED ||
        ratio <= STOP_LOSS ||
        ratio >= TAKE_PROFIT ||
        (meta.peakRatio >= TRAIL_ARM && ratio <= meta.peakRatio * TRAIL_GIVEBACK) ||
        (heldSlots > STAGNATION_SLOTS && ratio > 0.95 && ratio < 1.04) ||
        (heldSlots > TIMEOUT_SLOTS && ratio < 1.05) ||
        heldSlots > HARD_TIMEOUT_SLOTS;
      if (shouldSell && holding.token_amount > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // ---- entries: at most one new buy per batch ----
    if (elapsed <= STOP_BUYING_ELAPSED && orders.length < state.hello.caps.max_orders_per_batch) {
      let exposure = pendingBuyLamports;
      for (const holding of state.positions.values()) exposure += holding.cost_lamports;
      const committed = state.committedPositionCount();
      const txFee = state.txFeeLamports();

      if (committed < MAX_POSITIONS && exposure < MAX_EXPOSURE_LAMPORTS) {
        // Bar-filling: the minimum bar needs 20 distinct round trips. If the strict
        // filters have not produced enough entries by ~55% of the window, relax to
        // the looser set (smaller stakes) rather than rank below every qualifier.
        const relaxed = elapsed > 10_000 && entered.size < 24;
        const minReal = relaxed ? 3 : MIN_REAL_RESERVE_SOL;
        const minTrades = relaxed ? 8 : MIN_TRADES;
        const minBuyers = relaxed ? 5 : MIN_BUYERS;
        const minMomentum = relaxed ? 0.02 : MIN_MOMENTUM;
        const minRatio = relaxed ? 1.15 : MIN_BUY_SELL_RATIO;
        const stakeCap = relaxed ? 150_000_000n : MAX_STAKE_LAMPORTS;
        interface Candidate { mint: string; score: number; stake: bigint }
        const candidates: Candidate[] = [];
        for (const mint of touched) {
          if (entered.has(mint) || state.positions.has(mint) || pendingBuys.has(mint)) continue;
          const curve = state.curves.get(mint);
          const s = stats.get(mint);
          if (curve === undefined || s === undefined || curve.complete) continue;
          if (curve.created_slot === null) continue; // age unknown: skip
          const age = batch.slot - curve.created_slot;
          if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < minReal || realSol > MAX_REAL_RESERVE_SOL) continue;
          if (s.trades < minTrades || s.buyers.size < minBuyers) continue;
          if (batch.slot - s.lastTradeSlot > MAX_STALE_SLOTS) continue;

          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price <= 0 || s.peakPrice <= 0) continue;
          if (price < s.peakPrice * (1 - MAX_DRAWDOWN_FROM_PEAK)) continue;
          const past = sampleAt(s, batch.slot - MOMENTUM_WINDOW);
          const fast = sampleAt(s, batch.slot - FAST_WINDOW);
          if (past === null || fast === null || past.price <= 0 || fast.price <= 0) continue;
          const momentum = price / past.price - 1;
          const fastMomentum = price / fast.price - 1;
          if (momentum < minMomentum || momentum > MAX_MOMENTUM) continue;
          if (fastMomentum < MIN_FAST_MOMENTUM) continue;

          let buySol = 0;
          let sellSol = 0;
          for (const sample of s.samples) {
            if (sample.slot < batch.slot - MOMENTUM_WINDOW) continue;
            buySol += sample.buySol;
            sellSol += sample.sellSol;
          }
          if (buySol < minRatio * Math.max(sellSol, 0.01)) continue;

          const cap = state.maxBuyLamports(mint);
          const stake = cap < stakeCap ? cap : stakeCap;
          if (stake < MIN_STAKE_LAMPORTS) continue;
          if (exposure + stake > MAX_EXPOSURE_LAMPORTS) continue;
          if (state.freeCashLamports() < stake + txFee) continue;

          // Prefer strong-but-not-vertical momentum with broad participation.
          const score =
            Math.min(momentum, 0.35) +
            Math.min(fastMomentum, 0.15) +
            Math.min(s.buyers.size, 60) / 600 +
            Math.min(realSol, 50) / 1000;
          candidates.push({ mint, score, stake });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        const best = candidates[0];
        if (best !== undefined) {
          entered.add(best.mint);
          orders.push({
            side: 'buy',
            mint: best.mint,
            quote_lamports: best.stake,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
