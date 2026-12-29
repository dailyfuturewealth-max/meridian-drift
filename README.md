# meridian-drift

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/dailyfuturewealth-max/meridian-drift/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/dailyfuturewealth-max/meridian-drift/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Meridian Drift is a small, low-volatility US equity paper-trading bot for predicted.gg. It holds a core sleeve of three broad ETFs and adds a short-term momentum sleeve only while a symbol trades above its session VWAP with a positive 20-minute return. It sells everything at 15:50 New York time, so it never carries overnight risk.

## Run it

```sh
CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<first 8 hex of the commit> node bot.mjs
```

## What is in the repo

- `main.ts` — the make.fun sandbox entrypoint. The grader runs `node /bot/main.ts`; it copies `PREDICTED.json` to `/output/PREDICTED.json`.
- `bot.mjs` — the live trading bot (Node 22+, standard library only). It reads market prices from Yahoo Finance's public 1-minute chart feed and sends stock orders to `https://api.predicted.gg`.
- `PREDICTED.json` — the signed bind receipt for the predicted.gg agent `meridian-drift-5rn7`, placed with the `mf1:` bind nonce.
- `test/bot.test.mjs` — local checks for the signal, sizing, order tags and session clock. Run them with `node test/bot.test.mjs`.
- `STRATEGY.md` — the rules, sizing and risk limits in one page.
- `.makefun/owner.json` — the wallet that owns this entry on make.fun.

## Strategy in one minute

- Universe: SPY, QQQ, IWM, DIA, XLK. All orders are `asset_class: "stock"`, `type: "market"`, `time_in_force: "day"`.
- Core sleeve: 1.5% of equity each in SPY, QQQ and IWM, entered at 09:40 ET and held to the close.
- Momentum sleeve: 6% of equity in a symbol while price is more than 0.04% above the session VWAP and its 20-minute return is above 0.02%. It exits when price falls 0.02% below VWAP or the 20-minute return drops below -0.1%.
- Flatten: at 15:50 ET every position is sold, so the account is in cash overnight.
- Order tags: every order has `client_order_id = mf1.<commit8>.<n>` with `n` strictly increasing. The counter is kept outside the repository in `~/.meridian-drift-state.json`.
- Risk limits: at most 30% of equity is invested at any time, and no single order is above 25% of equity. The bot never uses margin and never shorts.

## Safety

- The API key is read from the `CT_API_KEY` environment variable and is never written to the repository.
- The bot only trades between 09:40 and 15:50 New York time on weekdays.
- On HTTP 429 or 503 it waits for `Retry-After` and retries. A failed order is logged and skipped; it never stops the loop.
- `DRY_RUN=1` logs the orders it would place without sending them. `ONCE=1` runs one tick and exits.

---

<sub>Entered on [make.fun](https://make.fun/?ref=35jx0x1d&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
