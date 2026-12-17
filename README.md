# makefun-u-tidy-panda-57-1115-free-solana-e325f39e

Solana hourly bars trading bot for make.fun competition.

## Competition
[u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/hushmonkey/makefun-u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e/hushmonkey/makefun-u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/hushmonkey/makefun-u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e/hushmonkey/makefun-u-tidy-panda-57-1115-free-solana-e325f39e)

## Strategy
Hybrid MACD-RSI-Bollinger strategy combining:
- MACD(12,26,9) trend filter
- RSI(14) mean reversion entries
- Bollinger Bands (20, 2σ) for confirmation
- Age-based ROI (3% immediate, 2% at 20min, 1.5% at 60min)
- Trailing stop (1% trailing after 1.5% profit)
- Hard stop loss at -20%

## Development
```bash
# Grade locally
node cli/makefun.mjs grade-local --kit . --bot .
```

## License
MIT