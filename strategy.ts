// B15 — broad breakout + short hold + rider.
// Fresh implementation written from the builder's prose specification for
// "Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena".
//
// Entry: a mint whose price first breaks out to >= 2.0x its first-trade price
// (and never fell below 1.8x since that first break) is entered at <= 3.0x,
// 0.2 SOL per mint, once per mint, max 5 open positions.
// Exit: hard stop at -8%, trailing stop once the peak reaches +30% (sell if the
// value falls under 65% of peak), 15-slot max hold unless the position arms as
// a rider (>= +30% at max hold), in which case only stop/trailing govern it.
// No TP tranche, no pyramid add, no fade exit.
// Deterministic: all state comes from harness batches only; no clock, no
// Math.random, no environment reads.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const BUY_LAMPORTS = 200_000_000n; // 0.2 SOL per entry
const SCALE = 1_000_000n; // multiples are scaled integers (2.0x == 2_000_000)
const BREAKOUT_SCALED = 2_000_000; // enter at >= 2.0x first-trade price
const HOLD_FLOOR_SCALED = 1_800_000; // must never dip below 1.8x since crossing
const MAX_ENTRY_SCALED = 3_000_000; // enter at <= 3.0x
const STOP_NUM = 92n; // hard stop: value < 92% of cost
const TRAIL_ARM_NUM = 130n; // trailing arms once peak >= 130% of cost
const TRAIL_NUM = 65n; // trailing exit: value < 65% of peak
const RIDER_ARM_NUM = 130n; // rider arms at max hold if value >= 130% of cost
const MAX_HOLD_SLOTS = 15;
const COOLDOWN_SLOTS = 300;
const MAX_POSITIONS = 5;
const MAX_ORDERS_PER_BATCH = 16;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 10_000;

interface MintTrack {
  firstVq: bigint;
  firstVt: bigint;
  crossed: boolean;
  minSinceCross: number;
  entered: boolean;
  lastExitSlot: number;
}

interface PosTrack {
  openSlot: number;
  cost: bigint;
  peak: bigint;
  rider: boolean;
}

/** Current price / first-trade price, scaled by 1e6. Exact bigint math. */
function multipleScaled(vq: bigint, vt: bigint, firstVq: bigint, firstVt: bigint): number {
  if (vt === 0n || firstVq === 0n || firstVt === 0n) return 0;
  return Number((vq * firstVt * SCALE) / (vt * firstVq));
}

export function createB15Bot() {
  const mints = new Map<string, MintTrack>();
  const held = new Map<string, PosTrack>();

  function trackFor(mint: string): MintTrack {
    let t = mints.get(mint);
    if (!t) {
      t = { firstVq: 0n, firstVt: 0n, crossed: false, minSinceCross: 0, entered: false, lastExitSlot: -1 };
      mints.set(mint, t);
    }
    return t;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = state.slot;

    // 1. Record each mint's first-trade price from this batch's events.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const t = trackFor(e.mint);
      if (t.firstVq === 0n) {
        t.firstVq = BigInt(e.virtual_quote_reserves);
        t.firstVt = BigInt(e.virtual_token_reserves);
      }
    }

    // 2. Fold fills: buys open tracking, sells and harness closes drop it.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // Harness close (_complete_ / _flatten_ / _writeoff_): position gone.
        if (f.side === 'sell') {
          held.delete(f.mint);
          const t = mints.get(f.mint);
          if (t) t.lastExitSlot = f.slot;
        }
        continue;
      }
      if (f.side === 'buy' && f.status === 'filled') {
        held.set(f.mint, {
          openSlot: f.slot,
          cost: BigInt(f.quote_lamports),
          peak: BigInt(f.quote_lamports),
          rider: false,
        });
      } else if (f.side === 'sell' && f.status === 'filled') {
        held.delete(f.mint);
        const t = mints.get(f.mint);
        if (t) t.lastExitSlot = f.slot;
      }
      // Rejected / failed orders change no tracking (entered was set at decision).
    }

    // 3. Reconcile with the account: drop tracking for vanished positions,
    // adopt any position we somehow missed with conservative defaults.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    for (const [mint, pos] of state.positions) {
      if (!held.has(mint)) {
        held.set(mint, {
          openSlot: slot,
          cost: BigInt(pos.cost_lamports),
          peak: BigInt(pos.cost_lamports),
          rider: false,
        });
      }
    }

    // 4. Exits for every open position.
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.virtual_token_reserves === 0n) continue;
      const tr = held.get(mint);
      if (!tr) continue;
      const value = (BigInt(pos.token_amount) * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
      if (value > tr.peak) tr.peak = value;
      const cost = tr.cost;
      let sell = false;
      // Hard stop: value under 92% of cost.
      if (value * 100n < cost * STOP_NUM) sell = true;
      // Trailing stop: once peak reached 130% of cost, sell under 65% of peak.
      if (!sell && tr.peak * 100n >= cost * TRAIL_ARM_NUM && value * 100n < tr.peak * TRAIL_NUM) sell = true;
      // Max hold: at 15 slots, arm as a rider if at +30% or better, else sell.
      if (!sell && !tr.rider && slot - tr.openSlot >= MAX_HOLD_SLOTS) {
        if (value * 100n >= cost * RIDER_ARM_NUM) {
          tr.rider = true;
        } else {
          sell = true;
        }
      }
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: BigInt(pos.token_amount), max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // 5. Entries: breakout mints in first-seen order.
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
    }
    const selling = new Set<string>();
    for (const o of orders) if (o.side === 'sell') selling.add(o.mint);
    let openCount = state.committedPositionCount();
    let reserved = 0n;
    for (const o of orders) {
      reserved += state.txFeeLamports();
      if (o.side === 'buy') reserved += BigInt(o.quote_lamports);
    }
    for (const [mint, curve] of state.curves) {
      if (openCount >= MAX_POSITIONS) break;
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (curve.complete || curve.trades === 0) continue;
      const t = mints.get(mint);
      if (!t || t.firstVq === 0n || t.entered) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint) || selling.has(mint)) continue;
      if (t.lastExitSlot >= 0 && slot - t.lastExitSlot < COOLDOWN_SLOTS) continue;
      const mult = multipleScaled(curve.virtual_quote_reserves, curve.virtual_token_reserves, t.firstVq, t.firstVt);
      if (mult <= 0) continue;
      if (!t.crossed && mult >= BREAKOUT_SCALED) {
        t.crossed = true;
        t.minSinceCross = mult;
      }
      if (t.crossed && mult < t.minSinceCross) t.minSinceCross = mult;
      if (!t.crossed) continue;
      if (mult < BREAKOUT_SCALED || mult > MAX_ENTRY_SCALED) continue;
      if (t.minSinceCross < HOLD_FLOOR_SCALED) continue;
      let size = BUY_LAMPORTS;
      const cap = state.maxBuyLamports(mint);
      if (cap < size) size = cap;
      if (size <= 0n) continue;
      const fee = state.txFeeLamports();
      if (state.freeCashLamports() - reserved < size + fee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
      reserved += size + fee;
      openCount += 1;
      t.entered = true;
    }

    // Validation: the shim would refuse a reply over the per-batch cap,
    // so fail loudly here instead of sending a malformed reply.
    if (orders.length > MAX_ORDERS_PER_BATCH) {
      throw new Error(`B15: ${orders.length} orders exceed the ${MAX_ORDERS_PER_BATCH}-order batch cap`);
    }

    return orders;
  }

  return { onBatch };
}
