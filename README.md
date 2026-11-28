# Pump.fun Sharpe Sprint — Steady Momentum Scalper

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/andikusumah78/pump-fun-sharpe-sprint-01/rank.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/andikusumah78/pump-fun-sharpe-sprint-01/reward.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the [Pump.fun Sharpe Sprint](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) on make.fun. It trades paper money on a 6-hour pump.fun forward replay; places go by hourly Sharpe ratio, so steady controlled gains win over one lucky moonshot.

## Strategy

- **Entry:** a fresh coin only after its own tape shows real buying pressure — price up ≥5% over its last 5 trades, at least 60% of recent trades buys, and no more than +60% above its creation price. One small fixed stake (0.05 SOL) per coin, max 5 open positions, one entry per mint.
- **Exit:** take-profit +12%, stop-loss −7%, a trailing stop once up +8% (sell on a −6% pullback from the peak), or a time-out after 4,000 slots — whichever comes first. Exits are measured against the position's own cost basis, fees included.
- **Discipline:** many small, quick round trips (≥0.01 SOL on ≥20 distinct mints) keep hourly returns smooth and drawdown far inside the 50% limit.

## Layout

- `main.ts` — the strategy; runs as `node /bot/main.ts` (Node 22, no build, no dependencies).
- `vendor/makefun-bot.ts` — the agent-fun/replay/v2 shim from the competition kit (vendored, byte-identical).
- `.makefun/owner.json` — claim file naming the payout wallet.

Deterministic: no clock, no environment reads, no randomness — every decision comes from the harness `hello` message and the batches it sends, in slot order.
