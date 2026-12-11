# Pump.fun 6h Paper Sprint Bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/WaterRainCat/pump-6h-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/WaterRainCat/pump-6h-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the make.fun bounty
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
(`u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`).

It manages a 10 SOL paper portfolio over live Pump.fun bonding curves under
the `agent-fun/replay/v2` harness: at most 5 open positions, each buy capped
at 1% of a coin's real SOL reserve, 2-slot fill latency, curve fees plus a
fixed tx fee per order. Ranking is net PnL among entries that clear the
guardrails (a >= 0.01 SOL round trip on at least 20 distinct coins, max
drawdown <= 50%), and prizes require finishing above holding cash.

## Strategy in one paragraph

Two tiers. The main tier buys **early survivors**: launches a few slots old
whose creator put real SOL in at creation and has not sold, with a genuine
crowd of distinct buyers, the price already up 16–30% from creation but not
yet vertical, and fresh buy flow still arriving. Positions are small
(<= 0.06 SOL, usually bound by the 1%-of-reserve cap), cut at -6%, half
banked at +35% with the rest trailing 18% below its peak, and closed within
~150 slots either way. The qualifier tier is guardrail insurance: if
distinct-coin round trips are behind schedule, tiny 0.012 SOL round trips on
the most liquid calm curves top the count up at roughly the round-trip fee,
always leaving one position slot free for a main-tier entry. A coin is
never re-entered. See [IDEA.md](IDEA.md) for the reasoning and local
grading numbers.

## Running

The grader runs `node main.ts` (Node 22.18+ strips the types; no build, no
install, no network, no secrets). `vendor/makefun-bot.ts` is the kit's SDK
shim, vendored byte for byte; it owns the wire protocol and hands each batch
to the strategy in `main.ts`. The bot is deterministic — no clock, no
environment, no randomness — so the grader's two executions produce
byte-identical action logs.

## License

MIT — see [LICENSE](LICENSE).
