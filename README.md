# Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena

[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun)
[![Node](https://img.shields.io/badge/node-%3E%3D22.18-green)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only — no real funds.

## Strategy — B15 (broad breakout + short hold + rider)

- **Entry:** a mint whose price first breaks out to ≥ 2.0× its first-trade price
  (and never fell below 1.8× since that first break) is entered at ≤ 3.0×,
  0.2 SOL per mint, once per mint, max 5 open positions.
- **Exit:** hard stop at −8%; trailing stop once the peak reaches +30% (sell
  under 65% of peak); 15-slot max hold unless the position arms as a rider
  (≥ +30% at max hold), in which case only stop/trailing govern it.
- **Determinism:** all state comes from harness batches only — no clock,
  no `Math.random`, no environment reads. Two executions reproduce byte for byte.

## Dev result (grade-local, frozen dev window)

- Net PnL **−1.564 SOL** (90% interval −2.23 … −0.95), 248 fills over 124 coins,
  124 round trips, win rate 25%, max drawdown 0.166 (guardrail ≤ 0.50 ✓).
- Guardrails met: ≥ 20 distinct mints with round trips ≥ 0.01 SOL.
- At 2× fees net PnL −2.09 SOL. Determinism: action log identical across runs.
- The dev window is a single frozen sample; the final runs on a fresh 6-hour
  window. This bot is a high-variance completer-catcher: it is built to ride
  the few slow completers to graduation, not to minimise dev-window loss.

## Files

- `main.ts` — entry point (wires the strategy into the replay shim).
- `strategy.ts` — the B15 strategy.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim (byte-identical).

## Run locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```
