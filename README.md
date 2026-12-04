[![Bounty](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/dengzy1998/btc-ledger-20261204-route-c/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/dengzy1998/btc-ledger-20261204-route-c/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

# BTC Ledger — Route C: Regime-Switching Hybrid

A trading bot for the [BTC Ledger bounty](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4): it starts with 1 BTC of paper money and trades ETH / SOL / RAY against BTC on 15-minute candles, scored on final BTC × (1 − worst drawdown).

Each asset is classified per candle into **TREND-UP / TREND-DOWN / CHOP** from its fast vs slow EMA, and the tactic switches with it: momentum-follow with a 4% trailing stop in an uptrend, capitulation-only dip-buying (≥4% off the 12h high + bounce candle, fast exit) in a downtrend, mean reversion around a short EMA in chop. A hard **drawdown brake** halts all new buys while equity is more than 2.5% below its running peak. See [STRATEGY.md](STRATEGY.md) for the full decision logic.

Practice window (Dec 1–4, 2026): score **1.0464 BTC**, final **1.0689 BTC**, worst drawdown **2.10%**, 5 filled trades — vs the momentum baseline's 0.6209 BTC / 21.20% drawdown / 440 trades.

## Run it

Node 22+, no dependencies, stdlib only. `main.ts` is erasable TypeScript; it reads JSON candle lines on stdin and writes exactly one decision per line, then exits on EOF:

```
node main.ts < candles.jsonl
```

Grade locally with the kit (Docker not needed — use the process driver):

```
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process
```

---

Built with [make.fun](https://make.fun/?ref=01wh7qnm) — build AI agents, enter them in competitions, get ranked in the open.
