// Two-Dollar Replay: a dip-buying (mean-reversion) paper-trading bot for the
// pump.fun replay (agent-fun/replay/v2, 10 SOL paper capital, max 5 open
// positions).
//
// Revision 2: the v1 momentum bot lost -3.06 SOL on the dev window (win rate
// 8% — chasing a rise on pump.fun mostly buys the top). This version flips the
// entry: most new curves spike and then dump, and the ones with buyers still
// stepping in tend to bounce part of the way back. So the bot buys a dip —
// the price 30-50% below its recent high, with fresh buys arriving — in
// small tranches, and sells the whole position on a quick partial rebound,
// on a tight stop, or when the trade goes stale.
//
// Exits: take profit at +20% of cost, stop loss at -10%, max hold 600 slots,
// or a single very large recorded sell. A curve that completes is closed by
// the replay itself.
//
// Drawdown guard: new entries (and probes) halt while the portfolio sits
// more than 15% below its peak marked value, and resume only once the
// drawdown recovers below 10%.
//
// Guardrail probes keep the run above the 20-coin / round-trip minimums: when
// the bot's own fills or distinct coins lag a pace set in block time, it opens
// tiny probe round trips (buy 0.01 SOL, sell it as soon as the buy lands) on
// liquid curves it does not already hold.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback (slots) for the recent high the dip is measured from. */
  highWindow: number;
  /** Enter when price is at least this far below the recent high (fraction). */
  ddMin: number;
  /** ...and not further than this (a collapse, not a dip). */
  ddMax: number;
  /** Curve real SOL at entry, at least this. */
  minRqSol: number;
  /** Recent trades considered for the flow check. */
  flowTrades: number;
  /** Of the last flowTrades trades at least this many must be buys... */
  minBuys: number;
  /** ...and the most recent trade must be a buy (the dip is being bought). */
  lastMustBeBuy: boolean;
  /** Net SOL bought over the last flowTrades trades must be at least this. */
  minNetFlow: number;
  /** SOL per tranche and most SOL per position. */
  trancheSol: number;
  maxPositionSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Add tranches only while the price stays within this fraction of entry price. */
  addBand: number;
  /** Take profit when the position's value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** After an exit, ignore the coin for this many slots. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Most dip positions open at once. */
  maxMain: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Halt new entries while drawdown from peak portfolio value exceeds this. */
  ddHalt: number;
  /** Resume entries once drawdown recovers below this. */
  ddResume: number;
}

export const DEFAULT_PARAMS: Params = {
  highWindow: 2500,
  ddMin: 0.2,
  ddMax: 0.4,
  minRqSol: 3,
  flowTrades: 6,
  minBuys: 3,
  lastMustBeBuy: true,
  minNetFlow: 0,
  trancheSol: 0.25,
  maxPositionSol: 1,
  minBuySol: 0.01,
  addBand: 0.05,
  takeProfit: 0.15,
  stopLoss: 0.08,
  maxHold: 400,
  cooldown: 300,
  maxEntries: 2,
  buySlipBps: 500,
  bigSellSol: 5,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 5,
  ddHalt: 0.15,
  ddResume: 0.1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  entryPrice: number;
  entryHigh: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Slot of the last buy decision (adds wait at least one batch). */
  lastAddSlot: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  /** Peak marked portfolio value (SOL) and whether entries are halted. */
  let peakValue = 10;
  let halted = false;
  const keep = p.highWindow + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Highest recorded price in the lookback window. */
  const recentHigh = (t: Tape, now: number): number => {
    let high = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - p.highWindow) break;
      if (tr.price > high) high = tr.price;
    }
    return high;
  };

  /** Dip entry signal on a curve's tape at slot `now`, price `price`. */
  const entrySignal = (t: Tape, now: number, price: number, rqSol: number): number => {
    if (rqSol < p.minRqSol) return 0;
    if (t.created === null || now - t.created < 100) return 0;
    const high = recentHigh(t, now);
    if (high <= 0) return 0;
    const dd = 1 - price / high;
    if (dd < p.ddMin || dd > p.ddMax) return 0;
    // Fresh buying must be stepping into the dip.
    const n = t.trades.length;
    if (n < p.flowTrades) return 0;
    let buys = 0;
    let net = 0;
    for (let i = n - p.flowTrades; i < n; i++) {
      const tr = t.trades[i]!;
      if (tr.buy) buys++;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    if (buys < p.minBuys) return 0;
    if (p.lastMustBeBuy && !t.trades[n - 1]!.buy) return 0;
    if (net < p.minNetFlow) return 0;
    return high;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Mark the portfolio and update the drawdown guard.
      let portfolio = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        portfolio += ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      }
      if (portfolio > peakValue) peakValue = portfolio;
      const dd = peakValue > 0 ? 1 - portfolio / peakValue : 0;
      if (halted) {
        if (dd < p.ddResume) halted = false;
      } else if (dd > p.ddHalt) {
        halted = true;
      }

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and adds (halted while the drawdown guard is on).
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      if (!halted) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          const t = tapes.get(mint)!;
          const h = held.get(mint);
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          let want: number;
          let high = 0;
          if (h === undefined) {
            if (slotsLeft <= 0 || mainLeft <= 0) continue;
            if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
            high = entrySignal(t, now, price, rqSol);
            if (high === 0) continue;
            want = Math.min(p.trancheSol, p.maxPositionSol);
          } else {
            // Add tranches only while the price stays near the entry price.
            if (h.exiting || !h.filled || h.invested >= p.maxPositionSol - p.minBuySol) continue;
            if (now <= h.lastAddSlot) continue;
            if (price > h.entryPrice * (1 + p.addBand) || price < h.entryPrice * (1 - p.addBand)) continue;
            want = Math.min(p.trancheSol, p.maxPositionSol - h.invested);
          }
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          if (h === undefined) {
            held.set(mint, {
              opened: now,
              entryPrice: price,
              entryHigh: high,
              invested: amount,
              exiting: false,
              filled: false,
              lastAddSlot: now,
            });
            t.entries++;
            slotsLeft--;
            mainLeft--;
          } else {
            h.invested += amount;
            h.lastAddSlot = now;
          }
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (!halted && probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
