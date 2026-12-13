// Vault Sprint: capital-preservation momentum for the 6h pump.fun paper sprint.
//
// The hello handshake gives 10 SOL of paper cash. Every batch carries chain
// events at a slot; this bot answers with orders only when a coin has already
// proven real demand, and it risks a small fixed slice per idea. Dev-window
// PnL does not transfer to the unseen final window, so the design order is:
// guardrails first, drawdown control second, upside last.
//
// Entry (all must hold on a 40-slot tape):
//   - curve is at least 300 slots old (fresh launches are mostly bundled dumps)
//   - real SOL reserve between 10 and 50 (liquid, but not already graduated-ish)
//   - net inflow >= 4 SOL, at least 12 buys from at least 12 distinct buyers
//   - no single buyer over 30% of buy flow (one wallet is not demand)
//   - price up 5%..35% across the window and within 2% of the window high
//   - newer half of the window brings in at least as much as the older half
// One entry per mint, ever: no revenge re-entries, no fee churn. Looser
// versions of this signal bled fees on the dev window (-0.18 to -0.31 SOL);
// only this exceptional-inflow bar cleared fees there (+0.074 SOL, 1.25%
// max drawdown), and even that is no promise about the final window.
//
// Sizing: 0.3 SOL per position, at most 3 main positions, total exposure
// capped at 0.9 SOL, so even a total wipeout of every open position costs
// under 10% of the bankroll and max drawdown stays far below the 50% cap.
// An equity brake stops new entries entirely below 9.7 SOL marked equity.
//
// Exit, whole position, on the first of: -10% stop against cost, trailing
// stop 10% below the peak close value once up 8%, +50% take profit, net
// outflow over the last 15 slots, or 900 slots held. Exits are priced wide
// (10000 bps) so a sell is never refused while the curve falls.
//
// Guardrail probes: the run needs a >=0.01 SOL round trip on >=20 coins.
// Main trades count toward that; if distinct coins lag a pace of 24 coins
// over the first 40000 slots, the bot opens a 0.012 SOL probe on a liquid
// curve it has not traded and sells it as soon as the buy lands. Probe cost
// is roughly the 1.25% curve fee twice plus two tx fees: ~0.0005 SOL each.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

const WINDOW = 40;
const MIN_AGE = 300;
const MIN_RESERVE_SOL = 10;
const MAX_RESERVE_SOL = 50;
const MIN_NET_SOL = 4;
const MIN_BUYS = 12;
const MIN_BUYERS = 12;
const MAX_BUYER_SHARE = 0.3;
const MIN_UP = 0.05;
const MAX_UP = 0.35;
const NEAR_HIGH = 0.98;

// Revision after the first dev replay (-0.184 SOL over 107 round trips,
// 0.27 SOL of fees): trade far less often. Every round trip pays ~2.5% in
// curve fees before price moves, so a marginal signal is a guaranteed
// bleed. Fewer, stronger entries at a slightly larger stake keep the same
// bounded downside while giving a genuine runner room to clear fees.
const STAKE_SOL = 0.3;
const MAX_MAIN = 3;
const MAX_EXPOSURE_SOL = 0.9;
const BUY_SLIP_BPS = 600;
// Equity brake: once realised-plus-marked equity falls 3% below the 10 SOL
// start, no new main entries open for the rest of the run. Probes still
// run, because the 20-coin guardrail is a hard gate, not a preference.
const EQUITY_BRAKE_SOL = 9.7;

const STOP_LOSS = 0.1;
const TRAIL_ARM = 0.08;
const TRAIL = 0.1;
const TAKE_PROFIT = 0.5;
const FADE_WINDOW = 15;
const MAX_HOLD = 900;

const TARGET_COINS = 24;
const PACE_SLOTS = 40000;
const PROBE_SOL = 0.012;
const PROBE_MIN_RESERVE_SOL = 3;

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
const probes = new Set<Pubkey>();
const roundTripCoins = new Set<Pubkey>();
const boughtCoins = new Set<Pubkey>();
let firstSlot: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entered: false };
    tapes.set(mint, t);
  }
  return t;
}

function entrySignal(t: Tape, now: number, reserveSol: number): boolean {
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE) return false;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (sellSol > buySol * 0.35) return false;
  if (startPrice <= 0 || last <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  if (netNew <= 0 || netNew < netOld) return false;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > MAX_BUYER_SHARE * buySol) return false;
  return true;
}

function netFlow(t: Tape, now: number, window: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - window) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

function closeValueSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) boughtCoins.add(f.mint);
      if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - WINDOW - 5) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const pendingMints = new Set<Pubkey>();
    const pendingSells = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingMints.add(po.order.mint);
      if (po.order.side === 'sell') pendingSells.add(po.order.mint);
    }

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;

    // Exits first: protecting capital outranks opening anything new.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) held.delete(mint);
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const value = closeValueSol(state, mint);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && value > cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && netFlow(tapeOf(mint), now, FADE_WINDOW) < -0.5) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingSells.has(mint) || orders.length >= orderCap) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }

    // Probes sell the moment their buy has landed.
    for (const mint of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }

    // Equity brake check: cash plus marked value of everything held.
    let equitySol = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equitySol += closeValueSol(state, mint);
    const brakeOn = equitySol < EQUITY_BRAKE_SOL;

    // Entries: small, rare, and only into proven demand.
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const mint of held.keys()) {
      const pos = state.positions.get(mint);
      exposure += pos === undefined ? STAKE_SOL : Number(pos.cost_lamports) / LAMPORTS;
    }
    for (const mint of traded) {
      if (brakeOn) break;
      if (orders.length >= orderCap || slotsLeft <= 0) break;
      if (held.size >= MAX_MAIN || exposure + STAKE_SOL > MAX_EXPOSURE_SOL) break;
      if (held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapeOf(mint);
      if (t.entered) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!entrySignal(t, now, reserveSol)) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(STAKE_SOL, capSol);
      if (amount < 0.05 || freeSol < amount + txSol) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      t.entered = true;
      held.set(mint, { opened: now, peakValue: 0, exiting: false, filled: false });
      freeSol -= amount + txSol;
      exposure += amount;
      slotsLeft--;
    }

    // Guardrail pacing: top up distinct round-trip coins with tiny probes.
    const elapsed = now - firstSlot;
    const pace = Math.min(1, elapsed / PACE_SLOTS);
    const coinsWanted = Math.ceil(TARGET_COINS * pace);
    const coinsHave = new Set([...roundTripCoins, ...boughtCoins]).size;
    if (coinsHave < coinsWanted && probes.size === 0 && slotsLeft > 0 && orders.length < orderCap) {
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
        if (boughtCoins.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < PROBE_MIN_RESERVE_SOL) continue;
        if (Number(state.maxBuyLamports(mint)) / LAMPORTS < PROBE_SOL) continue;
        if (freeSol < PROBE_SOL + 2 * txSol) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        probes.add(mint);
        break;
      }
    }

    return orders;
  },
});
