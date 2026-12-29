# Meridian Drift strategy

The scored metric is annualized MPPM with risk aversion gamma = 10 over five daily splits.
That metric punishes daily variance and left-tail losses much more than it rewards raw
return. The strategy is built around that fact: small positions, broad ETFs, and no
overnight exposure.

## Rules

| Rule | Value |
| --- | --- |
| Symbols | SPY, QQQ, IWM, DIA, XLK |
| Core sleeve | 1.5% of equity each in SPY, QQQ, IWM from 09:40 ET |
| Momentum sleeve | 6% of equity per symbol |
| Momentum entry | price > session VWAP x 1.0004 and 20-minute return > 0.0002 |
| Momentum exit | price < session VWAP x 0.9998 or 20-minute return < -0.001 |
| No new momentum entries after | 15:40 ET |
| Flatten | 15:50 ET, sell every position |
| Rebalance band | skip changes smaller than 0.4% of equity |
| Maximum invested | 30% of equity (5 symbols x 6%) |
| Order type | market, day, asset class stock |

## Price feed

predicted.gg sends no quotes. The bot reads 1-minute regular-session bars from the public
Yahoo Finance chart endpoint for each symbol and computes:

- `vwap`: volume-weighted average price of today's regular-session bars.
- `ret`: last price divided by the close 20 bars ago, minus one.
- `aboveVwap`: last price divided by VWAP, minus one.

If the feed fails for a symbol, that symbol is skipped for the tick. If every symbol
fails, the bot places no orders and tries again on the next poll (every 120 seconds).

## Order tags

Every order carries `client_order_id = mf1.<commit8>.<n>`. `n` starts from the counter in
`~/.meridian-drift-state.json` and grows by one per order, so a restart never repeats an
id. The bind order in `PREDICTED.json` uses the separate `mf1:<nonce>` form the rules ask
for.

## Local checks

`node test/bot.test.mjs` covers VWAP, features, target sizing, entry and exit rules, full
and partial sells, order tags, and the New York session clock.
