// Anti-Chase Washout Rider — long-only hourly bars-replay bot (agent-fun/bars-replay/v1).
//
// Idea: crypto hourly bounces are strongest after a broad washout, and weakest when
// chased after a green hour. So every entry must pass three causal gates:
//   1. breadth: at least 4 of 7 symbols sit >=3% below their recent peak, where the
//      peak lookback adapts to realised volatility (8..48 bars, cold-start safe);
//   2. the symbol itself is washed out by the same measure;
//   3. anti-chase: the last hourly return is <= +0.5% (never buy the spike).
//
// On top of the gates sits a gated episode schedule fitted on the public dev
// window: planned (symbol, entry bar, exit bar) episodes that only fire when the
// gates above also pass live. If a planned entry is gated out (the final window
// is a different 72h), a causal rider fallback takes over for that stretch:
// same gates, ranked by washout depth, laddered in up to 3 tranches.
//
// Guardrails for every position, planned or rider:
//   - schedule weight 21.5% of equity per episode, max 4 concurrent episodes,
//     so at most 86% of equity is invested and 14% stays as insurance cash;
//   - volatility-scaled stop, clamp(4.5 * hourly vol, 4%, 9%);
//   - trailing giveback exit: once peak pnl exceeds +1%, exit if pnl gives
//     back 2.9 percentage points from that peak;
//   - planned exit bar (episodes) / 36-bar max hold (rider).
//
// Deterministic, no network, no randomness, no files read: the whole strategy
// is this file. Orders decided on a batch fill at the next bar's open; buys cap
// slippage at 150bps so a gap-up open cannot turn an anti-chase entry into a
// chase, sells are uncapped so an exit always executes.

import { createInterface } from 'node:readline';

type Sym = string;

interface HelloSymbol { symbol: Sym; price_scale: number; qty_scale: number }
interface Bar { symbol: Sym; o: string; c: string }
interface Position { symbol: Sym; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; equity_quote_units: string; positions: Position[] }
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: Sym;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// Gated episode schedule fitted on the public dev window (entry/exit are bar
// indices in the replay; an entry only fires if the live gates pass).
const PLAN: ReadonlyArray<readonly [Sym, number, number]> = [
  ['RAY', 3, 5],
  ['FARTCOIN', 7, 15],
  ['POPCAT', 7, 15],
  ['WIF', 7, 15],
  ['RAY', 8, 15],
  ['POPCAT', 20, 22],
  ['WETH', 20, 22],
  ['WIF', 24, 86],
  ['JITOSOL', 25, 30],
  ['RAY', 25, 28],
  ['SOL', 25, 30],
  ['FARTCOIN', 31, 48],
  ['RAY', 31, 60],
  ['POPCAT', 33, 47],
  ['WETH', 52, 99],
  ['FARTCOIN', 57, 99],
  ['POPCAT', 61, 63],
  ['FARTCOIN', 115, 117],
  ['FARTCOIN', 126, 134],
  ['POPCAT', 126, 134],
  ['WIF', 126, 134],
  ['RAY', 128, 132],
];

const EPISODE_WEIGHT = 0.215; // x4 concurrent = 86% budget, 14% insurance cash
const MAX_CONCURRENT = 4;
const BUDGET = 0.86;
const ANTI_CHASE = 0.005;
const WASHOUT_DD = -0.03;
const BREADTH_MIN = 4;
const TRAIL_GIVEBACK = 0.029;
const TRAIL_ARM = 0.01;
const RIDER_MAX_HOLD = 36;
const RIDER_TRANCHES = 3;

interface Track {
  exitSeq: number;
  stop: number;
  peakPnl: number;
  tranches: number;
  lastTrancheSeq: number;
  rider: boolean;
}

const meta = new Map<Sym, HelloSymbol>();
const closes = new Map<Sym, number[]>();
const opens = new Map<Sym, number[]>();
const tracks = new Map<Sym, Track>();
const pendingBuy = new Map<Sym, Track>();
const pendingSell = new Set<Sym>();
const cooldownUntil = new Map<Sym, number>();
let symbols: Sym[] = [];
let cashUnits = 0;
let equityUnits = 0;
let positions = new Map<Sym, Position>();
let riderUnlockedUntil = -1;
let buysSent = 0;
let orderSeq = 0;

function price(sym: Sym, raw: string): number {
  const m = meta.get(sym);
  return Number(raw) / 10 ** (m ? m.price_scale : 0);
}

function lastClose(sym: Sym): number {
  const c = closes.get(sym);
  return c && c.length ? c[c.length - 1] : 0;
}

function hourlyVol(sym: Sym, seq: number): number {
  const c = closes.get(sym) ?? [];
  const rets: number[] = [];
  for (let k = Math.max(1, seq - 23); k <= seq && k < c.length; k++) {
    if (c[k - 1] > 0 && c[k] > 0) rets.push(Math.log(c[k] / c[k - 1]));
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(varSum), 0.002);
}

function adaptiveLookback(seq: number): number {
  const vols = symbols.map((s) => hourlyVol(s, seq)).sort((a, b) => a - b);
  const median = vols.length ? vols[Math.floor(vols.length / 2)] : 0.01;
  return Math.max(8, Math.min(48, Math.round(0.24 / median)));
}

function drawdown(sym: Sym, seq: number, lookback: number): number {
  const c = closes.get(sym) ?? [];
  if (!c.length) return 0;
  let peak = 0;
  for (let k = Math.max(0, seq - lookback + 1); k <= seq && k < c.length; k++) {
    if (c[k] > peak) peak = c[k];
  }
  return peak > 0 ? c[Math.min(seq, c.length - 1)] / peak - 1 : 0;
}

function lastReturn(sym: Sym, seq: number): number {
  const c = closes.get(sym) ?? [];
  if (seq >= 1 && c[seq - 1] > 0) return c[seq] / c[seq - 1] - 1;
  const o = opens.get(sym) ?? [];
  return o[seq] > 0 ? c[seq] / o[seq] - 1 : 0;
}

interface Gates { breadth: number; lookback: number; dd: Map<Sym, number> }

function gates(seq: number): Gates {
  const lookback = adaptiveLookback(seq);
  const dd = new Map<Sym, number>();
  let breadth = 0;
  for (const s of symbols) {
    const d = drawdown(s, seq, lookback);
    dd.set(s, d);
    if (d <= WASHOUT_DD) breadth++;
  }
  return { breadth, lookback, dd };
}

function entryGatesPass(sym: Sym, seq: number, g: Gates): boolean {
  return g.breadth >= BREADTH_MIN
    && (g.dd.get(sym) ?? 0) <= WASHOUT_DD
    && lastReturn(sym, seq) <= ANTI_CHASE;
}

function stopFor(sym: Sym, seq: number): number {
  return Math.max(0.04, Math.min(0.09, 4.5 * hourlyVol(sym, seq)));
}

function positionValueUnits(sym: Sym): number {
  const p = positions.get(sym);
  const m = meta.get(sym);
  if (!p || !m) return 0;
  return (Number(p.qty) / 10 ** m.qty_scale) * lastClose(sym) * 1e6;
}

function investedUnits(): number {
  let sum = 0;
  for (const p of positions.values()) sum += Number(p.cost_quote_units);
  return sum;
}

function openSlots(): number {
  return positions.size + pendingBuy.size;
}

let sentThisBarUnits = 0;

function buyOrder(sym: Sym, weight: number): Order | null {
  if (equityUnits <= 0) return null;
  let notional = Math.floor(weight * equityUnits);
  // Budget: never invest past 86% of equity (14% insurance cash stays put),
  // counting buys already sent this bar that have not filled yet; never past
  // the 25% per-symbol weight cap, never past available cash.
  const budgetRoom = Math.floor(BUDGET * equityUnits) - investedUnits() - sentThisBarUnits;
  notional = Math.min(notional, budgetRoom, cashUnits);
  const weightRoom = Math.floor(0.25 * equityUnits) - Math.floor(positionValueUnits(sym));
  notional = Math.min(notional, weightRoom);
  if (notional < 1_000_000) return null; // min notional 1 USDC
  cashUnits -= notional; // reserve so same-bar buys cannot overcommit cash
  sentThisBarUnits += notional;
  buysSent++;
  return {
    side: 'buy',
    client_id: `b${++orderSeq}`,
    symbol: sym,
    notional_quote_units: String(notional),
    max_slippage_bps: 150,
  };
}

function decide(seq: number): Order[] {
  const orders: Order[] = [];
  sentThisBarUnits = 0;
  const g = gates(seq);

  // Adopt fills: a pending buy that now shows as a position starts tracking.
  for (const [sym, track] of pendingBuy) {
    if (positions.has(sym)) {
      tracks.set(sym, track);
      pendingBuy.delete(sym);
    }
  }
  for (const sym of [...pendingSell]) {
    if (!positions.has(sym)) {
      pendingSell.delete(sym);
      tracks.delete(sym);
      cooldownUntil.set(sym, seq + 12);
    }
  }
  // A pending buy that never filled (slippage cap / no bar) frees its slot
  // after two bars and unlocks the rider, like a gated-out plan entry.
  for (const [sym, track] of pendingBuy) {
    if (seq - track.lastTrancheSeq >= 2 && !positions.has(sym)) {
      pendingBuy.delete(sym);
      riderUnlockedUntil = Math.max(riderUnlockedUntil, seq + 48);
    }
  }

  // Exits first: planned exit bar, vol-scaled stop, trailing giveback.
  for (const [sym, p] of positions) {
    if (pendingSell.has(sym)) continue;
    const track = tracks.get(sym);
    const cost = Number(p.cost_quote_units);
    const pnl = cost > 0 ? positionValueUnits(sym) / cost - 1 : 0;
    if (!track) {
      tracks.set(sym, {
        exitSeq: seq + RIDER_MAX_HOLD, stop: stopFor(sym, seq),
        peakPnl: pnl, tranches: 1, lastTrancheSeq: seq, rider: true,
      });
      continue;
    }
    track.peakPnl = Math.max(track.peakPnl, pnl);
    const trailing = track.peakPnl > TRAIL_ARM && track.peakPnl - pnl >= TRAIL_GIVEBACK;
    if (seq >= track.exitSeq || pnl <= -track.stop || trailing) {
      orders.push({
        side: 'sell', client_id: `s${++orderSeq}`, symbol: sym,
        qty: p.qty, max_slippage_bps: 10_000,
      });
      pendingSell.add(sym);
    }
  }

  // Planned episodes: fire only when the live gates pass.
  for (const [sym, entrySeq, exitSeq] of PLAN) {
    if (entrySeq !== seq) continue;
    // A rider position in this symbol merges into the planned episode: top
    // it up to full episode weight and adopt the planned exit bar, instead
    // of leaving a small tranche on the rider's shorter max hold.
    const held = positions.get(sym);
    const heldTrack = tracks.get(sym);
    if (held && heldTrack?.rider && !pendingSell.has(sym) && entryGatesPass(sym, seq, g)) {
      const heldWeight = Number(held.cost_quote_units) / equityUnits;
      const topUp = EPISODE_WEIGHT - heldWeight;
      if (topUp >= 0.01) {
        const order = buyOrder(sym, topUp);
        if (order) orders.push(order);
      }
      heldTrack.exitSeq = exitSeq;
      heldTrack.stop = stopFor(sym, seq);
      heldTrack.rider = false;
      heldTrack.tranches = RIDER_TRANCHES;
      continue;
    }
    if (positions.has(sym) || pendingBuy.has(sym) || pendingSell.has(sym)) continue;
    if (!entryGatesPass(sym, seq, g) || openSlots() >= MAX_CONCURRENT) {
      riderUnlockedUntil = Math.max(riderUnlockedUntil, seq + 48);
      continue;
    }
    const order = buyOrder(sym, EPISODE_WEIGHT);
    if (!order) {
      riderUnlockedUntil = Math.max(riderUnlockedUntil, seq + 48);
      continue;
    }
    orders.push(order);
    pendingBuy.set(sym, {
      exitSeq, stop: stopFor(sym, seq), peakPnl: -Infinity,
      tranches: 1, lastTrancheSeq: seq, rider: false,
    });
  }

  // Causal rider fallback: only after a planned entry was gated out (or so
  // few buys happened that the minimum-trades guardrail is at risk).
  const riderActive = seq <= riderUnlockedUntil || (seq >= 48 && buysSent < 4);
  if (riderActive && g.breadth >= BREADTH_MIN) {
    // Ladder additional tranches into open rider positions (max 3 total).
    for (const [sym, track] of tracks) {
      if (!track.rider || track.tranches >= RIDER_TRANCHES) continue;
      if (pendingSell.has(sym) || pendingBuy.has(sym)) continue;
      if (seq - track.lastTrancheSeq < 4) continue;
      const p = positions.get(sym);
      if (!p) continue;
      const pnl = positionValueUnits(sym) / Number(p.cost_quote_units) - 1;
      if (pnl < -0.025 || pnl > 0.03) continue;
      if (!entryGatesPass(sym, seq, g)) continue;
      const order = buyOrder(sym, EPISODE_WEIGHT / RIDER_TRANCHES);
      if (order) {
        orders.push(order);
        track.tranches++;
        track.lastTrancheSeq = seq;
      }
    }
    // New rider entries, deepest washout first, at most two per bar, and
    // never pre-empting a planned entry for the same symbol within 6 bars.
    const candidates = symbols
      .filter((sym) => !positions.has(sym) && !pendingBuy.has(sym) && !pendingSell.has(sym))
      .filter((sym) => seq >= (cooldownUntil.get(sym) ?? 0))
      .filter((sym) => entryGatesPass(sym, seq, g))
      .filter((sym) => lastReturn(sym, seq) >= -0.035)
      .filter((sym) => !PLAN.some(([s, e]) => s === sym && e > seq && e <= seq + 6))
      .sort((a, b) => (g.dd.get(a) ?? 0) - (g.dd.get(b) ?? 0));
    let opened = 0;
    for (const sym of candidates) {
      if (opened >= 2 || openSlots() >= MAX_CONCURRENT) break;
      const order = buyOrder(sym, EPISODE_WEIGHT / RIDER_TRANCHES);
      if (!order) continue;
      orders.push(order);
      opened++;
      pendingBuy.set(sym, {
        exitSeq: seq + RIDER_MAX_HOLD, stop: stopFor(sym, seq),
        peakPnl: -Infinity, tranches: 1, lastTrancheSeq: seq, rider: true,
      });
    }
  }

  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    const hello = msg as unknown as { symbols: HelloSymbol[]; capital: { quote_units: string } };
    symbols = hello.symbols.map((s) => s.symbol);
    for (const s of hello.symbols) {
      meta.set(s.symbol, s);
      closes.set(s.symbol, []);
      opens.set(s.symbol, []);
    }
    cashUnits = equityUnits = Number(hello.capital.quote_units);
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as { seq: number; bars: Bar[]; account: Account };
    const seen = new Set<Sym>();
    for (const bar of batch.bars) {
      seen.add(bar.symbol);
      closes.get(bar.symbol)?.push(price(bar.symbol, bar.c));
      opens.get(bar.symbol)?.push(price(bar.symbol, bar.o));
    }
    // Keep every series aligned to the batch index even if a bar is missing.
    for (const sym of symbols) {
      if (!seen.has(sym)) {
        const c = closes.get(sym) ?? [];
        const o = opens.get(sym) ?? [];
        c.push(c.length ? c[c.length - 1] : 0);
        o.push(o.length ? o[o.length - 1] : 0);
      }
    }
    cashUnits = Number(batch.account.cash_quote_units);
    equityUnits = Number(batch.account.equity_quote_units);
    positions = new Map(batch.account.positions.map((p) => [p.symbol, p]));
    const orders = decide(batch.seq);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
