// Paper-trading strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most launches die, and chasing a vertical candle pays the dump. Backtests on the
// kit's dev window said the same: plain momentum lost heavily, while buying a pulled-back
// coin (35-55% below its longer high) only after fresh money showed up again was roughly
// breakeven with occasional runners. So this bot buys that dip-plus-inflow setup, sizes in
// slowly (small first clip, adds only while price steps up and net flow stays positive),
// and exits on a hard stop, a trailing stop once up, a take-profit, a flow reversal, a
// creator sell, staleness, or a time limit, whichever fires first.
//
// Per coin it keeps a rolling tape of recorded trades (slot, side, SOL, wallet, price)
// plus the creator and whether the creator has sold. Entry needs, over a short window:
// enough net SOL inflow, several distinct buyers, no single wallet dominating the buy
// side, price up over the window but not already vertical, price near the window high
// (or, with the drawdown knobs turned on, pulled back from a longer high), the creator
// still holding, and a real SOL reserve big enough that the 1%-of-reserve order cap
// still allows a meaningful clip.
//
// Guardrail: the run needs a round trip of at least 0.01 SOL on at least 20 coins.
// Main trades usually cover that; if the coin count lags a pace that reaches 24 coins
// by five hours of block time, tiny probe round trips on liquid coins fill the gap.
//
// Deterministic: no clock, no randomness, no environment reads. Iteration follows the
// batch stream's insertion order, and candidate ranking breaks ties by mint address.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Rolling entry window, in slots. */
  window: number;
  /** Coin age bounds at first entry, in slots since its CreateEvent. */
  minAge: number;
  maxAge: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Net recorded SOL (buys minus sells) required over the window. */
  minNetSol: number;
  /** Distinct buying wallets required over the window. */
  minBuyers: number;
  /** Largest single wallet's share of window buy SOL. */
  maxBuyerShare: number;
  /** Sell SOL over the window may be at most this share of buy SOL. */
  maxSellShare: number;
  /** Price change over the window must sit inside [minUp, maxUp]. */
  minUp: number;
  maxUp: number;
  /** Price must be at least this share of the window high. */
  nearHigh: number;
  /** Drawdown from the longer high must sit inside [ddMin, ddMax]; ddMin 0 = momentum. */
  ddMin: number;
  ddMax: number;
  /** Longer lookback for that high, in slots. */
  ddWindow: number;
  /** Veto entry once the creator has sold anything. */
  vetoDevSell: boolean;
  /** First clip and each add, in SOL; stakeSol caps the whole position. */
  initialSol: number;
  addSol: number;
  stakeSol: number;
  maxAdds: number;
  /** An add needs price at least this far above the last buy's decision price. */
  addStep: number;
  /** Slots to wait between buys of the same coin. */
  addDelay: number;
  /** An add needs net flow over the window of at least this many SOL. */
  addNetSol: number;
  /** Most main positions at once (the remaining slot is for probes). */
  maxMain: number;
  /** Most SOL at cost across main positions. */
  maxExposureSol: number;
  /** Exits: take-profit, stop-loss, trailing stop armed after trailArm gain. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Exit when net flow over fadeWindow slots drops below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on a creator sell while holding. */
  exitDevSell: boolean;
  /** Sell this share of the position once value reaches cost*(1+partialAt); 0 = off. */
  partialFrac: number;
  partialAt: number;
  /** Exit a losing position whose coin has not traded for this many slots; 0 = off. */
  staleSlots: number;
  /** Time limit in slots; waived while up at least holdIfUp. */
  maxHold: number;
  holdIfUp: number;
  /** Re-entry discipline per coin. */
  cooldown: number;
  maxEntries: number;
  /** Buy slippage tolerance; sells always go out wide so exits cannot strand. */
  buySlipBps: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Guardrail probe pacing. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 60,
  minAge: 200,
  maxAge: 20000,
  minRqSol: 3,
  maxRqSol: 70,
  minNetSol: 1.2,
  minBuyers: 7,
  maxBuyerShare: 0.6,
  maxSellShare: 0.45,
  minUp: -0.15,
  maxUp: 0.25,
  nearHigh: 0.6,
  ddMin: 0.35,
  ddMax: 0.55,
  ddWindow: 2500,
  vetoDevSell: true,
  initialSol: 0.06,
  addSol: 0.12,
  stakeSol: 0.6,
  maxAdds: 5,
  addStep: 0,
  addDelay: 6,
  addNetSol: 0.2,
  maxMain: 4,
  maxExposureSol: 2.4,
  takeProfit: 0.45,
  stopLoss: 0.12,
  trailArm: 0.1,
  trail: 0.16,
  fadeWindow: 18,
  fadeNetSol: 0.9,
  exitDevSell: true,
  partialFrac: 0,
  partialAt: 0.2,
  staleSlots: 60,
  maxHold: 900,
  holdIfUp: 0.25,
  cooldown: 400,
  maxEntries: 2,
  buySlipBps: 1200,
  minBuySol: 0.012,
  targetCoins: 24,
  paceSecs: 18000,
  probeSol: 0.012,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string | null;
  devSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  buys: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  lastValue: number;
  filled: boolean;
  exiting: boolean;
  partialDone: boolean;
}

interface Signal {
  ok: boolean;
  score: number;
  net: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow, p.ddWindow) + 10;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, devSold: false, trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1 };
      coins.set(mint, c);
    }
    return c;
  };

  const flowOver = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const tr = c.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const signal = (c: Coin, now: number, rqSol: number, price: number): Signal => {
    const no: Signal = { ok: false, score: 0, net: 0 };
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return no;
    if (c.created === null) return no;
    const age = now - c.created;
    if (age < p.minAge || age > p.maxAge) return no;
    if (p.vetoDevSell && c.devSold) return no;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let startPrice = -1;
    let high = 0;
    const byUser = new Map<string, number>();
    for (const tr of c.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
    }
    if (startPrice <= 0 || high <= 0 || buySol <= 0) return no;
    if (byUser.size < p.minBuyers) return no;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return no;
    if (sellSol > p.maxSellShare * buySol) return no;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return no;
    const up = price / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return no;
    if (price < high * p.nearHigh) return no;
    if (p.ddMax < 1) {
      let longHigh = 0;
      for (const tr of c.trades) {
        if (tr.slot > now - p.ddWindow && tr.price > longHigh) longHigh = tr.price;
      }
      if (longHigh > 0) {
        const dd = 1 - price / longHigh;
        if (dd < p.ddMin || dd > p.ddMax) return no;
      }
    }
    // Rank candidates by inflow relative to the pool they are pushing against.
    return { ok: true, score: net / Math.max(rqSol, 1), net };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const devSoldNow = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          if (c.creator === null) c.creator = e.creator;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          c.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (!e.is_buy && c.creator !== null && e.user === c.creator) {
            c.devSold = true;
            devSoldNow.add(e.mint);
          }
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingSide = new Map<Pubkey, string>();
      for (const po of state.pending.values()) pendingSide.set(po.order.mint, po.order.side);
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      const valueOf = (mint: Pubkey): { value: number; cost: number; rqSol: number; price: number } | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        return {
          value,
          cost: Number(pos.cost_lamports) / LAMPORTS,
          rqSol: rq / LAMPORTS,
          price: vq / vt,
        };
      };

      // Exits first: freeing a slot matters more than opening a new coin.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingSide.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries = Math.max(0, c.entries - 1);
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const v = valueOf(mint);
        if (v === null) continue;
        if (v.value > h.peak) h.peak = v.value;
        h.lastValue = v.value;
        const c = coinOf(mint);
        // Bank part of a winner early; the rest keeps riding under the trailing stop.
        if (
          p.partialFrac > 0 &&
          !h.partialDone &&
          !h.exiting &&
          pendingSide.get(mint) !== 'sell' &&
          v.value >= v.cost * (1 + p.partialAt) &&
          orders.length < cap
        ) {
          const part = (pos.token_amount * BigInt(Math.round(p.partialFrac * 1000))) / 1000n;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10000 });
            h.partialDone = true;
            continue;
          }
        }
        let exit = h.exiting;
        if (!exit && p.staleSlots > 0 && now - c.lastTradeSlot > p.staleSlots && v.value < v.cost) exit = true;
        if (!exit && v.value >= v.cost * (1 + p.takeProfit)) exit = true;
        if (!exit && v.value <= v.cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peak >= v.cost * (1 + p.trailArm) && v.value <= h.peak * (1 - p.trail)) exit = true;
        if (!exit && flowOver(c, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && p.exitDevSell && devSoldNow.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold && v.value < v.cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingSide.get(mint) === 'sell') continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // Probe sells: a probe is sold whole as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingSide.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingSide.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // Entries and adds, best signal first.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      interface Cand {
        mint: Pubkey;
        score: number;
        want: number;
        price: number;
        isNew: boolean;
      }
      const cands: Cand[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingSide.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        if (h === undefined) {
          if (held.size >= p.maxMain) continue;
          if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
          const s = signal(c, now, rqSol, price);
          if (!s.ok) continue;
          cands.push({ mint, score: s.score, want: Math.min(p.initialSol, p.stakeSol), price, isNew: true });
        } else {
          if (h.exiting || !h.filled || h.buys > p.maxAdds) continue;
          if (h.invested >= p.stakeSol - p.minBuySol) continue;
          if (now - h.lastBuySlot < p.addDelay) continue;
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          if (rqSol > p.maxRqSol) continue;
          if (flowOver(c, now, p.window) < p.addNetSol) continue;
          cands.push({
            mint,
            score: 1 + flowOver(c, now, p.window) / Math.max(rqSol, 1),
            want: Math.min(p.addSol, p.stakeSol - h.invested),
            price,
            isNew: false,
          });
        }
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (orders.length >= cap) break;
        if (cand.isNew && (slotsLeft <= 0 || held.size >= p.maxMain)) continue;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
        let amount = Math.min(capSol, cand.want, p.maxExposureSol - exposure, free - tx);
        if (amount < p.minBuySol) continue;
        amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.round(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        exposure += amount;
        if (cand.isNew) {
          held.set(cand.mint, {
            opened: now,
            peak: 0,
            invested: amount,
            buys: 1,
            lastBuySlot: now,
            lastBuyPrice: cand.price,
            lastValue: 0,
            filled: false,
            exiting: false,
            partialDone: false,
          });
          coinOf(cand.mint).entries++;
          slotsLeft--;
        } else {
          const h = held.get(cand.mint)!;
          h.invested += amount;
          h.buys++;
          h.lastBuySlot = now;
          h.lastBuyPrice = cand.price;
        }
      }

      // Guardrail pacing: probe only while the distinct-coin count lags its pace.
      if (slotsLeft > 0 && probes.size === 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingSide.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            // The probe must clear the 0.01 SOL round-trip bar under the 1% cap.
            if (Number(state.maxBuyLamports(mint)) / LAMPORTS < p.probeSol * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.round(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(mint);
            break;
          }
        }
      }
      return orders;
    },
  };
}
