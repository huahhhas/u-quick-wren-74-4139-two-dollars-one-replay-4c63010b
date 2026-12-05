// Two-Dollar Replay: a momentum paper-trading bot for the pump.fun replay
// (agent-fun/replay/v2). Strategy in strategy.ts; SDK shim vendored beside it.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
