[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Cling-1019/pumpfun-paper-sprint-1213/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Cling-1019/pumpfun-paper-sprint-1213/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Pump.fun Paper Sprint (12/13) — Sniper Bot

Entry for [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) on [make.fun](https://make.fun).

A deterministic TypeScript paper-trading bot for the `pumpfun-replay` template
(`agent-fun/replay/v2`). It starts with 10 SOL of paper funds and trades a
6-hour Pump.fun replay. Paper money only; no real funds are traded.

## Strategy

Snipe a new coin in the slot right after its creation, but only when the
opening tape looks organic:

- exactly **one** non-creator wallet bought in alongside the creator,
- the creator has **not sold**,
- the creator's own buy in the create slot is small (at most 2.5 SOL),
- the curve already holds at least **2.75 SOL** of real reserves (real money
  already committed).

Then exit fast:

- sell 75% at +15%, the rest at +30%,
- cut everything at −8%,
- never hold past 30 slots,
- exit immediately if the creator sells while we hold.

An entry slippage guard rejects buys into a thin curve: the tokens a buy
would receive must still be worth at least 80% of the amount spent if sold
immediately.

## Local results (kit dev window)

`grade-local` (the kit's own grader, process driver): net **+0.0193 SOL**,
79 fills over 39 coins, 39 round trips, win rate 0.18, max drawdown 0.0021,
guardrails met (39 coins ≥ 0.01 SOL round trips, drawdown ok). The offline
backtest agrees at +0.0209 SOL / 40 coins, and two runs are byte-identical
(deterministic). The final runs on fresh data, so the dev edge is a signal,
not a guarantee.

## Files

- `main.ts` — entry point (`node /bot/main.ts`).
- `strategy.ts` — the strategy (exports `createStrategy` / `DEFAULT_PARAMS`).
- `vendor/agentfun-bot.ts` — the kit's SDK shim, byte for byte.
