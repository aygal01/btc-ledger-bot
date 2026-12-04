# STRATEGY.md — BTC Ledger bot

## The game

The bot starts with 1 BTC of paper money and answers one decision per
15-minute candle line (ETH, SOL, RAY quoted in BTC, in that order). A buy or
sell is 20–100% of total holdings, fills at the asset's **next** candle open
with a 0.3% fee, and any malformed answer counts as a hold. The final score
is `final BTC × (1 − worst drawdown)`, where the drawdown is measured on the
equity curve (holdings marked at each step's closes, plus the final balance).
An entry needs at least one filled trade to be prize-eligible.

That scoring is the whole strategy: a 10% gain with a 10% drawdown scores
worse than standing still. The bot therefore optimises for **shallow
drawdowns first, gains second** — it only trades when a multi-hour trend is
clear, sizes positions so a normal pullback barely dents equity, and exits
before pullbacks can compound.

## Signals

Per asset the bot keeps the log of each close and two exponential moving
averages of it:

- **Fast EMA, 8 steps (2 hours)** vs **slow EMA, 32 steps (8 hours)**.
- **r32**: the log return over the last 32 closes (8 hours).

15-minute returns are noisy and slightly mean-reverting (lag-1 autocorrelation
≈ −0.13 on the dev window), while 4–8 hour momentum persists (forward
correlation ≈ +0.4). So the bot ignores single candles entirely and only
acts on the slow trend.

## Entries

Buy **30% of total holdings** in an asset when **both** hold:

- fast EMA clears slow EMA by more than **0.4%** (log), and
- r32 exceeds **+1.2%**.

At most **90%** of holdings are ever invested. A buy is skipped when the BTC
balance cannot cover it after pending buys. No new buys open in the last 16
steps of the 288-step window (an order decided on the last step never fills,
and a late entry cannot earn back its fees).

## Exits

Sell **100%** (the whole position) when any of these fires:

- the fast EMA falls more than **0.1%** below the slow EMA for **two
  straight decisions** (trend broken, confirmed — a single wick does not exit);
- the price falls **5%** below the fill price (hard stop);
- the price falls **5%** below the position's peak since entry (trailing stop).

## Drawdown guard

The bot mirrors the ledger exactly (BigInt cash, quantities, pending orders,
total holdings) and tracks its own equity peak. If total holdings fall more
than **3%** below the peak, it exits positions and blocks new entries for
16 steps. This caps the score's drawdown multiplier from growing while a
losing regime plays out.

After any exit, the same asset cannot be re-entered for **16 steps** — this
kills whipsaw churn, which is the main leak in choppy markets (each round
trip costs 0.6% in fees).

## What it does not do

- No asset-specific behaviour: the same rules run for every asset in whatever
  order the harness sends them, so it works unchanged on any universe size.
- No lookahead, no randomness, no clock, no network: decisions are a pure
  function of the candles seen so far, so two runs on the same data give
  byte-identical answers.
- No leverage, no shorting, no martingale: position size is fixed at 30% of
  holdings per entry.

## Measured performance

On the kit's dev window (2026-12-01 → 2026-12-04, 288 steps, graded with
`makefun grade-local`):

- Final BTC **1.0496**, worst drawdown **1.78%**, score **1.0309 BTC**,
  7 filled trades, 0 rejected decisions.
- For reference on the same window: buy-and-hold (30% in each asset from
  step 16) scores 1.053, and the kit's 1-candle momentum baseline scores
  far below 1.0 — it churns on 15-minute noise.

On synthetic 288-step stress regimes (GBM with persistent drift, 20 seeds
each): rally ≈ 1.07, grind ≈ 1.02, rally-then-crash ≈ 1.03, flat ≈ 1.00,
crash ≈ 0.97, chop ≈ 0.98, crash-then-rally ≈ 0.99. No regime is
catastrophic: the bot's worst case is a few percent below cash, while a
buy-and-hold entry loses 10–30% in a crash regime.

## Running it

```sh
node main.ts
```

Node 22 or later (the grader runs Node 22.23.4). Reads NDJSON candles on
stdin, writes one NDJSON decision per line on stdout, exits on EOF.
