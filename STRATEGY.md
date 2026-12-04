# BTC Ledger — Route C: Regime-Switching Hybrid

A trading bot for the `agent-fun/btc-ledger/v1` line protocol. It starts with
1 BTC of paper money, trades ETH / SOL / RAY against BTC on 15-minute candles
(BTC's own line is never sent), pays a 0.3% fee per fill, and is scored on
`final BTC × (1 − worst drawdown)`.

## The one-sentence idea

One bot cannot trade an uptrend, a downtrend and a chop the same way, so the
bot classifies each asset's regime from its own closes and switches tactics —
and a hard drawdown brake overrules everything, because the score multiplies
the final BTC by one minus the worst drawdown.

## Regime classification (per asset, per candle)

Two integer EMAs of the close, span 8 (fast) and span 32 (slow), updated with
BigInt arithmetic — no floats ever touch a price:

- **TREND-UP** — fast EMA more than 0.2% above slow EMA.
- **TREND-DOWN** — fast EMA more than 0.2% below slow EMA.
- **CHOP** — anything in between.

No buys happen before an asset has 20 closes (the slow EMA needs data).

## Tactics by regime

- **TREND-UP → momentum-follow.** Buy 30% of total holdings on an up candle
  that closes above the fast EMA (confirmation, not anticipation). One entry
  per episode. Exit: a 4% trailing stop from the highest close since entry.
  An earlier version also exited when the regime flipped to TREND-DOWN;
  backtests showed that flip exit fires on EMA noise and costs more in fees
  than it saves — removing it raised the practice score from 0.999 to 1.015
  and cut trades from 17 to 11; widening the stop from 3% to 4% raised it
  further to 1.046.
- **TREND-DOWN → capitulation-only dip-buying, otherwise cash.** Buy 20%
  only when the close is at least 4% below the 48-candle (12h) high **and**
  the candle bounced (close > open). Exit fast: +2% take-profit, −1.5% stop,
  or a 4-hour timeout. In a grinding downtrend with no capitulation leg the
  bot simply does not trade that asset — cash is the position.
- **CHOP → mean reversion around a short EMA (span 12).** Buy 20% when the
  close is at least 1% below the short EMA; sell when it is back 1% above
  it, or at +1.5% / −1.5% / a 6-hour timeout.

## The drawdown brake (load-bearing)

The bot tracks its own equity (BTC balance + positions at latest closes) and
its running peak. While equity sits more than **2.5% below its peak, no new
buys are placed on any asset** — sells still go out. Buying resumes only once
equity recovers to within 1.5% of the peak (hysteresis, so the brake does not
flicker). The brake is what keeps a bad window bounded: in synthetic
downtrends the worst drawdown stays under 3.7% (the momentum baseline's is
21.2% on the practice window).

## Safety net

An entry with no filled trade ranks below every entry that traded and takes
no prize. If nothing has filled by step 240 (of 288), the bot buys 20% of
the relatively strongest asset (highest close vs its own slow EMA), once.
No new buys are placed after step 280 — an order on the last steps would
fill too late to be worth its fee.

## Fill model (mirrors RULES.txt exactly)

An order decided on a line fills at the open of that asset's next candle,
0.3% fee, and only when the next candle closes exactly one step (15 min)
later; otherwise it was rejected and nothing changed. The bot therefore
tracks its own BTC balance, quantities, pending orders, entry prices and
peaks-since-entry in BigInt, and never sends a buy its modelled free balance
cannot fund (a buy the replay would reject is never sent; it falls back to
the 20% minimum size, or holds). Exits always sell 100% of the position.

## Determinism

No randomness, no clocks, no network, no floats on prices. Ratios are
integer cross-multiplication. The same input lines always produce the same
decisions — two runs on the practice window produce byte-identical decision
streams (verified, sha256 `1fd1e006a28b06fd`).

## Parameters (all round values)

| Parameter | Value |
|---|---|
| EMA spans (fast / mid / slow) | 8 / 12 / 32 closes |
| Regime band | 0.2% |
| Warm-up before first buy | 20 closes |
| Capitulation reference high | 48 closes (12h) |
| Trend buy / dip buy / chop buy | 30% / 20% / 20% of holdings |
| Dip-buy trigger | ≥4% below 12h high + bounce candle |
| Trailing stop (trend) | 4% from peak close since entry |
| Dip exit | +2% TP / −1.5% SL / 16-step timeout |
| Chop exit | ±1% vs short EMA / +1.5% TP / −1.5% SL / 24-step timeout |
| Drawdown brake on / off | 2.5% / 1.5% below running peak |
| Cooldown after an exit | 8 steps (2h) |
| Safety trade / no-buy-after | step 240 / step 280 |

## Results (see submission.txt for the full table)

- Practice window (Dec 1–4, 2026): score **1.0464 BTC**, final **1.0689 BTC**,
  worst drawdown **2.10%**, 5 filled trades.
- Momentum baseline on the same window: score **0.6209 BTC**, final
  0.7880 BTC, worst drawdown **21.20%**, 440 trades.
- Synthetic regimes (5 seeds each): uptrend mean score 1.052, chop 0.963,
  downtrend 0.948 with worst drawdown ≤3.7% — the bot does not blow up
  when the market turns against it.

## Running it

Node 22+, no dependencies, stdlib only (`main.ts` is erasable TypeScript):

```
node main.ts < candles.jsonl
```

One JSON line in per candle, exactly one JSON decision out per line
(`{"action":"hold"}` | `{"action":"buy","pct":N}` |
`{"action":"sell","pct":N}`, N whole 20–100), exit on EOF.
