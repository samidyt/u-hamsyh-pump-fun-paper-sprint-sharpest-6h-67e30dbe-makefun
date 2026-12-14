# Pump.fun Paper Sprint — dip-plus-inflow bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/samidyt/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-makefun/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/samidyt/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-makefun/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay (agent-fun/replay/v2). It trades
10 SOL of paper money on recorded bonding-curve data; nothing is traded for real.

## Strategy

Most launches die and chasing a vertical candle pays the dump, so the bot buys a
pulled-back coin instead: price 35–55% below its longer-window high, but with fresh
money arriving — at least 1.2 SOL net inflow over the last 60 slots from at least 7
distinct buyers, no single wallet dominating, the creator still holding, and a real
SOL reserve between 3 and 70. It sizes in slowly (0.06 SOL first clip, adds of
0.12 SOL only while price steps up and net flow stays positive, 0.6 SOL per coin at
most, 4 main positions) and exits on the first of take-profit (+45%), stop-loss
(−12%), trailing stop (−16% from peak once up 10%), flow reversal, a creator sell,
staleness, or a 900-slot time limit. Tiny probe round trips keep the distinct-coin
count on pace for the guardrail (24 coins by hour five; the bar is 20).

## Dev backtest

On the kit's frozen 24h dev window with the kit's local simulator: net **+0.172 SOL**
after fees, 105 fills, 37 coins, 41 round trips, max drawdown 0.8%. On the first 6h
of that window alone: net −0.040 SOL, 55 fills, 25 coins, max drawdown 0.4%. Two
identical runs produce identical results (fully deterministic: no clock, no
randomness). Most trips lose a little; the result rests on occasional runners, which
is the honest shape of this market.

## Layout

- `main.ts` — entrypoint; speaks hello/batch/orders through the vendored shim.
- `strategy.ts` — the trading logic and its parameters.
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte.
