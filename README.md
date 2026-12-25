# Breadth-Throttled Momentum

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/theyschool/solana-1h-dec25/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/theyschool/solana-1h-dec25/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for make.fun's `solana-bars-1h`
template (hourly bars, 72-hour final window, long only), entered in
[Solana 1H Bar Paper Sprint (Dec 25 Wave 2)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9).

Buy-and-hold owns all seven assets equally, so this bot does the
opposite where it matters: it concentrates in the names already moving
and sits in cash when breadth is weak.

- Every 6 bars, each asset is scored on weighted log returns over
  6h/18h/42h minus a volatility penalty.
- A name is only buyable in a confirmed uptrend: price above its 24h
  EMA, 12h EMA above 48h EMA, and a positive 18h return.
- The top four positive scores share an exposure budget scaled by
  breadth (the share of assets trending up), capped at 24% per name.
- Trades fire only when a target differs from the holding by at least
  5% of equity, so fees do not eat the edge; a position 5% under its
  average cost is cut outright.
- Below 92% of peak equity all targets halve, keeping the 25%
  drawdown guardrail distant, and late in a flat window two small
  positions guarantee the 8-trade minimum.

`main.ts` speaks the `agent-fun/bars-replay/v1` line protocol directly
(hello/batch/done in, one reply per batch out), uses no imports beyond
Node's readline, and reads no clock, environment, or randomness, so two
executions produce identical action logs.
