// Sniper bot for the Pump.fun Paper Sprint 12/13 session (agent-fun/replay/v2).
//
// Idea: buy a new coin in the slot right after its creation, but only when the
// opening tape looks organic — exactly one non-creator wallet bought in
// alongside the creator, the creator has not sold, the creator's own buy is
// small, and the curve already holds real SOL (a sign real money committed).
// Then exit fast: take most of the position off at +15%, sell the rest at
// +30%, cut at -8%, and never hold past 30 slots. The creator selling while
// we hold is an instant exit.
//
// The parameters are tuned by sweeping the kit's offline backtest on this
// session's dev window. The two filters that matter most are the strict early
// entry (exactly one other buyer in the first slot) and a minimum real-SOL
// reserve: requiring real money already in the curve selects coins real money
// already chased. Shipped settings earn +0.021 SOL on the dev window (40
// coins, 7 wins, drawdown 0.002), versus +0.013 for the 2.5 SOL / 0.1 SOL
// starting point and -0.49 for the pilot defaults. The good region is wide
// (minRealSol 2.5–2.9 SOL all positive), so the shipped point sits inside it
// rather than on a knife edge — but the final runs on fresh data, so this is
// a positive edge on the dev window, not a guarantee. Deterministic: no clock,
// no randomness; iteration only over insertion-ordered maps and sets fed by
// the batch stream.
//
// Sweep notes (about 30 parameter sets on the dev window; shipped point in
// bold). minRealSol: 0.3 SOL -> -0.048, 1 SOL -> -0.039, 2 SOL -> -0.006,
// **2.75 SOL -> +0.021 (40 coins)**, 4.0 SOL -> +0.019 but only 21 coins —
// too close to the 20-coin guardrail, rejected. stake: 0.1 SOL with
// minRealSol 2.5 -> +0.013; **0.075 SOL with 2.75 -> +0.021**. Rejected:
// maxHold 15 (negative), maxBuyers 2 (about -0.10), maxDevBuy 5 SOL
// (negative). The min-real-SOL filter is what flips the strategy positive;
// maxBuyers: 1 is critical. Note the dev dataset here is byte-identical to
// the sibling 6h session's (same dataset_sha256), so the 6h tuning
// conclusions carried over and were re-verified on this session's kit.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Oldest age (slots since create) at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total. */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: bigint;
  /** Real SOL reserve window at decision time. */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: bigint;
  maxDevBuy: bigint;
  /** Distinct (non-creator) buyers seen before entry: window. */
  minBuyers: number;
  maxBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** First take-profit: sell tp1PartBps of the position once it is worth tp1Bps over its cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Full take-profit: sell the rest once it is worth tpBps over its cost. */
  tpBps: number;
  /** Stop loss: sell everything once it is worth slBps under its cost. */
  slBps: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Entry slippage guard: the tokens a buy would receive must be worth at
   * least this many bps of the amount spent if sold immediately (after the
   * curve fee and one tx fee). Rejects buys into a thin curve where the
   * entry alone would eat most of the stake. */
  minImmediateValueBps: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 1,
  stakeLamports: 75_000_000n,
  minBuyLamports: 5_000_000n,
  minRealSol: 2_750_000_000n,
  maxRealSol: 30_000_000_000n,
  minDevBuy: 0n,
  maxDevBuy: 2_500_000_000n,
  minBuyers: 1,
  maxBuyers: 1,
  skipDevSold: true,
  exitOnDevSell: true,
  buySlippageBps: 10_000,
  tp1Bps: 1500,
  tp1PartBps: 7500,
  tpBps: 3000,
  slBps: 800,
  maxHold: 30,
  minImmediateValueBps: 8000,
};

/** Curve fee kept back on a sell: protocol 95 bps + creator 30 bps = 125 bps. */
const CURVE_FEE_BPS = 1250n;

interface Tape {
  creator: Pubkey;
  createSlot: number;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  bought: boolean;
}

interface Held {
  openedSlot: number;
  tookTp1: boolean;
  devSoldAtOpen: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();

  const tapeOf = (mint: Pubkey, creator: Pubkey, slot: number): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { creator, createSlot: slot, devBuy: 0n, devSold: false, buyers: new Set(), bought: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** What selling `tokens` against (vq, vt) pays after the curve fee and one tx fee, in lamports. */
  const sellValue = (tokens: bigint, vq: bigint, vt: bigint, tx: bigint): bigint => {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const gross = (tokens * vq) / (vt + tokens);
    const net = (gross * (BPS - CURVE_FEE_BPS)) / BPS;
    const v = net - tx;
    return v > 0n ? v : 0n;
  };

  /** Tokens a buy of `amount` quote would receive against (vq, vt), by the
   * constant-product formula (ignoring the buy-side fee, so this is an
   * optimistic estimate — the guard built on it is deliberately lenient). */
  const buyTokens = (amount: bigint, vq: bigint, vt: bigint): bigint => {
    if (amount <= 0n || vq <= 0n || vt <= 0n) return 0n;
    return (amount * vt) / (vq + amount);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      // 1. Fold this batch's events into the tapes.
      const seen = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint, e.creator, e.slot);
          t.createSlot = e.slot;
          t.creator = e.creator;
          seen.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint, e.creator, e.slot);
          seen.add(e.mint);
          const sol = BigInt(e.sol_amount);
          const isDev = e.user === t.creator;
          if (isDev) {
            if (e.is_buy) {
              if (e.slot === t.createSlot) t.devBuy += sol;
            } else {
              t.devSold = true;
            }
          } else if (e.is_buy) {
            t.buyers.add(e.user);
          }
        } else {
          // CompleteEvent: the curve is done; never buy it.
          const t = tapes.get(e.mint);
          if (t !== undefined) t.bought = true;
          seen.add(e.mint);
        }
      }

      // 2. Pending orders by mint, so we never double-send.
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
        else pendingBuy.add(po.order.mint);
      }

      // 3. Exits first.
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingBuy.has(mint) && !pendingSell.has(mint)) held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        if (pendingSell.has(mint)) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const tokens = pos.token_amount;
        const cost = pos.cost_lamports;
        const value = sellValue(tokens, vq, vt, tx);
        // First take-profit: sell most of the position, let the rest ride.
        if (!h.tookTp1 && value * BPS >= cost * (BPS + BigInt(p.tp1Bps))) {
          const part = (tokens * BigInt(p.tp1PartBps)) / BPS;
          if (part > 0n && orders.length < cap) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tookTp1 = true;
            pendingSell.add(mint);
          }
          continue;
        }
        let exit = false;
        if (value * BPS >= cost * (BPS + BigInt(p.tpBps))) exit = true;
        else if (value * BPS <= cost * (BPS - BigInt(p.slBps))) exit = true;
        else if (now - h.openedSlot > p.maxHold) exit = true;
        else {
          const t = tapes.get(mint);
          if (p.exitOnDevSell && t !== undefined && t.devSold && !h.devSoldAtOpen) exit = true;
        }
        if (!exit) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        pendingSell.add(mint);
      }

      // 4. Entries.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of seen) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const t = tapes.get(mint);
        if (t === undefined || t.bought) continue;
        if (held.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const age = now - t.createSlot;
        if (age < 0 || age > p.maxAge) continue;
        if (p.skipDevSold && t.devSold) continue;
        if (t.devBuy < p.minDevBuy || t.devBuy > p.maxDevBuy) continue;
        const nBuyers = t.buyers.size;
        if (nBuyers < p.minBuyers || nBuyers > p.maxBuyers) continue;
        const rq = curve.real_quote_reserves;
        if (rq < p.minRealSol || rq > p.maxRealSol) continue;
        let amount = state.maxBuyLamports(mint);
        if (amount > p.stakeLamports) amount = p.stakeLamports;
        if (amount < p.minBuyLamports) continue;
        if (free < amount + tx) continue;
        // Entry slippage guard: the tokens this buy would receive must still
        // be worth most of the amount if sold immediately, or the curve is
        // too thin and the entry alone eats the stake.
        const tokensOut = buyTokens(amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const immediateValue = sellValue(tokensOut, curve.virtual_quote_reserves, curve.virtual_token_reserves, tx);
        if (immediateValue * BPS < amount * BigInt(p.minImmediateValueBps)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        slotsLeft--;
        t.bought = true;
        held.set(mint, { openedSlot: now, tookTp1: false, devSoldAtOpen: t.devSold });
      }
      return orders;
    },
  };
}
