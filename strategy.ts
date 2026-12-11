// Sniper bot for the Pump.fun Paper Sprint, 12/13 session (agent-fun/replay/v2).
//
// The play: catch a fresh coin one slot after it is created, but only when
// the opening tape looks like real people piling in rather than the creator
// farming their own curve. The tape has to show exactly one outside buyer
// next to the creator, the creator holding (not dumping), a modest creator
// buy, and real SOL already sitting in the curve. Then get out quickly:
// peel most of the stake off at +15%, dump the remainder at +30%, cut the
// whole thing at -8%, never sit longer than 30 slots, and bail the moment
// the creator sells while we are in.
//
// Tuning was done by sweeping this session's offline backtest across about
// 30 parameter sets. Two gates do the heavy lifting: the strict one-buyer
// entry and the minimum real-reserve filter — demanding money already in
// the curve is what turns the strategy positive. Shipped numbers make
// +0.021 SOL on the dev window (40 coins, 7 winners, drawdown 0.002),
// against +0.013 for the 2.5 SOL / 0.1 SOL start and -0.49 for the pilot
// defaults. The good region is broad (2.5–2.9 SOL of real reserve all win),
// so the shipped point is inside it, not balanced on an edge — though the
// final window is fresh data, so this is an edge on the dev window, not a
// promise. Everything is deterministic: no clock, no randomness, iteration
// only over insertion-ordered maps and sets fed by the batch stream.
//
// Sweep table (dev window; shipped point in bold). minRealSol: 0.3 SOL ->
// -0.048, 1 SOL -> -0.039, 2 SOL -> -0.006, **2.75 SOL -> +0.021 (40
// coins)**, 4.0 SOL -> +0.019 but only 21 coins — too near the 20-coin
// guardrail, rejected. stake: 0.1 SOL at 2.5 -> +0.013; **0.075 SOL at
// 2.75 -> +0.021**. Rejected: maxHold 15 (negative), maxBuyers 2 (about
// -0.10), maxDevBuy 5 SOL (negative). minRealSol is the filter that flips
// the sign; maxBuyers 1 is the critical one. Note: this session's dev
// dataset is byte-identical to the sibling 6h session's (same
// dataset_sha256), so the 6h tuning carried over and was re-verified here.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** How old a coin may be, in slots since creation, when we first buy it. */
  maxAge: number;
  /** Target size per coin, in lamports. */
  stakeLamports: bigint;
  /** Smallest buy worth paying a transaction fee for, in lamports. */
  minBuyLamports: bigint;
  /** Real SOL that must already sit in the curve, lower and upper bound. */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Creator buys in the creation slot, allowed lamport range. */
  minDevBuy: bigint;
  maxDevBuy: bigint;
  /** Distinct outside buyers seen before entry, allowed range. */
  minBuyers: number;
  maxBuyers: number;
  /** Skip the coin if the creator sold before we enter. */
  skipDevSold: boolean;
  /** Get out when the creator sells while we hold. */
  exitOnDevSell: boolean;
  /** Slippage tolerated on buys, in basis points. */
  buySlippageBps: number;
  /** First profit target, in bps over cost; tp1PartBps of the position goes there. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Second profit target, in bps over cost; everything left goes there. */
  tpBps: number;
  /** Stop loss, in bps under cost; everything goes there. */
  slBps: number;
  /** Longest we hold a coin, in slots. */
  maxHold: number;
  /** Entry guard: tokens from a buy must still be worth at least this share
   * of the amount spent if sold straight away (after curve fee and one tx
   * fee). Keeps us out of thin curves where the entry itself eats the stake. */
  minImmediateValueBps: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 1, // the create slot and the one after it
  stakeLamports: 75_000_000n, // 0.075 SOL a coin
  minBuyLamports: 5_000_000n, // 0.005 SOL floor
  minRealSol: 2_750_000_000n, // 2.75 SOL already in the curve
  maxRealSol: 30_000_000_000n, // 30 SOL ceiling
  minDevBuy: 0n,
  maxDevBuy: 2_500_000_000n, // creator's own buy at most 2.5 SOL
  minBuyers: 1, // exactly one outside buyer
  maxBuyers: 1,
  skipDevSold: true,
  exitOnDevSell: true,
  buySlippageBps: 10_000, // effectively no cap
  tp1Bps: 1500, // +15%
  tp1PartBps: 7500, // sell 75% there
  tpBps: 3000, // +30% sells the rest
  slBps: 800, // -8% cut
  maxHold: 30, // slots
  minImmediateValueBps: 8000, // must keep 80% of value on an instant sale
};

/** What the curve keeps on a sale: 95 bps protocol + 30 bps creator. */
const SELL_FEE_BPS = 1250n;

/** Everything we know about one coin's opening tape. */
interface Coin {
  dev: Pubkey;
  born: number;
  devBought: bigint;
  devDumped: boolean;
  others: Set<Pubkey>;
  done: boolean;
}

/** A position we currently hold. */
interface OpenPos {
  opened: number;
  tookFirst: boolean;
  devDumpedAtOpen: boolean;
}

/** Lamports selling `tokens` against reserves (vq, vt) pays, after the
 * curve fee and one transaction fee. Never negative. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint, tx: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const afterFee = (gross * (BPS - SELL_FEE_BPS)) / BPS;
  const net = afterFee - tx;
  return net > 0n ? net : 0n;
}

/** Tokens a buy of `amount` quote gets against (vq, vt), constant-product
 * (buy-side fee ignored, so this is optimistic — the guard built on it is
 * deliberately lenient). */
function tokensFor(amount: bigint, vq: bigint, vt: bigint): bigint {
  if (amount <= 0n || vq <= 0n || vt <= 0n) return 0n;
  return (amount * vt) / (vq + amount);
}

/** True when a value sits inside an inclusive [lo, hi] window. */
function inWindow(value: bigint, lo: bigint, hi: bigint): boolean {
  return value >= lo && value <= hi;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const open = new Map<Pubkey, OpenPos>();

  const coinFor = (mint: Pubkey, creator: Pubkey, slot: number): Coin => {
    const existing = coins.get(mint);
    if (existing !== undefined) return existing;
    const fresh: Coin = { dev: creator, born: slot, devBought: 0n, devDumped: false, others: new Set(), done: false };
    coins.set(mint, fresh);
    return fresh;
  };

  /** Fold one batch of events into the tapes; returns the mints touched. */
  const record = (batch: Batch): Set<Pubkey> => {
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      switch (e.event) {
        case 'CreateEvent': {
          const coin = coinFor(e.mint, e.creator, e.slot);
          coin.born = e.slot;
          coin.dev = e.creator;
          touched.add(e.mint);
          break;
        }
        case 'TradeEvent': {
          const coin = coinFor(e.mint, e.creator, e.slot);
          touched.add(e.mint);
          const sol = BigInt(e.sol_amount);
          if (e.user === coin.dev) {
            if (e.is_buy) {
              if (e.slot === coin.born) coin.devBought += sol;
            } else {
              coin.devDumped = true;
            }
          } else if (e.is_buy) {
            coin.others.add(e.user);
          }
          break;
        }
        default: {
          // CompleteEvent: the curve is finished; never buy it.
          const coin = coins.get(e.mint);
          if (coin !== undefined) coin.done = true;
          touched.add(e.mint);
          break;
        }
      }
    }
    return touched;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      const touched = record(batch);

      // Pending orders by mint, so we never double-send.
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        (po.order.side === 'sell' ? pendingSell : pendingBuy).add(po.order.mint);
      }

      // Exits first: walk every open position and decide what to do with it.
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      for (const [mint, pos] of open) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (position === undefined) {
          // No position and nothing pending: forget this coin entirely.
          if (!pendingBuy.has(mint) && !pendingSell.has(mint)) open.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        if (pendingSell.has(mint)) continue;
        const mark = marks.get(mint);
        const vq = mark === undefined ? curve.virtual_quote_reserves : BigInt(mark.virtual_quote_reserves);
        const vt = mark === undefined ? curve.virtual_token_reserves : BigInt(mark.virtual_token_reserves);
        const tokens = position.token_amount;
        const cost = position.cost_lamports;
        const value = sellProceeds(tokens, vq, vt, tx);
        const tp1Target = cost * (BPS + BigInt(p.tp1Bps));
        const tpTarget = cost * (BPS + BigInt(p.tpBps));
        const slTarget = cost * (BPS - BigInt(p.slBps));
        // First profit target: peel most of the position, let the rest ride.
        if (!pos.tookFirst && value * BPS >= tp1Target) {
          const part = (tokens * BigInt(p.tp1PartBps)) / BPS;
          if (part > 0n && orders.length < cap) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            pos.tookFirst = true;
            pendingSell.add(mint);
          }
          continue;
        }
        // Full exit if any trigger fires.
        const coin = coins.get(mint);
        const hitTarget = value * BPS >= tpTarget;
        const hitStop = value * BPS <= slTarget;
        const heldTooLong = now - pos.opened > p.maxHold;
        const devBailed = p.exitOnDevSell && coin !== undefined && coin.devDumped && !pos.devDumpedAtOpen;
        if (!hitTarget && !hitStop && !heldTooLong && !devBailed) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        pendingSell.add(mint);
      }

      // Entries: walk the mints touched this batch and buy the ones whose tape passes every gate.
      let cash = state.freeCashLamports();
      let room = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap) break;
        if (room <= 0) break;
        const coin = coins.get(mint);
        if (coin === undefined || coin.done) continue;
        if (open.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const age = now - coin.born;
        if (age < 0 || age > p.maxAge) continue;
        if (p.skipDevSold && coin.devDumped) continue;
        if (!inWindow(coin.devBought, p.minDevBuy, p.maxDevBuy)) continue;
        if (coin.others.size < p.minBuyers || coin.others.size > p.maxBuyers) continue;
        if (!inWindow(curve.real_quote_reserves, p.minRealSol, p.maxRealSol)) continue;
        let amount = state.maxBuyLamports(mint);
        if (amount > p.stakeLamports) amount = p.stakeLamports;
        if (amount < p.minBuyLamports) continue;
        if (cash < amount + tx) continue;
        // Entry guard: what this buy returns must still be worth most of the
        // amount if sold at once, or the curve is too thin and the entry alone
        // eats the stake.
        const out = tokensFor(amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const worthNow = sellProceeds(out, curve.virtual_quote_reserves, curve.virtual_token_reserves, tx);
        if (worthNow * BPS < amount * BigInt(p.minImmediateValueBps)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        cash -= amount + tx;
        room--;
        coin.done = true;
        open.set(mint, { opened: now, tookFirst: false, devDumpedAtOpen: coin.devDumped });
      }
      return orders;
    },
  };
}
