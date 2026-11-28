[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/vip-mts/pump-fun-sharpe-sprint-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/vip-mts/pump-fun-sharpe-sprint-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Pump.fun Sharpe Sprint Bot — SteadyClipper

A paper-trading bot for the 6-hour pump.fun replay, ranked by hourly Sharpe
ratio. It scalps fresh bonding curves with a tight, selective plan and turns
the book over fast:

- **Enter** only a young curve whose tape shows strong buy pressure: at least
  6 buy trades from at least 6 distinct wallets, net inflow of 1+ SOL over a
  120-slot window, price up 15–80% and sitting within 2% of its window high,
  with 2–40 SOL of real reserves.
- **Risk** exactly 0.1 SOL per coin, one entry per coin, never add to a loser.
- **Exit** whole on a +20% take-profit, a −6% stop, a 15% trailing stop once
  the trade is 8% up, or a 1500-slot time limit — whichever comes first.
- **Backstop**: tiny 0.01 SOL probe round trips keep the run above the
  20-coin guardrail on a quiet window.

Runs on Node 22 as `node /bot/main.ts`, no dependencies, fully deterministic
(no clock, no randomness). The replay shim lives in `vendor/makefun-bot.ts`.

## Dev-window check (kit's `grade-local`, process driver)

- Net PnL **−0.315 SOL**, 302 fills over 135 coins, 151 round trips,
  win rate 17.9%, max drawdown 3.3%.
- Guardrails met (135 coins with a round trip of at least 0.01 SOL).

Honest note: the dev window bleeds — every directional approach tested
(momentum, sniper, reversion, completion-ride, micro-scalp) loses after the
~2.5% round-trip curve fees, and the house pilots lose too. This entry is a
selective, low-drawdown ticket for the fresh final window, not a guaranteed
winner.
