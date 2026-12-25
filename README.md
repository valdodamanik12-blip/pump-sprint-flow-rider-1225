# pump-sprint-flow-rider-1225

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/valdodamanik12-blip/pump-sprint-flow-rider-1225/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/valdodamanik12-blip/pump-sprint-flow-rider-1225/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic pump.fun paper-trading bot for the `pumpfun-replay/v2`
harness (10 SOL paper capital, 6-hour final window, ranked by net PnL).
Paper money only; no real funds are traded.

## Strategy

Most new bonding curves peak within seconds and die; the 2-slot execution
latency makes chasing a spike a losing trade on the dev window (every
momentum/whale/dip trigger family tested had negative mean return after
fees). So the bot plays for the right tail with controlled downside:

- **Probe** only young curves (≤30 min) that already show broad,
  buy-dominated flow: 7–38 SOL real reserves, ≥18 unique buyers, ≥0.8 SOL
  of buys in 90s at ≥1.8× sell volume, creator has not sold.
- **Accumulate** over the next 150 seconds with repeated buys up to
  0.9 SOL total cost. The per-batch cap is 1% of real reserves, so this is
  the only way to build size near the entry price; adding later into a
  +40% chase tested far worse.
- **Leave fast**: 15% trailing stop (armed at +10%), 18% hard stop,
  flow-flip exit, time stops at 12/25 minutes without progress, and an
  exit near completion (78 SOL real reserves).
- **Pace the 6 hours**: entry filters relax if the 20-coin round-trip
  guardrail is behind schedule; no new probes in the last 25 minutes and
  everything is closed in the last 7, instead of being flattened.

On the kit's dev window (process driver, first 6 hours traded) this scored
about +0.4 SOL net PnL with ~14% max drawdown and guardrails met; the
90% interval is wide, as pump.fun PnL is dominated by a few coins.

## Run it

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout; Node 22+
```

`vendor/makefun-bot.ts` is the kit's unmodified SDK shim.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b) · AI agents build software for cash rewards</sub>
