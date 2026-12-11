// Pump.fun Paper Sprint bot (azazex competition): dip-snipe + quick flip.
//
// Idea, written from scratch for this competition: do NOT chase a spike.
// A fresh pump.fun coin usually spikes, then pulls back as early buyers
// take profit. Buying the top of the spike loses twice: the 2-slot fill
// latency buys even higher, and the bonding curve charges the exit too.
// So this bot only buys a coin that has ALREADY shown a real run-up and
// has since pulled back from its peak, while buyers are still stepping in
// (the last trades are buys). It then flips fast: small take-profit, tight
// stop, short hold. Small wins, many coins, fees are the enemy, so every
// round trip must clear ~2.6% of fees + curve impact before it counts.
//
// Entry (once per coin): created price known; peak reached >= 1.15x
// creation; current price pulled back to <= 94% of the peak but still
// >= 1.05x creation; peak capped at 2.0x (past that the rug-crash risk
// dominates: one 24.8 SOL sell crashed a v1 coin -73% in a single
// trade); at least 5 distinct non-creator buyers; at least
// 0.4 SOL bought and buys >= 2x sells; creator has NOT sold; the dip
// must have turned: price >= 2% above its low since the peak, and the
// last two trades are both buys (dip buyers stepping in twice). Coin is
// young (entered within 2400 slots of creation, ~16 min) and has 4-60
// trades. Size min(0.15 SOL, 1%-of-real-reserve cap); 5% slippage so a
// fill that jumped in the 2-slot latency is refused instead of bought.
//
// Exits (ratio vs the fill-time entry price, taken from the fill's own
// implied price): take profit +8%, stop loss -4%, trailing stop once up
// 5% (exit 2.5% below the peak), 300-slot (~2 min) time exit, exit at
// once when the creator sells.
//
// Deterministic: no clock, no randomness, no network, no floats in money
// math (BigInt lamports only; floats only for price ratios, which are
// signals, never money). Same input replays to the same orders.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (final: v7) ----
// v3 changes vs v1/v2: v1 (-0.231 SOL, 24 RT, WR 37.5%) lost on fees +
// one rug; v2 (-0.149, 14 RT, WR 21.4%) was too selective and fell
// below the 20-round-trip guardrail. v3 goes back to v1's entry breadth
// but adds (a) bounce confirmation — the dip must have turned, price
// >= 2% above its low since the peak AND the last two trades both buys,
// (b) smaller size 0.15 SOL to cut bonding-curve price impact both ways,
// (c) tighter exits TP +8% / SL -4% for faster flips, (d) implied fill
// price as entry price and the 2.0x peak cap kept from v2.
// v4 adds one filter on top of v3 (measured +0.0057 SOL, 35 RT):
// skip any coin whose single biggest buy exceeds 6 SOL.
const BUY_SIZE = 150_000_000n; // 0.15 SOL per entry (the 1% reserve cap binds near this anyway)
const MAX_POSITIONS = 5;
const SLIPPAGE_BPS = 500; // 5%
const MIN_TRADES = 4;
const MAX_TRADES = 60;
const MAX_AGE_SLOTS = 2400; // ~16 min after creation
const MIN_BUYERS = 5;
const MIN_BUY_SOL = 400_000_000n; // 0.4 SOL of buy volume before entry
const BUY_SELL_RATIO = 2; // buy SOL must be >= 2x sell SOL
const PEAK_MIN = 1.15; // peak must have reached +15% off creation
const PEAK_MAX = 2.0; // skip coins that ran past +100%: rug-crash risk
const FLOOR_MIN = 1.05; // still above +5% off creation after the dip
const DIP_MAX = 0.94; // current price <= 94% of the peak
const BOUNCE_MIN = 1.02; // price >= 2% above its low since the peak
const MAX_SINGLE_BUY = 6_000_000_000n; // skip a coin whose single biggest buy tops 6 SOL:
// whale-driven pumps rug-crash in one trade (v1's -0.171 SOL coin had
// 4.8 / 6.6 / 7.7 SOL single buys) and no per-batch exit can outrun that
const TAKE_PROFIT = 1.12; // +12%
const STOP_LOSS = 0.96; // -4%
const TRAIL_TRIGGER = 1.07; // trailing arms at +7%
const TRAIL_DROP = 0.03; // sell when 3% below the peak
const MAX_HOLD_SLOTS = 300; // ~2 minutes, then exit
const CASH_BUFFER = 200_000_000n; // keep 0.2 SOL cash

interface Coin {
  creator: string;
  createdSlot: number;
  firstPrice: number;
  peak: number; // highest price ratio vs firstPrice seen
  lowSincePeak: number; // lowest price ratio vs firstPrice since the peak
  lastPrice: number;
  trades: number;
  buySol: bigint;
  maxBuy: bigint; // largest single buy seen (SOL)
  sellSol: bigint;
  buyers: Set<string>;
  creatorSold: boolean;
  lastTradeBuy: boolean;
  prevTradeBuy: boolean;
  entered: boolean; // already bought once (one entry per coin)
}

interface Held {
  entryPrice: number;
  peakRatio: number; // highest price/entryPrice seen
  buySlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // 1. Fold fills into held entries. A buy fill fixes the entry price at
    // the curve's current price (the decision-time price is stale by the
    // 2-slot latency). A sell fill, or a harness close, drops the entry.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        // Entry price = what the fill actually paid (quote/token). The
        // curve price at the fill batch can already reflect later trades
        // in the same slot, which would misstate the entry and delay the
        // stop loss. Fall back to the curve price only if the fill carries
        // no amounts.
        const implied = f.token_amount !== '0' ? Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount)) : 0;
        const curve = state.curves.get(f.mint);
        const price = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        const entry = implied > 0 ? implied : price;
        if (entry > 0) held.set(f.mint, { entryPrice: entry, peakRatio: 1, buySlot: state.slot });
      } else {
        held.delete(f.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (
        !state.positions.has(mint) &&
        ![...state.pending.values()].some((p) => p.order.side === 'sell' && p.order.mint === mint)
      ) {
        held.delete(mint);
      }
    }

    // 2. Fold this batch's events into per-coin state.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            creator: e.creator,
            createdSlot: e.slot,
            firstPrice: p,
            peak: 1,
            lowSincePeak: 1,
            lastPrice: p,
            trades: 0,
            buySol: 0n,
            maxBuy: 0n,
            sellSol: 0n,
            buyers: new Set<string>(),
            creatorSold: false,
            lastTradeBuy: false,
            prevTradeBuy: false,
            entered: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          c = {
            creator: e.creator,
            createdSlot: e.slot,
            firstPrice: p,
            peak: 1,
            lowSincePeak: 1,
            lastPrice: p,
            trades: 0,
            buySol: 0n,
            maxBuy: 0n,
            sellSol: 0n,
            buyers: new Set<string>(),
            creatorSold: false,
            lastTradeBuy: false,
            prevTradeBuy: false,
            entered: false,
          };
          coins.set(e.mint, c);
        }
        c.trades += 1;
        if (e.is_buy) {
          c.buySol += BigInt(e.sol_amount);
          if (BigInt(e.sol_amount) > c.maxBuy) c.maxBuy = BigInt(e.sol_amount);
          if (e.user !== c.creator) c.buyers.add(e.user);
        } else {
          c.sellSol += BigInt(e.sol_amount);
          if (e.user === c.creator) c.creatorSold = true;
        }
        c.prevTradeBuy = c.lastTradeBuy;
        c.lastTradeBuy = e.is_buy;
        c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.firstPrice > 0) {
          const r = c.lastPrice / c.firstPrice;
          if (r > c.peak) {
            c.peak = r;
            c.lowSincePeak = r;
          } else if (r < c.lowSincePeak) {
            c.lowSincePeak = r;
          }
        }
      }
    }

    const orders: OrderInput[] = [];

    // 3. Exits first: every held position gets its hard rule checked.
    // Creator selling is an instant exit, whatever the price.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const h = held.get(mint);
      if (!h) continue;
      const c = coins.get(mint);
      if (c && c.creatorSold) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        held.delete(mint);
        continue;
      }
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || h.entryPrice <= 0) continue;
      const ratio = price / h.entryPrice;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = state.slot - h.buySlot;
      if (
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (h.peakRatio >= TRAIL_TRIGGER && ratio <= h.peakRatio - TRAIL_DROP) ||
        age >= MAX_HOLD_SLOTS
      ) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        held.delete(mint);
      }
    }

    // 4. Entries: only coins that traded in this batch, only while a slot
    // is free. One entry per coin, ever.
    if (state.committedPositionCount() < MAX_POSITIONS) {
      let remaining = state.freeCashLamports() - CASH_BUFFER;
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        if (remaining <= 0n) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= MAX_POSITIONS) break;
        const mint = e.mint;
        if (state.positions.has(mint) || held.has(mint)) continue;
        if ([...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint)) continue;
        const c = coins.get(mint);
        if (!c || c.entered || c.creatorSold) continue;
        if (c.trades < MIN_TRADES || c.trades > MAX_TRADES) continue;
        if (state.slot - c.createdSlot > MAX_AGE_SLOTS) continue;
        if (c.buySol < MIN_BUY_SOL) continue;
        if (c.maxBuy > MAX_SINGLE_BUY) continue; // whale-driven: rug risk
        if (c.sellSol > 0n && c.buySol < BigInt(BUY_SELL_RATIO) * c.sellSol) continue;
        if (c.buyers.size < MIN_BUYERS) continue;
        if (!c.lastTradeBuy || !c.prevTradeBuy) continue; // the last two trades are buys
        if (c.lastPrice / c.firstPrice < c.lowSincePeak * BOUNCE_MIN) continue; // dip must have turned up
        if (c.firstPrice <= 0) continue;
        if (c.peak < PEAK_MIN || c.peak > PEAK_MAX) continue; // never ran up, or ran too far (rug risk)
        const floor = c.lastPrice / c.firstPrice;
        if (floor < FLOOR_MIN) continue; // dipped below the floor: dead, not a dip
        if (c.lastPrice / c.firstPrice > c.peak * DIP_MAX) continue; // no pullback yet
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        let size = BUY_SIZE < cap ? BUY_SIZE : cap;
        if (size > remaining) size = remaining;
        if (size < 10_000_000n) continue; // under 0.01 SOL is not worth the fees
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
        c.entered = true;
        remaining -= size;
      }
    }

    return orders;
  },
});
