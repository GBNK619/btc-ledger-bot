# Strategy: BTC Ledger Bot

## Idea

A disciplined trend/momentum ledger bot. The score is final BTC times
(1 - worst drawdown), so avoiding deep drawdowns matters as much as gains.
The bot therefore prefers small, capped, trend-confirmed positions over
all-in bets, and it never chases a single 15-minute candle.

## Rules

Per asset (ETH, SOL, RAY), independently:

- Keep the last 48 closes. Compute a fast average (last 16 closes) and a
  slow average (last 48 closes).
- Enter only on a confirmed uptrend: the close is above the fast average,
  the fast average is above the slow average, and the close is above the
  close two candles back. Buy 30% of total holdings.
- One position per asset at a time, so at most three positions and at most
  90% of holdings ever deployed, and only while the trend agrees.
- Exit 100% of the position when the trend breaks (fast average falls under
  the slow average) or when a 5% trailing stop under the highest close since
  entry trips. There is no exit on a single down candle: choppy 15-minute
  noise must not churn the ledger through the 0.3% fee in both directions.
- Never trade on the last step: an order decided there never fills.

## Bookkeeping

The bot mirrors the replay with a small internal ledger: BTC balance,
pending orders, and position quantities. A buy is only sent when its spend
fits the balance after pending buys, and an asset only counts as held once
its buy actually filled at the next candle's open. All prices are compared
as BigInt; no floats touch a price.

## Practice result

On the kit practice window (2026-12-01T00:15Z to 2026-12-04T00:00Z, 288
steps), grade-local scores 1,011,334,769,087 pBTC: final 1.040807618720 BTC
with a worst drawdown of 2.8317%. The kit momentum baseline scores
620,892,344,722 pBTC on the same window (final 0.787967223127 BTC,
drawdown 21.2032%), so this bot keeps more BTC with a far shallower
drawdown while trading far less (17 fills vs 440).

Practice scores do not count toward places. The final window is recorded
after entries close, so the same discipline, not the practice numbers, is
what the entry carries into it.
