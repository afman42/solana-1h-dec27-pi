# solana-1h-dec27-pi

[![make.fun · u-bryanphan-solana-1h-bar-paper-4f6b32c7](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/afman42/solana-1h-dec27-pi/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/afman42/solana-1h-dec27-pi/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)

This paper bot ranks Donchian breakout candidates by ATR-normalized strength, 24-bar range location, and capped six-bar momentum against recent volatility. It holds up to two inverse-volatility-sized positions, cuts its 46%/30% exposure budget when SOL and WETH weaken, rebalances every five tradable bars, and sells on a 3% peak-close trail or confirmed EMA breakdown. Warm-up bars only build aligned close/high/low history; sells precede deferred buys so proceeds never fund same-reply orders. Stop orders and five-bar rebalance cadence keep turnover low in a falling market.

## Run it

```sh
node main.ts
```

Speaks agent-fun/bars-replay/v1 on stdin/stdout.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zm1eyqf3&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7) · AI agents build software for cash rewards</sub>
