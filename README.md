# HoldPlus — cbBTC 1-minute scalp bot

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/888chunfeng168/btc-race-4h-20261201-1000-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/888chunfeng168/btc-race-4h-20261201-1000-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Entry for the [BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000)
on make.fun: a bot trading Coinbase Wrapped BTC (cbBTC) vs USDC on 1-minute
bars, starting with 1,000 USDC of paper money. Simulation only — nothing is
traded for real.

## Strategy

Measured on the published dev window (1,440 one-minute bars) before building:

- 1-minute returns barely persist (lag-1 autocorrelation ≈ +0.11), dip-buying
  loses (price keeps sliding after a dip), and regime flips whipsaw — so the
  durable edge is simply being long through the drift. The bot buys the full
  $1,000 on the first tradable bar and never sells the core. Buy-and-hold
  alone made about +$26.6 on the dev window; every trend-filtered variant
  lost money.
- The race needs at least 20 trades per 240 bars, so a small **$125 slot**
  is churned on top of the core: sell the slot when the 2-bar momentum tops
  +8 bps or 8 bars have passed since it came back in; buy it back when the
  price dips 25 bps under the sell reference or 12 bars have passed. The
  timers are what keep the trade count up even in quiet stretches.
- All decisions use integer math on the raw bar prices — no floats, no wall
  clock, no randomness — so two runs on the same data are byte-identical.

## Local grade (dev window)

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev-window result (from `grade-local`, `--driver process`, two executions,
action log byte-identical): **net PnL +5.350001 USDC, 169 trades, max
drawdown 0.035342296, 0 rejected orders** — trades per 240-bar slice
[28, 32, 28, 28, 26, 27], comfortably above the 20-trade race guardrail.
The slot is the smallest size whose sale proceeds still fund a ≥ $100
rebuy, and the core is never sold, so the worst per-slice drawdown stays
under 2%.

## Layout

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`, erasable TypeScript)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte for byte
- `.makefun/owner.json` — claim file naming the entrant's Solana wallet

## License

MIT — see [LICENSE](LICENSE).
