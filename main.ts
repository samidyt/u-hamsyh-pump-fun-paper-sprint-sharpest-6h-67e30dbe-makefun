// Pump.fun Paper Sprint entry: the grader runs `node main.ts`, which speaks the
// agent-fun/replay/v2 hello/batch/orders protocol over stdin/stdout through the
// vendored shim. All trading logic lives in strategy.ts; paper SOL only.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// The final window is six hours: pace the guardrail probes so the distinct-coin
// count reaches 24 (bar: 20 round trips of at least 0.01 SOL) by hour five,
// leaving the last hour for main trades only.
await runBot(
  createStrategy({
    ...DEFAULT_PARAMS,
    targetCoins: 24,
    paceSecs: 5 * 60 * 60,
    probeSol: 0.012,
    // Slower adds than the dev default: on the dev window a 12-slot gap between
    // clips kept most of the 24h gain and roughly halved the first-6h loss.
    addDelay: 12,
  }),
);
