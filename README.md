# Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/setdji1/pump-fun-6h-paper-sprint-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/setdji1/pump-fun-6h-paper-sprint-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper trading bot for live Pump.fun tokens, built for
[make.fun's Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins bounty](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3).
It manages a paper portfolio of 10 SOL across Pump.fun bonding curves in the
`agent-fun/replay/v2` harness and is ranked by net PnL.

## Strategy

**Sharp Sniper** — two entry lanes, one disciplined exit:

- **Launch sniper lane.** Every coin is watched from its `CreateEvent`. In its
  first few slots the bot reads the opening tape: how big the creator's own buy
  was, how many other wallets piled in (a launch bundled by many wallets is
  usually the creator's cluster waiting to dump), whether the creator has
  already sold, and how much real SOL the curve holds. Only launches that pass
  the rug filter are bought (0.1 SOL each).
- **Dip lane.** Mature curves that pulled back 30–45% from a recent high and
  are being bought again (last trade a buy, buyers still present) are bought
  small (0.05 SOL).
- **Exits.** Every position exits whole on the first of: +10% take-profit,
  −15% stop-loss, a trailing stop, a creator sell, or a 6-slot time limit.
- **Guardrail probes.** Tiny 0.01 SOL probe round trips keep the run above the
  minimum bar (round trips of ≥ 0.01 SOL on ≥ 20 coins) when fills or coins lag
  the pace.

Deterministic by construction: no clock, no randomness, no I/O. See
[STRATEGY.md](STRATEGY.md) for the full notes.

## Local results (dev window)

`grade-local` on the kit's dev window (official grader, process driver):

- Net PnL **−0.296 SOL** (return −2.96%)
- 682 fills over 278 coins, 341 round trips, win rate 14.7%
- Max drawdown 3.3% (guardrail: ≤ 50%)
- Guardrails met; L1 regrade reproduced byte for byte

## Layout

- `main.ts` — entrypoint (the grader runs `node /bot/main.ts`)
- `strategy.ts` — the bot: tape building, both entry lanes, exits, probes
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte
- `tools/` — offline backtest / sweep harness (local engine port from the kit)

## Run locally

```sh
node tools/backtest.ts <kit dir>                # dev-window backtest
node tools/backtest.ts <kit dir> '{"takeProfit":0.15}'  # with overrides
```

## License

MIT — see [LICENSE](LICENSE).
