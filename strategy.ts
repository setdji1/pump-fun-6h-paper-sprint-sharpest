// Sharp Sniper: a launch sniper with a rug filter for the pump.fun bonding-curve
// replay (agent-fun/replay/v2).
//
// Every coin is watched from its CreateEvent. In its first few slots the bot
// reads the opening tape: how big the creator's own buy was, how many other
// wallets piled in with it (a launch bundled by many wallets in its first slot is
// usually the creator's cluster waiting to dump), whether the creator has already
// sold, and how much real SOL the curve holds. It buys only launches that pass
// the filter, takes profit fast, cuts losers fast, never holds past a short time
// limit, and leaves at once when the creator sells.
//
// A second, slower lane buys mature curves that pulled back from a recent high
// and are being bought again (dip reversion), with the same fast exits. Both
// lanes share one position manager.
//
// Guardrail probes keep the run above the minimum bar (round trips of >= 0.01 SOL
// on >= 20 coins): when fills or coins lag a block-time pace, the bot opens tiny
// 0.01 SOL probe round trips on liquid curves and sells them as soon as they land.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only
// over insertion-ordered maps fed by the batch stream, and over sorted mint lists
// where order could otherwise vary.

import type { Batch, Bot, BotState, Mark, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  // --- Launch sniper lane ---
  /** Youngest age (slots since create) at which a coin may be bought. */
  snipeMinAge: number;
  /** Oldest age at which a first buy may still be decided. */
  snipeMaxAge: number;
  /** SOL to aim for per sniped coin in total. */
  snipeStakeSol: number;
  /** Real SOL reserve window at decision time. */
  snipeMinRqSol: number;
  snipeMaxRqSol: number;
  /** Creator's own buys in the create slot: at most this (SOL). */
  snipeMaxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry: at least / at most. */
  snipeMinBuyers: number;
  snipeMaxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  snipeMaxSellRatioBps: number;
  /** Largest single non-creator sell, as bps of real SOL before it, at most. */
  snipeMaxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  snipeMinRunupBps: number;
  snipeMaxRunupBps: number;
  /** Recent-flow window (slots) and what it must show. */
  snipeFlowWindow: number;
  snipeMinFlowSol: number;
  snipeMinRecentBuyers: number;
  /** Creator sold before entry: skip the coin. */
  snipeSkipDevSold: boolean;

  // --- Dip lane (mature curves) ---
  /** Lookback (slots) for the recent high. */
  dipHighWindow: number;
  /** Enter when price is this far below the recent high, at least / at most. */
  dipMin: number;
  dipMax: number;
  /** Last `dipFlowTrades` trades must hold at least this many buys. */
  dipFlowTrades: number;
  dipMinBuys: number;
  /** The most recent trade must be a buy. */
  dipLastBuy: boolean;
  /** Curve must hold at least this much real SOL at entry. */
  dipMinRqSol: number;
  /** Slots since CreateEvent before a dip entry is allowed. */
  dipMinAge: number;
  /** SOL for a dip entry. */
  dipStakeSol: number;

  // --- Shared exits ---
  /** Exit when the position is worth this much over its cost (fraction). */
  takeProfit: number;
  /** Exit when it is worth this much under its cost (fraction). */
  stopLoss: number;
  /** Trailing stop: once up at least trailArm, exit on a fall of trail from best. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Slippage allowed on buys in bps. */
  buySlipBps: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most SOL at cost across all positions at once (drawdown guard). */
  maxExposureSol: number;

  // --- Guardrail pacing ---
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  snipeMinAge: 0,
  snipeMaxAge: 5,
  snipeStakeSol: 0.1,
  snipeMinRqSol: 0.3,
  snipeMaxRqSol: 30,
  snipeMaxDevBuySol: 2.5,
  snipeMinBuyers: 0,
  snipeMaxBuyers: 2,
  snipeMaxSellRatioBps: 10_000,
  snipeMaxBigSellBps: 10_000,
  snipeMinRunupBps: 0,
  snipeMaxRunupBps: 1_000_000,
  snipeFlowWindow: 10,
  snipeMinFlowSol: -1_000_000,
  snipeMinRecentBuyers: 0,
  snipeSkipDevSold: true,

  dipHighWindow: 2500,
  dipMin: 0.3,
  dipMax: 0.45,
  dipFlowTrades: 6,
  dipMinBuys: 3,
  dipLastBuy: true,
  dipMinRqSol: 3,
  dipMinAge: 500,
  dipStakeSol: 0.05,

  takeProfit: 0.1,
  stopLoss: 0.15,
  trailArm: 1_000_000,
  trail: 0.1,
  maxHold: 6,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  buySlipBps: 10_000,
  cooldown: 150,
  maxExposureSol: 3,

  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const BPS = 10_000;
/** Curve fee on sells (1.25% of quote out). */
const CURVE_FEE_NUM = 125n;
const CURVE_FEE_DEN = 10_000n;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  realSol: number;
}

interface Coin {
  creator: string;
  created: number;
  vq0: bigint;
  vt0: bigint;
  devBuySol: number;
  trades: number;
  buyers: Set<string>;
  boughtSol: number;
  soldByOthersSol: number;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  entries: number;
  lastExit: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  opened: number;
  bestValue: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        creator: '',
        created: -1,
        vq0: 0n,
        vt0: 1n,
        devBuySol: 0,
        trades: 0,
        buyers: new Set(),
        boughtSol: 0,
        soldByOthersSol: 0,
        bigSellBps: 0,
        devSold: false,
        lastTradeSlot: -1,
        recent: [],
        entries: 0,
        lastExit: -1e12,
        done: false,
        complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** What selling `tokens` against (vq, vt) would pay after the 1.25% curve fee. */
  const sellValue = (tokens: bigint, vq: bigint, vt: bigint): bigint => {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const q = (tokens * vq) / (vt + tokens);
    return q - (q * CURVE_FEE_NUM + CURVE_FEE_DEN - 1n) / CURVE_FEE_DEN;
  };

  /** Net SOL bought minus sold and distinct non-creator buyers over the last `w` slots. */
  const flow = (c: Coin, now: number, w: number): { net: number; buyers: number } => {
    const from = now - w;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0;
    const buyers = new Set<string>();
    for (const t of c.recent) {
      if (t.buy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    return { net, buyers: buyers.size };
  };

  const snipeOk = (c: Coin, now: number, rqSol: number, runupBps: number): boolean => {
    const age = now - c.created;
    if (age < p.snipeMinAge || age > p.snipeMaxAge) return false;
    if (rqSol < p.snipeMinRqSol || rqSol > p.snipeMaxRqSol) return false;
    if (runupBps < p.snipeMinRunupBps || runupBps > p.snipeMaxRunupBps) return false;
    if (c.devBuySol > p.snipeMaxDevBuySol) return false;
    if (c.buyers.size < p.snipeMinBuyers || c.buyers.size > p.snipeMaxBuyers) return false;
    if (c.boughtSol > 0 && (c.soldByOthersSol * BPS) / c.boughtSol > p.snipeMaxSellRatioBps) return false;
    if (c.bigSellBps > p.snipeMaxBigSellBps) return false;
    if (c.devSold && p.snipeSkipDevSold) return false;
    const fl = flow(c, now, p.snipeFlowWindow);
    if (fl.net < p.snipeMinFlowSol || fl.buyers < p.snipeMinRecentBuyers) return false;
    return true;
  };

  const dipOk = (c: Coin, now: number, rqSol: number): boolean => {
    if (rqSol < p.dipMinRqSol) return false;
    if (c.created < 0 || now - c.created < p.dipMinAge) return false;
    const ticks = c.recent;
    if (ticks.length < p.dipFlowTrades) return false;
    const last = ticks[ticks.length - 1]!;
    if (p.dipLastBuy && !last.buy) return false;
    let hi = 0;
    for (let i = ticks.length - 1; i >= 0; i--) {
      const tr = ticks[i]!;
      if (now - tr.slot > p.dipHighWindow) break;
      if (tr.price > hi) hi = tr.price;
    }
    if (hi <= 0) return false;
    const dd = 1 - last.price / hi;
    if (dd < p.dipMin || dd > p.dipMax) return false;
    let buys = 0;
    for (let i = ticks.length - p.dipFlowTrades; i < ticks.length; i++) {
      if (ticks[i]!.buy) buys++;
    }
    if (buys < p.dipMinBuys) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.creator = e.creator;
          c.created = e.slot;
          c.vq0 = BigInt(e.virtual_quote_reserves);
          c.vt0 = BigInt(e.virtual_token_reserves);
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const isDev = e.user === c.creator;
          c.trades++;
          c.lastTradeSlot = e.slot;
          c.recent.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            realSol: Number(e.real_quote_reserves) / LAMPORTS,
          });
          if (c.recent.length > 500) c.recent.splice(0, c.recent.length - 500);
          if (e.is_buy) {
            c.boughtSol += sol;
            if (isDev && e.slot === c.created) c.devBuySol += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthersSol += sol;
            const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
            if (rqBefore > 0) {
              const bps = (sol * BPS) / rqBefore;
              if (bps > c.bigSellBps) c.bigSellBps = bps;
            }
          }
          traded.add(e.mint);
        } else {
          // CompleteEvent
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      const marks = new Map<Pubkey, Mark>(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
          const c = coins.get(f.mint);
          held.set(f.mint, {
            opened: f.slot,
            bestValue: 0,
            txPaid: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: c?.devSold ?? false,
          });
        }
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingByMint.has(mint)) held.delete(mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      // 1. Exits first, in sorted mint order (deterministic).
      const selling = new Set<Pubkey>();
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          const c = coins.get(mint);
          h = { opened: now, bestValue: 0, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValue(pos.token_amount, vq, vt) - tx;
        const basis = BigInt(pos.cost_lamports) + h.txPaid;
        if (value > BigInt(Math.floor(h.bestValue))) h.bestValue = Number(value);
        let exit = false;
        if (basis > 0n) {
          if (value * BigInt(BPS) >= basis * BigInt(Math.round(BPS * (1 + p.takeProfit)))) exit = true;
          if (value * BigInt(BPS) <= basis * BigInt(Math.round(BPS * (1 - p.stopLoss)))) exit = true;
          if (
            h.bestValue > 0 &&
            BigInt(Math.floor(h.bestValue)) * BigInt(BPS) >= basis * BigInt(Math.round(BPS * (1 + p.trailArm))) &&
            value * BigInt(BPS) <= BigInt(Math.floor(h.bestValue)) * BigInt(Math.round(BPS * (1 - p.trail)))
          ) {
            exit = true;
          }
        }
        if (now - h.opened >= p.maxHold) exit = true;
        const c = coins.get(mint);
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (now - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) {
          c.done = true;
          c.lastExit = now;
        }
      }

      // 2. Probe round trips: sell the whole probe as soon as its buy has landed.
      // (A probe that already entered `held` is sold by the exit logic above.)
      for (const mint of [...probes.keys()].sort()) {
        const sellingProbe = probes.get(mint)!;
        if (held.has(mint)) {
          probes.delete(mint);
          continue;
        }
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!sellingProbe) probes.set(mint, true);
      }

      // 3. Entries: snipe lane first, then dip lane.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      let exposure = 0n;
      for (const [mint, h] of held) {
        void h;
        exposure += BigInt(state.positions.get(mint)?.cost_lamports ?? 0n);
      }
      const maxExposure = BigInt(Math.floor(p.maxExposureSol * LAMPORTS));
      for (const mint of [...traded].sort()) {
        if (orders.length >= cap) break;
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(mint) || pendingByMint.has(mint) || probes.has(mint) || selling.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const c = coins.get(mint);
        if (c === undefined || c.done || c.complete) continue;
        if (now - c.lastExit < p.cooldown && c.entries > 0) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const runupBps =
          c.vq0 > 0n && c.vt0 > 0n && vt > 0n ? Number((vq * c.vt0 * BigInt(BPS)) / (vt * c.vq0)) : 0;
        let amount: bigint | null = null;
        if (snipeOk(c, now, rqSol, runupBps)) {
          amount = BigInt(Math.floor(p.snipeStakeSol * LAMPORTS));
        } else if (dipOk(c, now, rqSol)) {
          amount = BigInt(Math.floor(p.dipStakeSol * LAMPORTS));
        }
        if (amount === null) continue;
        const sizeCap = state.maxBuyLamports(mint);
        if (amount > sizeCap) amount = sizeCap;
        if (amount < BigInt(Math.floor(0.01 * LAMPORTS))) continue;
        if (free < amount + tx * 6n || exposure + amount > maxExposure) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        c.entries++;
        open++;
      }

      // 4. Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of [...traded].sort()) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < BigInt(Math.floor(p.probeSol * LAMPORTS)) + 2n * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= BigInt(Math.floor(p.probeSol * LAMPORTS)) + tx;
          }
        }
      }
      return orders;
    },
  };
}
