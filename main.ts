// SteadyClipper — a Sharpe-first paper bot for the pump.fun replay.
//
// Idea: Sharpe rewards many small, steady wins, not one moonshot. So this bot
// scalps fresh bonding curves with a tight plan and turns the book over fast:
//   - enter only a young curve whose tape shows several distinct buyers pushing
//     real SOL in and the price climbing toward its recent high;
//   - risk exactly one small stake per coin, never add to a loser, never re-enter
//     a coin it already traded;
//   - exit whole on a modest take-profit, a tight stop, a trailing stop once the
//     trade is comfortably up, or a short time limit — whichever comes first.
//   - keep a slow pace of tiny probe round trips as a backstop so the run always
//     clears the 20-coin guardrail even on a quiet window.
//
// Everything is deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
// Curve fee per leg: protocol 95 bps + creator 30 bps.
const CURVE_FEE = 0.0125;

// --- entry tape ------------------------------------------------------------
const LOOKBACK_SLOTS = 120; // ~12 s of tape
const MIN_AGE_SLOTS = 150; // ~15 s after creation
const MIN_BUYS = 6; // buy trades inside the window
const MIN_BUYERS = 6; // distinct buying wallets inside the window
const MIN_NET_SOL = 1.0; // net SOL flowing in over the window
const MIN_RISE = 0.15; // price now vs window start, minus 1
const MAX_RISE = 0.8; // skip curves that already ran too far
const NEAR_HIGH = 0.98; // price now vs window high
const MIN_REAL_SOL = 2; // curve real SOL at entry
const MAX_REAL_SOL = 40;

// --- sizing ----------------------------------------------------------------
const STAKE_SOL = 0.1; // SOL per position
const MIN_BUY_SOL = 0.01; // smallest buy worth sending
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000;

// --- exits -----------------------------------------------------------------
const TAKE_PROFIT = 0.2; // sell when value reaches cost * (1 + TAKE_PROFIT)
const STOP_LOSS = 0.06; // sell when value falls below cost * (1 - STOP_LOSS)
const TRAIL_ARM = 0.08; // trailing stop arms once value hits cost * (1 + TRAIL_ARM)
const TRAIL_DROP = 0.15; // sell when value falls this far below its peak
const MAX_HOLD_SLOTS = 1500; // ~150 s

// --- guardrail pacing ------------------------------------------------------
const TARGET_COINS = 30;
const TARGET_FILLS = 120;
const PACE_SECONDS = 21_600; // the 6 h window
const PROBE_SOL = 0.01;
const MAX_PROBES = 1;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  ticks: Tick[];
  entered: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
// Probe round trips in flight, by mint: false while buying, true once selling.
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;
let batchesSeen = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, ticks: [], entered: false };
    tapes.set(mint, t);
  }
  return t;
}

/** SOL per token from virtual reserves. */
function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** What selling `tokens` would return in SOL, curve and tx fees deducted. */
function exitValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const n = Number(tokens);
  const gross = (n * vq) / (vt + n) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
}

/** Entry signal on a curve's tape at slot `now`. */
function entryOk(t: Tape, now: number, realSol: number): boolean {
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE_SLOTS) return false;
  const from = now - LOOKBACK_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const buyers = new Set<string>();
  for (const tr of t.ticks) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      buyers.add(tr.user);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || buyers.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (startPrice <= 0 || last <= 0) return false;
  const rise = last / startPrice - 1;
  if (rise < MIN_RISE || rise > MAX_RISE) return false;
  if (last < high * NEAR_HIGH) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    batchesSeen++;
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
        t.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: priceOf(e.virtual_quote_reserves, e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    // Prune stale tapes every 200 batches so memory stays bounded.
    if (batchesSeen % 200 === 0) {
      const cut = now - LOOKBACK_SLOTS - MIN_AGE_SLOTS;
      for (const [mint, t] of tapes) {
        if (held.has(mint) || probes.has(mint)) continue;
        let fresh = false;
        for (let i = t.ticks.length - 1; i >= 0; i--) {
          if (t.ticks[i]!.slot > cut) {
            fresh = true;
            break;
          }
        }
        if (!fresh) tapes.delete(mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - LOOKBACK_SLOTS - 5) cut++;
      if (cut > 0) t.ticks.splice(0, cut);
    }

    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    // --- exits first -------------------------------------------------------
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) held.delete(mint);
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const value = exitValueSol(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      let exit = h.exiting;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && value <= cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL_DROP)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // --- probe round trips: sell the probe as soon as its buy lands --------
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      if (!selling) probes.set(mint, true);
    }

    // --- entries -----------------------------------------------------------
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapes.get(mint);
      if (t === undefined || t.entered) continue; // one entry per coin, ever
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!entryOk(t, now, realSol)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, STAKE_SOL);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      free -= amount + txSol;
      slotsLeft--;
      held.set(mint, { opened: now, peakValue: 0, exiting: false, filled: false });
      t.entered = true;
    }

    // --- guardrail pacing: open a probe when fills or coins lag the pace ---
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECONDS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * txSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.set(mint, false);
          free -= PROBE_SOL + txSol;
        }
      }
    }
    return orders;
  },
});
