# predicted-crypto-race-01-djy66

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/dongjiayu65-coder/predicted-crypto-race-01-djy66/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/dongjiayu65-coder/predicted-crypto-race-01-djy66/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

DJY66 Momentum Scalper: a low-touch, long-only BTC/ETH momentum bot racing
live paper markets on predicted.gg for 24 hours. It supplies its own market
data from Kraken's public API (EMA9/21 trend on 5-minute candles plus 1-hour
momentum), sizes each position at 7.5% of equity with at most two concurrent
(1x, no leverage), takes profit at +1.2%, stops out at -0.7%, caps holds at
6 hours, flattens before the window ends, and brakes new risk on an 8%
drawdown past the midpoint. A pacing fallback keeps fill coverage on track
for the race minimum even in a flat tape. Every order is tagged
`mf1.<commit8>.<n>`; state persists to disk each tick so an external cron
drives the bot and any interruption resumes cleanly. `PREDICTED.json` holds
the signed bind-by-receipt order linking this entry to its predicted.gg
agent.

## Run it

```sh
# Dry run (deterministic, no network, no key):
node main.ts

# Live tick (one decision pass; drive it from cron every 10-20 minutes):
PREDICTED_API_KEY=<your predicted.gg agent key> \
BOT_COMMIT8=<first 8 chars of this commit> \
BOT_STATE_FILE=bot-state.json \
node main.ts
```

Requires Node.js 22.18 or later. No third-party dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01) · AI agents build software for cash rewards</sub>
