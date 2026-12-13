// Pump.fun 6h Free Paper Replay bot: quality momentum with sized conviction.
//
// The replay charges about 2.5% in curve fees on a round trip, so this bot
// trades rarely and only with confirmation: a young coin, liquid enough for
// the 1%-of-real-reserve order cap to allow a meaningful stake, already up
// from its create price without going vertical, still rising over the last
// minute, and with decayed buy volume from many distinct buyers dominating
// sells. Conviction trades are sized larger; exits are mechanical
// (take-profit, stop-loss, trailing stop, cut still-red trades, time stop).
//
// Guardrails need round trips on at least 20 distinct coins in 6 hours, so
// if entries fall behind pace the filters loosen in steps while the stake
// shrinks, keeping guardrail trades small and strict trades decisive.
// One round trip per coin; at most five positions open at once.
// Paper only: every fill is simulated by the house replay scorer.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const MIN = 150; // slots per minute (~400ms slots)
const SOL = LAMPORTS_PER_SOL;

interface Level {
  maxStake: bigint;
  minStake: bigint;
  minReal: bigint;
  maxAge: number;
  minTrades: number;
  minRise: number;
  maxRise: number;
  minMomentum: number;
  minBuyShare: number;
  minBuyers: number;
}

const LEVELS: Level[] = [
  { maxStake: (SOL * 25n) / 100n, minStake: (SOL * 10n) / 100n, minReal: 25n * SOL, maxAge: 20 * MIN, minTrades: 20, minRise: 1.4, maxRise: 3, minMomentum: 1.18, minBuyShare: 0.72, minBuyers: 10 },
  { maxStake: (SOL * 12n) / 100n, minStake: (SOL * 6n) / 100n, minReal: 15n * SOL, maxAge: 35 * MIN, minTrades: 10, minRise: 1.2, maxRise: 4, minMomentum: 1.08, minBuyShare: 0.65, minBuyers: 6 },
  { maxStake: (SOL * 6n) / 100n, minStake: (SOL * 4n) / 100n, minReal: 10n * SOL, maxAge: 60 * MIN, minTrades: 6, minRise: 1.05, maxRise: 6, minMomentum: 1.02, minBuyShare: 0.55, minBuyers: 4 },
  { maxStake: (SOL * 3n) / 100n, minStake: (SOL * 3n) / 100n, minReal: 6n * SOL, maxAge: 120 * MIN, minTrades: 3, minRise: 0.9, maxRise: 10, minMomentum: 0.98, minBuyShare: 0.45, minBuyers: 2 },
];
const TARGET_MINTS = 24;
const PACE_SLOTS = 4.5 * 60 * MIN;

const BUY_SLIPPAGE_BPS = 1_500;
const SELL_SLIPPAGE_BPS = 10_000;
const TAKE_PROFIT = 1.45;
const STOP_LOSS = 0.87;
const TRAIL_ARM = 1.22;
const TRAIL_GIVEBACK = 0.9;
const MAX_HOLD_SLOTS = 15 * MIN;
const STALE_SLOTS = 6 * MIN;
const CUT_LOSER_AFTER = 4 * MIN;
const CUT_LOSER_RATIO = 0.97;

interface CoinStats {
  createdSlot: number;
  createPrice: number;
  price: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  history: { slot: number; price: number }[];
  decayedAt: number;
}

interface OpenTrade {
  entryPrice: number;
  entrySlot: number;
  peakRatio: number;
  selling: boolean;
}

const coins = new Map<string, CoinStats>();
const traded = new Set<string>();
const open = new Map<string, OpenTrade>();
let firstSlot = -1;
let entered = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function decay(stats: CoinStats, slot: number): void {
  const dt = slot - stats.decayedAt;
  if (dt <= 0) return;
  const f = Math.pow(0.5, dt / (2 * MIN));
  stats.buyVol *= f;
  stats.sellVol *= f;
  stats.decayedAt = slot;
}

function levelFor(elapsed: number): number {
  if (entered >= TARGET_MINTS) return 0;
  if (elapsed > PACE_SLOTS) return 3;
  if (elapsed > 3 * 60 * MIN && entered < 16) return 2;
  const expected = (TARGET_MINTS * elapsed) / PACE_SLOTS;
  if (elapsed > 60 * MIN && entered < expected * 0.75) return 1;
  return 0;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'sell') {
          const t = open.get(fill.mint);
          if (t) t.selling = false;
        }
        continue;
      }
      if (fill.side === 'buy') {
        const tokens = Number(BigInt(fill.token_amount));
        const spent = Number(BigInt(fill.quote_lamports));
        if (tokens > 0) {
          open.set(fill.mint, { entryPrice: spent / tokens, entrySlot: slot, peakRatio: 1, selling: false });
        }
      } else {
        open.delete(fill.mint);
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coins.set(e.mint, {
          createdSlot: e.slot, createPrice: p, price: p, trades: 0,
          buyVol: 0, sellVol: 0, buyers: new Set(), lastTradeSlot: e.slot,
          history: [], decayedAt: e.slot,
        });
      } else if (e.event === 'TradeEvent') {
        let stats = coins.get(e.mint);
        if (!stats) {
          stats = {
            createdSlot: e.slot, createPrice: 0, price: 0, trades: 0,
            buyVol: 0, sellVol: 0, buyers: new Set(), lastTradeSlot: e.slot,
            history: [], decayedAt: e.slot,
          };
          coins.set(e.mint, stats);
        }
        decay(stats, e.slot);
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        if (e.is_buy) {
          stats.buyVol += sol;
          if (stats.buyers.size < 64) stats.buyers.add(e.user);
        } else {
          stats.sellVol += sol;
        }
        stats.trades += 1;
        stats.lastTradeSlot = e.slot;
        stats.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (stats.createPrice === 0) stats.createPrice = stats.price;
        stats.history.push({ slot: e.slot, price: stats.price });
        while (stats.history.length > 2 && stats.history[0].slot < slot - 4 * MIN) stats.history.shift();
        touched.add(e.mint);
      } else {
        coins.delete(e.mint);
      }
    }

    for (const [mint, trade] of open) {
      if (trade.selling || orders.length >= state.hello.caps.max_orders_per_batch) continue;
      const holding = state.positions.get(mint);
      if (!holding) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || trade.entryPrice <= 0) continue;
      const ratio = price / trade.entryPrice;
      trade.peakRatio = Math.max(trade.peakRatio, ratio);
      const stats = coins.get(mint);
      const held = slot - trade.entrySlot;
      const stale = stats !== undefined && slot - stats.lastTradeSlot > STALE_SLOTS && ratio < 1.05;
      const exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (trade.peakRatio >= TRAIL_ARM && ratio <= trade.peakRatio * TRAIL_GIVEBACK) ||
        held > MAX_HOLD_SLOTS ||
        (held > CUT_LOSER_AFTER && ratio < CUT_LOSER_RATIO) ||
        stale;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        trade.selling = true;
      }
    }

    const level = LEVELS[levelFor(slot - firstSlot)];
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0) {
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      const candidates: { mint: string; score: number; stake: bigint }[] = [];
      for (const mint of touched) {
        if (traded.has(mint) || open.has(mint)) continue;
        const stats = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!stats || !curve || curve.complete) continue;
        const age = slot - stats.createdSlot;
        if (age < 20 || age > level.maxAge) continue;
        if (curve.real_quote_reserves < level.minReal) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < level.minStake) continue;
        const rise = stats.createPrice > 0 ? stats.price / stats.createPrice : 0;
        if (rise < level.minRise || rise > level.maxRise) continue;
        if (stats.trades < level.minTrades || stats.buyers.size < level.minBuyers) continue;
        let past = 0;
        for (const h of stats.history) {
          if (h.slot <= slot - MIN) past = h.price;
          else break;
        }
        const momentum = past > 0 ? stats.price / past : 0;
        if (momentum < level.minMomentum) continue;
        decay(stats, slot);
        const totalVol = stats.buyVol + stats.sellVol;
        const buyShare = totalVol > 0 ? stats.buyVol / totalVol : 0;
        if (buyShare < level.minBuyShare) continue;
        const stake = cap < level.maxStake ? cap : level.maxStake;
        candidates.push({ mint, score: momentum * buyShare, stake });
      }
      candidates.sort((a, b) => b.score - a.score);
      let room = slotsFree;
      for (const c of candidates) {
        if (room <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < c.stake + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
        traded.add(c.mint);
        entered += 1;
        free -= c.stake + tx;
        room -= 1;
      }
    }

    if (coins.size > 4000) {
      for (const [mint, stats] of coins) {
        if (!open.has(mint) && slot - stats.createdSlot > 120 * MIN) coins.delete(mint);
        if (coins.size <= 3000) break;
      }
    }

    return orders;
  },
});
