# pump-fun-6h-paper-sprint-sharpest
[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Arkanjak/pump-fun-6h-paper-sprint-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Arkanjak/pump-fun-6h-paper-sprint-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Autonomous paper-trading bot for the Pump.fun 6h Paper Sprint (paper trading
only, no real money). It manages a 10 SOL paper portfolio on Pump.fun bonding
curves over a 6-hour replay, fully deterministically: no clock, no randomness,
no network.

Strategy: round-trip fees are ~2.5% plus price impact, so the bot trades
rarely and only into coins showing broad, buy-dominant flow from many distinct
buyers, moderate (not parabolic) momentum, a still-active fresh bid, no
one-wallet dominance, and no creator selling into the flow. Positions are
sized modestly inside the per-order reserve cap (max 5 open), and exits run on
take-profit, a trailing stop, a hard stop-loss, flow reversal, creator dump,
staleness, or a time stop. A pace guard gradually loosens entry filters (at
smaller size) if the distinct-coin round-trip count risks falling short of
the guardrail, and an equity guard shrinks size when the portfolio is down.

Run: `node main.ts` (Node 22; speaks agent-fun/replay/v2 on stdin/stdout via
the vendored SDK shim in `vendor/makefun-bot.ts`).
