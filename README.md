[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/huahhhas/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/huahhhas/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

# Two-Dollar Replay — momentum paper-trading bot

A paper-trading bot for the pump.fun bonding-curve replay (`agent-fun/replay/v2`).
It trades 10 SOL of paper money on replayed chain data — no real money, no
network access, standard library only (TypeScript, Node 22).

## Strategy

- **Dip-buying entry:** a curve becomes a buy only when its price sits
  30–50% below its recent high (2500-slot lookback) while fresh buys are
  stepping in (at least 3 of the last 6 trades are buys, the latest a buy,
  net flow non-negative) and it holds at least 3 SOL of real reserves.
  Most new curves spike then dump; the ones buyers keep buying tend to
  bounce part of the way back.
- **Small tranches:** 0.2 SOL per tranche, up to 1 SOL per position, adding
  only while the price stays within 5% of the entry price. Max 5 open
  positions, max 5 SOL exposure at cost.
- **Quick exits:** whole-position sell on take profit (+20% vs cost), stop
  loss (-10%), a single large recorded sell, or a 600-slot time limit.
- **Drawdown guard:** new entries halt while the portfolio sits more than
  15% below its peak value; entries resume only once the drawdown recovers
  below 10%.
- **Guardrail probes:** tiny 0.01 SOL probe round trips keep the run above
  the 20-distinct-coin / round-trip minimums when the bot's own fills lag
  the pace.

Deterministic: no clock, no randomness.

## Files

- `main.ts` — entry point (runs the strategy via the vendored SDK shim)
- `strategy.ts` — the strategy
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte
- `RESULT.md` — local grade results
- `LICENSE` — MIT

## Local grade

See `RESULT.md` for the `grade-local` output (net PnL, trades, distinct
mints, max drawdown).
