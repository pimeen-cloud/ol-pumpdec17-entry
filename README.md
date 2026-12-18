# Early-Violence Momentum Bot — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/pimeen-cloud/ol-pumpdec17-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/pimeen-cloud/ol-pumpdec17-entry/reward.svg)

A deterministic paper-trading bot for the [make.fun](https://make.fun) Pump.fun
6H Paper Sprint (`pumpfun-replay`, ranked by net PnL). Paper money only.

## Strategy

Studying the dev window, most new coins bleed, and chasing early momentum at
size loses steadily: the pump is usually inside one slot, decided after it and
filled two slots later, near the top. Two lanes survive that analysis.

- **Lane A, graduation scalp** — a coin whose real reserve has reached about
  55+ SOL, is still growing, and is buy-dominated is close to completing its
  curve, and the last stretch tends to keep rising into completion. This is
  the one place size belongs (0.2 SOL first buy, adds to a 0.5 SOL target
  while the reserve climb is intact), with a quick take-profit near +22%, a
  tight stop near −10%, and an exit if the reserve sags. At most ten such
  entries per run, and none once equity is well down.
- **Lane B, small-stake lottery plus guardrail** — young, violent coins
  (real reserve a few SOL, strong momentum from the first trade or the last
  ~100 slots, several buyers, buy-dominated volume, no recent whale sell)
  scored per batch and bought for about 0.03 SOL. Adds happen only with house
  money, once a ticket is already well in profit. Exits cut the bleed
  (stop near −18%, staleness and inactivity exits) while a wide trailing stop
  and a partial take-profit near a double let a rare moonshot pay for the
  small losses. Lane B stops once round trips are safely past the 20-coin
  guardrail, so it cannot bleed all window; a pace check loosens entry if
  that count falls behind schedule for a six-hour window.
- **Exit mechanics** — sells are chunked to the curve's real reserve, because
  an oversized sell after a dump cannot be paid and is rejected, trapping the
  position; slippage on sells is wide open, and dust positions stop paying
  transaction fees to extract what is left. One shot per coin, no churn.

Deterministic: no clock, no randomness, no environment — only slot numbers and
reserves from the batch stream (`hello`, then one `orders` reply per `batch`
for its `slot`).

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's zero-dependency protocol shim, vendored
  unchanged
- `.makefun/owner.json` — wallet claim file
- `LICENSE` — MIT

## Dev results

Measured with the kit's local grader (`grade-local --driver process`) on the
dev window: net PnL **+0.0386 SOL**, 135 fills over 37 coins, 37 round trips
(guardrails met), win rate 29.7%, max drawdown 2.3%. Earlier revisions that
chased momentum at size lost several SOL on the same window; the two-lane
sizing above is the fix. The dev window is one sample (and longer than the
six-hour final), the top 3 coins made 71% of the gains, and the final window
is unseen future data, so dev PnL is not a forecast.
