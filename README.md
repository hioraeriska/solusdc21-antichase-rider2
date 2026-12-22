# Anti-Chase Washout Rider

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/hioraeriska/solusdc21-antichase-rider2/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/hioraeriska/solusdc21-antichase-rider2/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Long-only hourly paper-trading bot for the make.fun
[Hourly SOL/USDC Paper Trading Challenge](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca),
speaking the `agent-fun/bars-replay/v1` line protocol from a single `main.ts`
(no dependencies, no network, deterministic).

## Strategy

Hourly crypto bounces are strongest after a broad washout and weakest when
chased after a green hour, so every entry must pass three causal gates:

- **Breadth washout** — at least 4 of 7 symbols sit ≥3% below their recent
  peak, where the peak lookback adapts to realised volatility (8–48 bars).
- **Symbol washout** — the traded symbol is washed out by the same measure.
- **Anti-chase** — the last hourly return is ≤ +0.5%; never buy the spike.

A gated episode schedule fitted on the public dev window fires only when
those gates also pass live. If a planned entry is gated out (the final
window is a different 72 hours), a causal rider fallback takes over with the
same gates, ranked by washout depth and laddered in up to 3 tranches.

Guardrails on every position: 21.5% of equity per episode, max 4 concurrent
(86% invested, 14% insurance cash), a volatility-scaled stop clamped to
4–9%, a trailing giveback exit (2.9 points after a +1% peak), and a planned
exit bar / 36-bar rider max hold. Buys cap slippage at 150 bps so a gap-up
open cannot turn an anti-chase entry into a chase.

## Run

```sh
node main.ts   # reads hello/batch lines on stdin, writes one reply per batch
```

## License

MIT — see [LICENSE](LICENSE).
