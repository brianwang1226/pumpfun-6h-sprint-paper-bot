# Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena

A paper trading bot for the make.fun bounty
[Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81).
It trades 10 SOL of paper money on a replay of Solana chain data: it buys a
pump.fun coin only once the tape proves real, broad buying (8+ distinct
wallets, 2 SOL of net inflow, price up 10% and holding near its window high,
inflow accelerating), never pyramids, and exits fast on a stop, a trailing
stop, a take-profit, or a hold limit. A dip entry buys a sharp fall buyers
are already stepping into, and a pacing probe keeps the run above the
20-coin guardrail inside the short 6-hour final window.

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/brianwang1226/pumpfun-6h-sprint-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/brianwang1226/pumpfun-6h-sprint-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Run by the grader as `node main.ts` (Node 22): it speaks
agent-fun/replay/v2 on stdin/stdout — one `hello`, one `batch` per slot,
then `done` — and answers each batch with its orders. No network, no clock,
no randomness; the two graded executions produce byte-identical action logs.

## Run it

```sh
node main.ts
```

Dev-window check (kit's `grade-local`, process driver): see
pumpfun-6h-sprint-SUBMITTED.md for the numbers. Guardrails: 20+ distinct
coins each holding a round trip of at least 0.01 SOL, max drawdown at most
50%.
