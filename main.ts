// Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena — B15 bot.
// Entry point: wires the B15 strategy into the make.fun replay shim.
import { runBot } from './vendor/makefun-bot.ts';
import { createB15Bot } from './strategy.ts';

await runBot({
  ...createB15Bot(),
  onDone(state, done) {
    console.error(`B15 done: ${done.reason} cash=${state.cash} positions=${state.positions.size}`);
  },
});
