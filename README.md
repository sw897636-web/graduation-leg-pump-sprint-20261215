# Graduation-Leg Pump Sprint Bot

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/sw897636-web/graduation-leg-pump-sprint-20261215/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/sw897636-web/graduation-leg-pump-sprint-20261215/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the make.fun Pump.fun 6H Paper
Trading Sprint. It runs on the house `pumpfun-replay/v2` harness with
10 SOL of paper capital and no network access.

## Strategy

- **Graduation leg, once per coin.** A curve holding 35-60 SOL of real
  reserves is on the last leg before graduation. The bot buys that leg
  only when the climb was bought in size (average buy at least 0.8 SOL
  over the trailing 300 slots), by 10-35 distinct buyers, with the
  creator still holding and no single sell above 2 SOL. A coin is
  bought at most once in the whole run; there is no re-entry.
- **One-batch confirmation.** A qualifying signal must survive one more
  batch with the price still within 3% before the order goes out.
- **Fixed bracket exits.** Strong clips are 0.15 SOL (at most four open
  at once) and exit at +18% take profit, -10% stop loss, or after 450
  slots, whichever comes first.
- **Filler sleeve.** Small 0.013 SOL clips on a wider 25-60 SOL band
  (average buy at least 0.65 SOL) keep the distinct-coin count safely
  above the 20-coin round-trip guardrail on a quiet window.
- **Portfolio brakes.** New buys stop after 0.12 SOL of realized losses
  or when marked equity falls under 9.3 SOL.

Everything is a pure function of the replay batches: no clock, no
randomness, no environment reads, so the two grading executions agree
byte for byte.

## Layout

- `main.ts` - the strategy, written for this bounty.
- `vendor/makefun-bot.ts` - the replay SDK shim from the competition kit.
- `LICENSE` - MIT.

## Local grading

With the competition kit unpacked next to this repository:

```bash
node cli/makefun.mjs grade-local --kit . --bot ../graduation-leg-pump-sprint-20261215 --driver docker --stress 20
```
